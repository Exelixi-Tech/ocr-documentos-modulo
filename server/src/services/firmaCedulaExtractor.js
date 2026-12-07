'use strict';

/**
 * Extractor del recorte de la firma manuscrita del titular en una Cédula de Identidad venezolana.
 *
 * Estrategia híbrida:
 *   1. Si está configurada `GEMINI_API_KEY`,
 *      solicita el bounding box `[ymin, xmin, ymax, xmax]` (escala 0..1000) EXCLUSIVO de la firma manuscrita del
 *      titular ubicada encima del rótulo impreso «FIRMA TITULAR» (lado izquierdo, debajo de «NOMBRES», nunca la
 *      firma del Director arriba a la derecha).
 *   2. Si el proveedor de visión no está activo o falla, usa la geometría estándar de la cédula venezolana
 *      (zona izquierda sobre «FIRMA TITULAR»).
 *   3. Con `sharp` recorta la región, verifica que realmente exista trazo oscuro de firma (rechaza espacios en
 *      blanco), limpia suavemente el fondo crema y el amarillo del escudo nacional para dejar el trazo nítido
 *      sobre fondo blanco y ajusta los márgenes al trazo real.
 *   4. Cachea en memoria por SHA-256 del archivo para no repetir llamadas al modelo.
 */

const crypto = require('crypto');
const fs = require('fs/promises');
const sharp = require('sharp');
const { GoogleGenAI, Type } = require('@google/genai');

const { getExpedientesModelChain } = require('./geminiProvider');
const CACHE_MAX = 150;
const cachePorHash = new Map();

const PROMPT_CAJA_FIRMA = [
  'Analiza esta imagen de una Cédula de Identidad de Venezuela.',
  'Localiza ÚNICAMENTE la firma manuscrita del titular ubicada en el lado izquierdo, debajo de "NOMBRES" y justo ARRIBA del texto impreso "FIRMA TITULAR".',
  'Reglas estrictas:',
  '- Incluye todos los trazos completos de esa firma manuscrita (incluyendo rúbricas o letras que toquen el escudo amarillo).',
  '- EXCLUYE el texto impreso "FIRMA TITULAR" que está debajo.',
  '- EXCLUYE la línea de "NOMBRES" que está arriba.',
  '- NUNCA selecciones la firma del Director que aparece arriba a la derecha junto a "Director".',
  '- Si encima de "FIRMA TITULAR" no hay ninguna firma manuscrita (está en blanco), devuelve encontrada=false y ceros.',
  'Devuelve coordenadas enteras normalizadas en escala 0 a 1000 (ymin, xmin, ymax, xmax).',
].join('\n');

const SCHEMA_CAJA_FIRMA = {
  type: Type.OBJECT,
  properties: {
    encontrada: { type: Type.BOOLEAN },
    ymin: { type: Type.INTEGER },
    xmin: { type: Type.INTEGER },
    ymax: { type: Type.INTEGER },
    xmax: { type: Type.INTEGER },
  },
  required: ['encontrada', 'ymin', 'xmin', 'ymax', 'xmax'],
};

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

function cajaValida(c) {
  if (!c || c.encontrada !== true) return null;
  const ymin = Number(c.ymin);
  const xmin = Number(c.xmin);
  const ymax = Number(c.ymax);
  const xmax = Number(c.xmax);
  if (![ymin, xmin, ymax, xmax].every((v) => Number.isFinite(v))) return null;
  if (ymax - ymin < 15 || xmax - xmin < 30) return null;
  // Seguridad adicional: jamás aceptar una caja ubicada en la mitad derecha superior (firma del Director).
  if (xmin > 480) return null;
  return {
    ymin: clamp(ymin, 0, 990),
    xmin: clamp(xmin, 0, 980),
    ymax: clamp(ymax, 10, 1000),
    xmax: clamp(xmax, 20, 1000),
  };
}

async function detectarCajaConGemini(webpBuffer) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  const chain = process.env.GEMINI_MODEL_FIRMA
    ? [process.env.GEMINI_MODEL_FIRMA.trim()]
    : getExpedientesModelChain();
  const client = new GoogleGenAI({ apiKey });
  let lastErr = null;
  for (const model of [...new Set(chain)]) {
    try {
      const resp = await client.models.generateContent({
        model,
        contents: [
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType: 'image/webp', data: webpBuffer.toString('base64') } },
              { text: PROMPT_CAJA_FIRMA },
            ],
          },
        ],
        config: {
          temperature: 0,
          responseMimeType: 'application/json',
          responseSchema: SCHEMA_CAJA_FIRMA,
        },
      });
      const parsed = JSON.parse(resp.text || '{}');
      return { proveedor: `gemini:${model}`, raw: parsed, caja: cajaValida(parsed) };
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr) throw lastErr;
  return null;
}

/**
 * Caja geométrica estándar de la firma del titular en una Cédula de Identidad venezolana encuadrada:
 * debajo de `NOMBRES` (y ≈ 425/1000) y justo encima del texto `FIRMA TITULAR` (y ≈ 528/1000), lado izquierdo.
 */
function cajaGeometricaCedula() {
  return { ymin: 422, xmin: 40, ymax: 546, xmax: 312 };
}

/**
 * Evalúa si un píxel pertenece al trazo oscuro de la firma (tinta negra/gris/azul) y NO al fondo crema
 * ni al amarillo/oliva del escudo nacional.
 */
function intensidadTinta(r, g, b) {
  const maxC = Math.max(r, g, b);
  const minC = Math.min(r, g, b);
  // El escudo nacional es amarillo/dorado/oliva: R y G altos, B mucho menor (R - B > 45 y luminancia media-alta).
  const esEscudoAmarillo = r > 115 && g > 95 && r - b > 42 && g - b > 28;
  if (esEscudoAmarillo) return 0;

  const luma = 0.299 * r + 0.587 * g + 0.114 * b;
  // Papel crema / gris claro: luma >= 168.
  if (luma >= 168) return 0;
  // Descartar manchas tenues muy saturadas que no sean tinta azul/negra
  if (maxC - minC > 75 && !(b > r && luma < 140)) return 0;

  // Mapear luma [35..168] a intensidad [255..0] con curva suave para conservar antialiasing natural del trazo.
  const norm = clamp((168 - luma) / (168 - 42), 0, 1);
  return Math.round(Math.pow(norm, 0.85) * 255);
}

/**
 * Recorta la región candidata, limpia el fondo (crema + escudo amarillo → blanco limpio), verifica que haya
 * suficientes píxeles reales de firma y ajusta el encuadre al trazo con un margen blanco uniforme.
 */
async function recortarYLimpiarFirma(normWebpBuffer, metaImg, cajaMil, expandirPad = true) {
  const W = metaImg.width;
  const H = metaImg.height;
  // Pequeño margen alrededor de la caja IA para no cortar rúbricas ascendentes/descendentes, sin tocar FIRMA TITULAR.
  const padX = expandirPad ? 12 : 0;
  const padTop = expandirPad ? 10 : 0;
  const padBottom = expandirPad ? 12 : 0;

  const x0 = Math.round((clamp(cajaMil.xmin - padX, 0, 990) / 1000) * W);
  const y0 = Math.round((clamp(cajaMil.ymin - padTop, 0, 990) / 1000) * H);
  const x1 = Math.round((clamp(cajaMil.xmax + padX, 10, 1000) / 1000) * W);
  const y1 = Math.round((clamp(cajaMil.ymax + padBottom, 10, 1000) / 1000) * H);

  const cropW = Math.max(20, x1 - x0);
  const cropH = Math.max(15, y1 - y0);

  const { data, info } = await sharp(normWebpBuffer)
    .extract({ left: x0, top: y0, width: cropW, height: cropH })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const cw = info.width;
  const ch = info.height;
  const inks = new Uint8Array(cw * ch);

  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const idx = (y * cw + x) * 4;
      inks[y * cw + x] = intensidadTinta(data[idx], data[idx + 1], data[idx + 2]);
    }
  }

  // Filtrado por componentes conexas (8-vecinos): si una rúbrica larga (ej. la "g" de Villegas) obliga a bajar
  // el recorte y asoman letras sueltas del rótulo impreso «FIRMA TITULAR» abajo o «NOMBRES» arriba, se descartan
  // esos micro-bloques impresos de borde conservando intactos todos los trazos y puntos de la firma.
  const visitado = new Uint8Array(cw * ch);
  const cola = new Int32Array(cw * ch);
  for (let p = 0; p < cw * ch; p++) {
    if (inks[p] <= 18 || visitado[p]) continue;
    let head = 0;
    let tail = 0;
    cola[tail++] = p;
    visitado[p] = 1;
    let cMinX = cw;
    let cMaxX = -1;
    let cMinY = ch;
    let cMaxY = -1;
    while (head < tail) {
      const cur = cola[head++];
      const cy = Math.floor(cur / cw);
      const cx = cur - cy * cw;
      if (cx < cMinX) cMinX = cx;
      if (cx > cMaxX) cMaxX = cx;
      if (cy < cMinY) cMinY = cy;
      if (cy > cMaxY) cMaxY = cy;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = cy + dy;
        if (ny < 0 || ny >= ch) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = cx + dx;
          if (nx < 0 || nx >= cw) continue;
          const np = ny * cw + nx;
          if (!visitado[np] && inks[np] > 18) {
            visitado[np] = 1;
            cola[tail++] = np;
          }
        }
      }
    }
    const compH = cMaxY - cMinY + 1;
    const compW = cMaxX - cMinX + 1;
    const esRotuloInferior = cMinY >= Math.round(ch * 0.72) && compH <= Math.max(18, Math.round(ch * 0.25)) && compW <= Math.max(28, Math.round(cw * 0.12));
    const esRotuloSuperior = cMaxY <= Math.round(ch * 0.22) && cMinY <= 4 && compH <= Math.max(16, Math.round(ch * 0.2));
    if (esRotuloInferior || esRotuloSuperior) {
      for (let k = 0; k < tail; k++) inks[cola[k]] = 0;
    }
  }

  const limpio = Buffer.alloc(cw * ch * 4, 255);
  let pixelesTinta = 0;
  let minX = cw;
  let minY = ch;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const ink = inks[y * cw + x];
      if (ink > 0) {
        const idx = (y * cw + x) * 4;
        const factor = ink / 255;
        limpio[idx] = Math.round(255 * (1 - factor) + 18 * factor);
        limpio[idx + 1] = Math.round(255 * (1 - factor) + 28 * factor);
        limpio[idx + 2] = Math.round(255 * (1 - factor) + 48 * factor);
        limpio[idx + 3] = 255;
        if (ink >= 65) {
          pixelesTinta++;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
  }

  const area = cw * ch;
  const anchoTrazo = maxX - minX + 1;
  const altoTrazo = maxY - minY + 1;
  // Un espacio en blanco (sin firma encima de FIRMA TITULAR) casi no tiene tinta oscura continua.
  if (pixelesTinta < Math.max(45, Math.round(area * 0.004)) || anchoTrazo < Math.round(cw * 0.12) || altoTrazo < 6) {
    return null;
  }

  // Si el trazo tocaba el borde inferior pero ya se limpiaron rótulos impresos, añadimos un lienzo blanco con margen uniforme de 14px.
  const subLeft = clamp(minX, 0, cw - 1);
  const subTop = clamp(minY, 0, ch - 1);
  const subWidth = clamp(maxX - minX + 1, 1, cw - subLeft);
  const subHeight = clamp(maxY - minY + 1, 1, ch - subTop);

  const margen = 14;
  const pngBuffer = await sharp(limpio, { raw: { width: cw, height: ch, channels: 4 } })
    .extract({ left: subLeft, top: subTop, width: subWidth, height: subHeight })
    .extend({ top: margen, bottom: margen, left: margen, right: margen, background: { r: 255, g: 255, b: 255, alpha: 1 } })
    .png({ compressionLevel: 9 })
    .toBuffer();

  return {
    pngBuffer,
    width: subWidth + margen * 2,
    height: subHeight + margen * 2,
    pixelesTinta,
  };
}

/**
 * Extrae únicamente el pedazo de la firma del titular desde un archivo de cédula en disco o un Buffer.
 *
 * @param {string|Buffer} input  Ruta absoluta al archivo o Buffer de imagen o PDF.
 * @param {object} [opts]
 * @param {boolean} [opts.sinCache]
 * @returns {Promise<{disponible:boolean, imagen:string|null, hashFirma:string|null, proveedor:string, motivo:string|null}>}
 */
async function extraerFirmaDeCedula(input, opts = {}) {
  const rawBuffer = Buffer.isBuffer(input) ? input : await fs.readFile(input);
  const fileHash = crypto.createHash('sha256').update(rawBuffer).digest('hex');

  if (!opts.sinCache && cachePorHash.has(fileHash)) {
    return cachePorHash.get(fileHash);
  }

  const esPdf = /^\s*%PDF-/.test(rawBuffer.subarray(0, 1024).toString('latin1'));
  const resultado = esPdf ? await extraerDePdf(rawBuffer) : await extraerDeImagen(rawBuffer);
  guardarCache(fileHash, resultado);
  return resultado;
}

function renderizarPagina(mupdf, pagina) {
  const [x0, y0, x1, y1] = pagina.getBounds();
  const lado = Math.max(x1 - x0, y1 - y0);
  if (!Number.isFinite(lado) || lado <= 0) throw new Error('Dimensiones de página inválidas');
  const escala = 1600 / lado;
  const pixmap = pagina.toPixmap(mupdf.Matrix.scale(escala, escala), mupdf.ColorSpace.DeviceRGB, false);
  try {
    return Buffer.from(pixmap.asPNG());
  } finally {
    pixmap.destroy();
  }
}

async function extraerDePdf(buffer) {
  const mupdf = await import('mupdf');
  const sinFirma = (motivo) => ({ disponible: false, imagen: null, hashFirma: null, proveedor: 'pdf', motivo });
  let documento;
  try {
    documento = mupdf.Document.openDocument(buffer, 'application/pdf');
    if (documento.needsPassword()) return sinFirma('El PDF de la cédula está protegido con contraseña.');
    const paginas = documento.countPages();
    // Limita el trabajo de renderizado y las consultas al proveedor por expediente.
    const limite = Math.min(paginas, 3);
    for (let i = 0; i < limite; i++) {
      const pagina = documento.loadPage(i);
      let png;
      try {
        png = renderizarPagina(mupdf, pagina);
      } finally {
        pagina.destroy();
      }
      const firma = await extraerDeImagen(png);
      if (firma.disponible) return firma;
    }
    return sinFirma(paginas > limite ? 'No se detectó la firma en las primeras tres páginas del PDF.'
      : 'No se detectó la firma del titular en el PDF de la cédula.');
  } catch {
    return sinFirma('No se pudo leer el PDF de la cédula.');
  } finally {
    documento?.destroy();
  }
}

async function extraerDeImagen(rawBuffer) {
  // Normalizar orientación EXIF y tamaño máximo a 1600px sin perder nitidez en el trazo.
  const norm = sharp(rawBuffer).rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true });
  const normBuffer = await norm.webp({ quality: 90 }).toBuffer();
  const metaImg = await sharp(normBuffer).metadata();

  let deteccion = null;

  // 1. Intentar con Gemini si está activo en el servicio OCR.
  try {
    deteccion = await detectarCajaConGemini(normBuffer);
  } catch {
    // Una falla del proveedor permite continuar con el recorte geométrico.
  }

  let proveedor = deteccion?.proveedor || 'geometria-cedula';
  let recorte = null;

  if (deteccion) {
    if (deteccion.raw?.encontrada === false) {
      const sinFirma = {
        disponible: false,
        imagen: null,
        hashFirma: null,
        proveedor,
        motivo: 'La cédula registrada no contiene una firma manuscrita encima de «FIRMA TITULAR».',
      };
      return sinFirma;
    }
    if (deteccion.caja) {
      recorte = await recortarYLimpiarFirma(normBuffer, metaImg, deteccion.caja, true);
    }
  }

  // 3. Respaldo geométrico local si ningún proveedor IA estuvo disponible o el encuadre IA salió vacío.
  if (!recorte) {
    proveedor = deteccion ? `${proveedor}+geometria` : 'geometria-cedula';
    recorte = await recortarYLimpiarFirma(normBuffer, metaImg, cajaGeometricaCedula(), false);
  }

  if (!recorte) {
    const vacio = {
      disponible: false,
      imagen: null,
      hashFirma: null,
      proveedor,
      motivo: 'No se detectó firma manuscrita del titular encima de «FIRMA TITULAR» en la cédula registrada.',
    };
    return vacio;
  }

  const hashFirma = crypto.createHash('sha256').update(recorte.pngBuffer).digest('hex');
  return {
    disponible: true,
    imagen: `data:image/png;base64,${recorte.pngBuffer.toString('base64')}`,
    hashFirma,
    proveedor,
    width: recorte.width,
    height: recorte.height,
    motivo: null,
  };
}

function guardarCache(hash, val) {
  if (cachePorHash.size >= CACHE_MAX) {
    const first = cachePorHash.keys().next().value;
    if (first) cachePorHash.delete(first);
  }
  cachePorHash.set(hash, val);
}

module.exports = {
  extraerFirmaDeCedula,
  intensidadTinta,
  cajaGeometricaCedula,
};

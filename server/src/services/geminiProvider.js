/**
 * Gemini OCR provider — versión pro con fallback automático y reintentos.
 *
 * Estrategia para garantizar lectura al 100 %:
 *   1. Intenta primero con el modelo principal (`gemini-3.6-flash` por default).
 *   2. Si falla por error transitorio (5xx, rate limit, timeout) reintenta 2x
 *      con backoff exponencial.
 *   3. Si falla de forma permanente o el resultado no tiene campos críticos,
 *      cae al siguiente modelo de la cadena: 3.6-flash → 3.1-pro-preview.
 *   4. Solo declara fallo si TODOS los modelos de la cadena fallan (el carnet con
 *      placa se devuelve igual con lo mejor que se leyó).
 *
 * Variables de entorno:
 *   GEMINI_API_KEY   Requerido.
 *   GEMINI_MODEL     Opcional. Modelo principal. Default: gemini-3.1-pro-preview.
 *   GEMINI_MODELS    Opcional. Cadena CSV de fallback. Default:
 *                    "gemini-3.1-pro-preview,gemini-3.6-flash" (pro primero para TODOS
 *                    los documentos de la emisión, flash de respaldo: desde oct-2026 flash
 *                    devolvió campos corridos en carnets INTT gastados — nombre del
 *                    propietario como serial, modelo como placa).
 *                    OJO: si el .env fija GEMINI_MODEL=gemini-3.6-flash o un GEMINI_MODELS
 *                    con flash primero, esa variable manda sobre este default.
 *                    (Google retiró gemini-2.5-pro / 2.5-flash el 26-oct-2026: 404.
 *                    gemini-3.8-flash no lee bien el carnet INTT: sin placa o placa/VIN
 *                    inventados, sin modelo ni color — prueba en el 121 el 27-oct.)
 *   GEMINI_MAX_RETRIES Opcional. Reintentos por modelo. Default: 2.
 *   GEMINI_MODELS_EXPEDIENTES Opcional. Cadena CSV PROPIA del monitor de expedientes
 *                    (/api/internal/expedientes/documento y /analizar: validación con IA
 *                    contra la póliza). Default: "gemini-3.1-pro-preview,gemini-3.6-flash"
 *                    (pro primero, flash de respaldo). No toca el escaneo de emisión, que
 *                    sigue con GEMINI_MODEL / GEMINI_MODELS. Los 2.5 (retirados) y
 *                    gemini-3.8-flash se descartan de esta cadena.
 */

const fs = require('fs/promises');
const { GoogleGenAI, Type } = require('@google/genai');
const { aplicarGuardRif } = require('./rifNormalizer');
const { aplicarPasaporte } = require('./mrzParser');
const { stripSerialTokens } = require('./ownerNameTokens');
const { normalizeCompraVentaFields, missingCompraVentaFields } = require('./compraVentaDocument');

const DEFAULT_PRIMARY_MODEL = 'gemini-3.1-pro-preview';
const DEFAULT_FALLBACK_CHAIN = [
  'gemini-3.1-pro-preview',
  'gemini-3.6-flash',
];

const SUPPORTED_MIME = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'application/pdf',
]);

/** Monitor de expedientes: pro primero (el más preciso), flash de respaldo. */
const DEFAULT_EXPEDIENTES_CHAIN = [
  'gemini-3.1-pro-preview',
  'gemini-3.6-flash',
];

/** Retirados por Google (404) o que leen mal el carnet INTT: nunca en la cadena de expedientes. */
function modeloDescartadoExpedientes(m) {
  return /^gemini-2\.5-/i.test(m) || /^gemini-3\.8-flash/i.test(m);
}

/**
 * Cadena del monitor de expedientes (validación con IA contra la póliza). GEMINI_MODELS_EXPEDIENTES
 * la reemplaza; sin variable (o si todo lo configurado está descartado) va el default pro → flash.
 * Independiente de GEMINI_MODEL / GEMINI_MODELS (escaneo de emisión).
 */
function getExpedientesModelChain() {
  const pedidos = String(process.env.GEMINI_MODELS_EXPEDIENTES || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const chain = [];
  for (const m of pedidos) {
    if (modeloDescartadoExpedientes(m)) {
      console.warn(`[OCR] GEMINI_MODELS_EXPEDIENTES: se ignora ${m} (retirado o no apto)`);
      continue;
    }
    if (!chain.includes(m)) chain.push(m);
  }
  return chain.length ? chain : [...DEFAULT_EXPEDIENTES_CHAIN];
}

let cachedClient = null;

function getClient() {
  if (cachedClient) return cachedClient;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY no esta configurado en .env');
  }
  cachedClient = new GoogleGenAI({ apiKey });
  return cachedClient;
}

/**
 * Cadena de modelos a intentar en orden. Si el usuario configuró GEMINI_MODEL
 * lo ponemos primero y dejamos los demás como respaldo. GEMINI_MODELS lo
 * sobreescribe completamente si está definido.
 */
function getModelChain() {
  const explicit = process.env.GEMINI_MODELS;
  if (explicit) {
    return explicit.split(',').map(s => s.trim()).filter(Boolean);
  }
  const primary = process.env.GEMINI_MODEL || DEFAULT_PRIMARY_MODEL;
  const chain = [primary];
  for (const m of DEFAULT_FALLBACK_CHAIN) {
    if (!chain.includes(m)) chain.push(m);
  }
  return chain;
}

/**
 * Indica si un error es transitorio y merece reintento (5xx, rate limit,
 * timeout, abort). Usamos heurística porque @google/genai no expone códigos
 * estandarizados.
 */
function isTransientError(err) {
  if (!err) return false;
  const msg = String(err.message || err.toString()).toLowerCase();
  if (err.code === 'ETIMEDOUT' || err.code === 'ECONNRESET' || err.code === 'ECONNABORTED') return true;
  if (err.status >= 500 && err.status < 600) return true;
  if (err.status === 429 || msg.includes('rate limit') || msg.includes('quota') || msg.includes('exceeded')) return true;
  if (msg.includes('timeout') || msg.includes('aborted') || msg.includes('temporarily') || msg.includes('unavailable')) return true;
  return false;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Gemini a veces devuelve la palabra "NULL" como string en vez de null JSON. */
function isNullishOcrValue(value) {
  if (value == null) return true;
  const s = String(value).trim();
  if (!s) return true;
  const u = s.toUpperCase();
  return u === 'NULL' || u === 'N/A' || u === 'NA' || u === 'NONE' || u === 'ND' || u === 'N/D';
}

function sanitizeOcrString(value) {
  if (isNullishOcrValue(value)) return null;
  return String(value).trim();
}

function sanitizeVinOrMotor(value) {
  const s = sanitizeOcrString(value);
  if (!s) return null;
  const u = s.toUpperCase();
  return u.includes('*') ? null : u;
}

/** Solo letras y dígitos, en mayúsculas (para comparar campos corridos del carnet). */
function soloAlfanumerico(value) {
  return String(value == null ? '' : value)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

/** Formas del nombre del propietario leído en el carnet (completo y nombre/apellido en ambos órdenes). */
function variantesPropietario(fields) {
  const out = new Set();
  const add = v => {
    const n = soloAlfanumerico(v);
    if (n.length >= 4) out.add(n);
  };
  add(fields.propietario);
  add(fields.propietarioCompleto);
  for (const [a, b] of [['propietarioNombre', 'propietarioApellido'], ['nombre', 'apellido']]) {
    const x = isNullishOcrValue(fields[a]) ? '' : String(fields[a]);
    const y = isNullishOcrValue(fields[b]) ? '' : String(fields[b]);
    add(x);
    add(y);
    add(x + y);
    add(y + x);
  }
  return [...out];
}

/**
 * Carnet INTT gastado: el OCR a veces corre los campos (nombre del propietario en el serial,
 * modelo en la placa). Devuelve el motivo por el que un serial/placa leído NO es creíble, o null.
 * - sin ningún dígito (un VIN, serial de motor o placa siempre lleva alguno);
 * - igual al propietario o a un prefijo de él (texto cortado por el ancho del campo);
 * - igual a la marca, al modelo o a marca+modelo (o a un prefijo de ellos).
 */
function motivoCampoCorrido(value, { propietarios = [], marca, modelo } = {}) {
  const v = soloAlfanumerico(value);
  if (!v) return null;
  if (!/\d/.test(v)) return 'sin_digitos';
  const esPrefijo = largo => v.length >= 4 && largo.length > v.length && largo.startsWith(v);
  for (const p of propietarios) {
    if (v === p || esPrefijo(p)) return 'es_propietario';
  }
  const ma = soloAlfanumerico(marca);
  const mo = soloAlfanumerico(modelo);
  for (const m of [ma, mo, ma && mo ? ma + mo : '']) {
    if (m && (v === m || esPrefijo(m))) return 'es_marca_modelo';
  }
  return null;
}

/**
 * Aplica motivoCampoCorrido a placa, serial y serialMotor del carnet nacional: lo no creíble
 * queda en null (el usuario lo escribe). Deja la lista en `_camposDescartados` (no enumerable:
 * no viaja en el JSON de respuesta) para que extract() pruebe con el siguiente modelo.
 */
function descartarCamposCorridos(fields, propietarios) {
  const ctx = { propietarios, marca: fields.marca, modelo: fields.modelo };
  const descartados = [];
  for (const key of ['placa', 'serial', 'serialMotor']) {
    if (isNullishOcrValue(fields[key])) continue;
    const motivo = motivoCampoCorrido(fields[key], ctx);
    if (!motivo) continue;
    console.warn(`[OCR] carnet: ${key} descartado (${motivo}); lectura con campos corridos`);
    fields[key] = null;
    descartados.push(key);
  }
  Object.defineProperty(fields, '_camposDescartados', {
    value: descartados, enumerable: false, configurable: true, writable: true,
  });
  return descartados;
}

/** Placa INTT Venezuela (ej. AC124KB) — no confundir con Colombia (SWK284). */
function looksLikeVePlacaNacional(placa) {
  const p = String(placa || '').replace(/[\s-]/g, '').toUpperCase();
  if (!p) return false;
  return /^[A-Z]{2}\d{3}[A-Z]{2}$/.test(p) || /^[A-Z]{2}\d{5}$/.test(p);
}

function looksLikeCoPlaca(placa) {
  const p = String(placa || '').replace(/[\s-]/g, '').toUpperCase();
  if (!p) return false;
  return /^[A-Z]{3}\d{2,3}[A-Z]?$/.test(p);
}

/** PROPIETARIO: APELLIDO(S) Y NOMBRE(S) — Colombia licencia de tránsito. */
function splitColombianOwnerName(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { apellido: '', nombre: '' };
  if (parts.length === 1) return { apellido: parts[0], nombre: '' };
  const mid = Math.floor(parts.length / 2);
  return {
    apellido: parts.slice(0, mid).join(' '),
    nombre: parts.slice(mid).join(' '),
  };
}

function mapColombianOwnerDocType(raw) {
  const u = String(raw || 'CC').toUpperCase().replace(/\./g, '').trim();
  if (u.includes('NIT') || u === 'J') return 'J';
  // Cédula colombiana en flujo VE → extranjero
  return 'E';
}

function mapVenezuelanOwnerDocType(raw) {
  const u = String(raw || '').toUpperCase().replace(/[\s\.\-]/g, '').trim();
  if (u === 'J' || u === 'NIT' || u.includes('NIT')) return 'J';
  // Solo E exacto, CE (cédula extranjer) o EXTRANJERO — NO includes('E') porque atrapa 'VENEZOLANO'
  if (u === 'E' || u === 'CE' || u === 'EXTRANJ' || u === 'EXTRANJERO') return 'E';
  // V, CI, VI, V-I, venezolano → venezolano
  return 'V';
}

function normalizeIdentificacionDigits(raw) {
  return String(raw ?? '').replace(/\D/g, '');
}

/**
 * Fecha de vencimiento de cédula / certificado médico / licencia → YYYY-MM-DD o YYYY-MM.
 * Conserva la precisión impresa (MM-YYYY / MM/YYYY → YYYY-MM; DD/MM/YYYY → YYYY-MM-DD).
 */
function normalizeFechaVencimientoOcr(raw) {
  const s = sanitizeOcrString(raw);
  if (!s) return null;

  const ymIso = s.match(/^(\d{4})\s*[\/\-.]\s*(\d{1,2})$/);
  const ymMy = s.match(/^(\d{1,2})\s*[\/\-.]\s*(\d{4})$/);
  if (ymIso || ymMy) {
    const yyyy = Number(ymIso ? ymIso[1] : ymMy[2]);
    const mm = Number(ymIso ? ymIso[2] : ymMy[1]);
    if (!Number.isInteger(yyyy) || !Number.isInteger(mm) || yyyy < 1900 || yyyy > 2200 || mm < 1 || mm > 12) {
      return null;
    }
    return `${yyyy}-${String(mm).padStart(2, '0')}`;
  }

  let yyyy;
  let mm;
  let dd;
  const iso = s.match(/^(\d{4})\s*[\/\-.]\s*(\d{1,2})\s*[\/\-.]\s*(\d{1,2})$/);
  const dmy = s.match(/^(\d{1,2})\s*[\/\-.]\s*(\d{1,2})\s*[\/\-.]\s*(\d{4})$/);
  if (iso) [, yyyy, mm, dd] = iso.map(Number);
  else if (dmy) [, dd, mm, yyyy] = dmy.map(Number);
  else return null;

  if (!Number.isInteger(yyyy) || !Number.isInteger(mm) || !Number.isInteger(dd)) return null;
  if (yyyy < 1900 || yyyy > 2200 || mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
  const dt = new Date(Date.UTC(yyyy, mm - 1, dd));
  if (dt.getUTCFullYear() !== yyyy || dt.getUTCMonth() !== mm - 1 || dt.getUTCDate() !== dd) return null;
  return `${yyyy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

/**
 * Fecha de nacimiento de cédula/licencia VE → YYYY-MM-DD.
 * La cédula venezolana imprime F. NACIMIENTO como DD/MM/YYYY (08/10/1997 → 1997-10-08).
 * No interpreta MM/DD. Descarta fechas futuras o con más de 120 años.
 */
function normalizeFechaNacimientoOcr(raw) {
  const s = sanitizeOcrString(raw);
  if (!s) return null;

  let yyyy;
  let mm;
  let dd;
  const iso = s.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/);
  if (iso) {
    yyyy = Number(iso[1]);
    mm = Number(iso[2]);
    dd = Number(iso[3]);
  } else {
    const dmy = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
    if (!dmy) return null;
    dd = Number(dmy[1]);
    mm = Number(dmy[2]);
    yyyy = Number(dmy[3]);
  }

  if (!Number.isInteger(yyyy) || !Number.isInteger(mm) || !Number.isInteger(dd)) return null;
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
  const dt = new Date(Date.UTC(yyyy, mm - 1, dd));
  if (dt.getUTCFullYear() !== yyyy || dt.getUTCMonth() !== mm - 1 || dt.getUTCDate() !== dd) {
    return null;
  }
  const now = new Date();
  if (dt.getTime() > Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())) {
    return null;
  }
  const age = now.getUTCFullYear() - yyyy;
  if (age > 120) return null;

  return `${yyyy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

function isColombianIdentityDoc(fields) {
  if (!fields || typeof fields !== 'object') return false;
  const pais = String(fields.paisEmisor || fields.paisDocumento || '').toUpperCase();
  if (pais === 'CO' || pais.includes('COLOMB')) return true;
  const tipo = String(fields.tipoDoc || '').toUpperCase();
  if (tipo === 'CC') return true;
  // NO usamos tipo === 'E' porque en VE eso significa Extranjero residente, no colombiano.
  
  const hint = [
    fields.documentoEmisor,
    fields.tituloDocumento,
    fields.nacionalidad,
  ]
    .filter(Boolean)
    .join(' ')
    .toUpperCase();
  // "CIUDADANÍA" es de Colombia. "CIUDADANO" es de Venezuela ("identifica al ciudadano").
  return hint.includes('COLOMB') || hint.includes('CIUDADANÍA') || hint.includes('CIUDADANIA');
}

function normalizeCedulaFields(fields) {
  if (!fields || typeof fields !== 'object') return fields;

  for (const key of ['nombre', 'apellido', 'razonSocial', 'rif', 'identificacion', 'fechaNacimiento', 'sexo', 'estadoCivil']) {
    if (key in fields) {
      if (isNullishOcrValue(fields[key])) {
        fields[key] = null;
      } else {
        fields[key] = String(fields[key]).trim();
      }
    }
  }

  const raw = fields.identificacion ?? fields.rif ?? fields.cedula ?? fields.numeroDocumento ?? fields.numero;
  // Pasaporte: el número es alfanumérico (ej. EM2849387); no se le quitan las letras.
  const esPasaporte =
    fields.documentoTipo === 'pasaporte' || String(fields.tipoDoc || '').toUpperCase() === 'P';
  const nacionalidadOcr = fields.nacionalidad;
  const digits = esPasaporte ? null : normalizeIdentificacionDigits(raw);
  if (digits) {
    fields.identificacion = digits;
  } else {
    fields.identificacion = null;
  }

  if (fields.rif) {
    fields.rif = String(fields.rif).trim().toUpperCase();
  }

  // Detectar si es documento colombiano ANTES de normalizar tipoDoc
  const esColombia = isColombianIdentityDoc(fields);

  if (esColombia) {
    // Documento colombiano → siempre E (extranjero en el sistema VE)
    fields.tipoDoc = 'E';
    fields.paisEmisor = 'CO';
  } else {
    // Documento venezolano / RIF / Pasaporte:
    if (!fields.tipoDoc && (fields.rif || raw)) {
      const m = String(fields.rif || raw).trim().toUpperCase().match(/^([VEJGCP])[-\s.]*\d/);
      if (m) fields.tipoDoc = m[1];
    }
    // Si Gemini puso 'E' pero NO es Colombia → el usuario es extranjero residente en VE (válido),
    // lo dejamos como E. Si no hay tipoDoc y hay dígitos → V por defecto.
    if (!fields.tipoDoc && digits) {
      fields.tipoDoc = 'V';
    }
  }

  // Si es persona jurídica o RIF con razón social sin nombre separado:
  if (fields.razonSocial && !fields.nombre) {
    fields.nombre = String(fields.razonSocial).trim();
  }

  delete fields.paisDocumento;
  delete fields.documentoEmisor;
  delete fields.tituloDocumento;
  delete fields.nacionalidad;
  delete fields.numero;

  const fechaNac = normalizeFechaNacimientoOcr(fields.fechaNacimiento);
  fields.fechaNacimiento = fechaNac;
  if ('fechaVencimiento' in fields) {
    fields.fechaVencimiento = normalizeFechaVencimientoOcr(fields.fechaVencimiento);
  }
  if (esPasaporte || (fields.mrz && !isNullishOcrValue(fields.mrz))) {
    if (raw != null && !isNullishOcrValue(raw) && !fields.identificacion) fields.identificacion = String(raw);
    if (nacionalidadOcr && !isNullishOcrValue(nacionalidadOcr)) fields.nacionalidad = String(nacionalidadOcr).trim();
    // Pasaporte: MRZ con dígitos de control (número, nacimiento, sexo, nacionalidad).
    aplicarPasaporte(fields);
    return fields;
  }
  // RIF jurídico: descarta firma/comprobante, exige 9 dígitos, nombre = razón social.
  aplicarGuardRif(fields);
  return fields;
}

function normalizeLicenciaFields(fields) {
  if (!fields || typeof fields !== 'object') return fields;
  const raw = fields.numeroLicencia ?? fields.numero ?? fields.numeroDocumento;
  if (raw != null && !isNullishOcrValue(raw)) {
    fields.numeroLicencia = String(raw).replace(/\s+/g, '').trim();
  }
  delete fields.numero;
  delete fields.numeroDocumento;
  const fechaNac = normalizeFechaNacimientoOcr(fields.fechaNacimiento);
  fields.fechaNacimiento = fechaNac;
  if ('vencimiento' in fields) {
    fields.vencimiento = normalizeFechaVencimientoOcr(fields.vencimiento);
  }
  if ('fechaVencimiento' in fields) {
    fields.fechaVencimiento = normalizeFechaVencimientoOcr(fields.fechaVencimiento);
  }
  return fields;
}

function normalizeCertificadoMedicoFields(fields) {
  if (!fields || typeof fields !== 'object') return fields;
  for (const key of ['nombre', 'apellido', 'identificacion', 'tipoDoc', 'grado', 'fechaExpedicion', 'fechaVencimiento']) {
    if (key in fields) {
      fields[key] = sanitizeOcrString(fields[key]);
    }
  }
  const rawIdent = fields.identificacion;
  if (fields.tipoDoc) {
    const t = String(fields.tipoDoc).trim().toUpperCase();
    fields.tipoDoc = ['V', 'E', 'P'].includes(t) ? t : null;
  }
  if (!fields.tipoDoc && rawIdent) {
    const pref = String(rawIdent).trim().toUpperCase().match(/^([VEP])[-\s.]*\d/);
    if (pref) fields.tipoDoc = pref[1];
  }
  const esPasaporte = fields.tipoDoc === 'P';
  const digits = esPasaporte ? null : normalizeIdentificacionDigits(rawIdent);
  fields.identificacion = esPasaporte ? (rawIdent || null) : (digits || null);
  if (!fields.tipoDoc && digits) fields.tipoDoc = 'V';
  if ('fechaExpedicion' in fields) {
    fields.fechaExpedicion = normalizeFechaVencimientoOcr(fields.fechaExpedicion);
  }
  if ('fechaVencimiento' in fields) {
    fields.fechaVencimiento = normalizeFechaVencimientoOcr(fields.fechaVencimiento);
  }
  return fields;
}

function mapOwnerFromCarnet(fields, mapDocType, order = 'apellido_first') {
  // Nombre/apellido directos del OCR: descartar tokens tipo serial NIV.
  for (const key of ['nombre', 'apellido', 'propietarioNombre', 'propietarioApellido']) {
    if (fields[key] != null && !isNullishOcrValue(fields[key])) {
      fields[key] = stripSerialTokens(fields[key]);
    }
  }
  const ownerRaw = fields.propietario || fields.propietarioCompleto;
  if (ownerRaw && !isNullishOcrValue(ownerRaw)) {
    const parts = stripSerialTokens(ownerRaw).split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      const mid = Math.floor(parts.length / 2);
      const firstHalf = parts.slice(0, mid).join(' ');
      const secondHalf = parts.slice(mid).join(' ');
      
      if (order === 'nombre_first') {
        fields.propietarioNombre = firstHalf;
        fields.propietarioApellido = secondHalf;
      } else {
        fields.propietarioApellido = firstHalf;
        fields.propietarioNombre = secondHalf;
      }
      
      fields.apellido = fields.propietarioApellido;
      fields.nombre = fields.propietarioNombre;
    } else if (parts.length === 1) {
      fields.apellido = parts[0];
    }
  }

  let idRaw =
    fields.identificacionPropietario
    || fields.propietarioIdentificacion
    || fields.identificacion;
  if (idRaw != null && !isNullishOcrValue(idRaw)) {
    const digits = normalizeIdentificacionDigits(idRaw);
    if (digits) {
      fields.propietarioIdentificacion = digits;
      fields.identificacion = digits;
    }
  }

  if (fields.identificacion || fields.nombre || fields.apellido) {
    fields.tipoDoc = mapDocType(fields.tipoDocPropietario || fields.tipoDoc);
  }
}

function mapPropietarioFromBinacionalCarnet(fields) {
  const ownerRaw = fields.propietario || fields.propietarioCompleto;
  if (ownerRaw && !isNullishOcrValue(ownerRaw)) {
    const { apellido, nombre } = splitColombianOwnerName(ownerRaw);
    fields.propietarioApellido = apellido;
    fields.propietarioNombre = nombre;
    fields.apellido = apellido;
    fields.nombre = nombre;
  }

  let idRaw =
    fields.identificacionPropietario
    || fields.propietarioIdentificacion
    || fields.identificacion;
  if (idRaw != null && !isNullishOcrValue(idRaw)) {
    const digits = normalizeIdentificacionDigits(idRaw);
    if (digits) {
      fields.propietarioIdentificacion = digits;
      fields.identificacion = digits;
    }
  }

  if (fields.identificacion || fields.nombre || fields.apellido) {
    fields.tipoDoc = mapColombianOwnerDocType(fields.tipoDocPropietario || fields.tipoDoc);
  }
}

function mapPropietarioFromNacionalCarnet(fields) {
  mapOwnerFromCarnet(fields, mapVenezuelanOwnerDocType, 'nombre_first');
}

/** Documento colombiano (Licencia de Tránsito) → placa extranjera, no binacional. */
function isExtranjeroCarnetColombia(fields, tipoRaw, placaNorm, hasLinea) {
  if (tipoRaw === 'extranjero') return true;
  if (tipoRaw === 'colombia' || tipoRaw === 'colombiano') return true;
  if (tipoRaw === 'nacional' || tipoRaw === 'binacional') return false; // Gemini ya lo clasificó
  if (looksLikeCoPlaca(placaNorm)) return true;
  return Boolean(
    hasLinea
    && (fields.cilindrada != null || fields.vin || fields.numeroMotor || fields.serialMotor),
  );
}

/**
 * Mapeo de campos Licencia de Tránsito Colombia (LINEA→modelo, MODELO→año, etc.).
 * Usado en flujo extranjero (vehículo/documento colombiano).
 */
function applyColombiaTransitDocMapping(fields) {
  const linea = String(fields.linea || '').trim();
  const modeloRaw = String(fields.modelo || '').trim();
  const modeloIsYear = /^(19|20)\d{2}$/.test(modeloRaw);
  let yearCandidate = fields.anio ?? fields['año'];
  if ((yearCandidate == null || yearCandidate === '') && modeloIsYear) {
    yearCandidate = modeloRaw;
  }
  fields.modelo = (linea || (!modeloIsYear ? modeloRaw : '') || null);
  if (fields.modelo) fields.modelo = String(fields.modelo).toUpperCase();

  if (yearCandidate != null && yearCandidate !== '') {
    const yearStr = String(yearCandidate).match(/(?:19|20)\d{2}/)?.[0];
    const añoNum = yearStr ? parseInt(yearStr, 10) : NaN;
    const maxYear = new Date().getFullYear() + 1;
    fields['año'] =
      Number.isFinite(añoNum) && añoNum >= 1980 && añoNum <= maxYear
        ? String(añoNum)
        : null;
  }

  fields.serial = sanitizeVinOrMotor(fields.serial);
  fields.serialMotor = sanitizeVinOrMotor(fields.serialMotor);
  if (isNullishOcrValue(fields.modelo)) fields.modelo = null;
  if (fields.cilindrada != null && fields.cilindrada !== '') {
    fields.cilindrada = String(fields.cilindrada).trim();
  } else {
    fields.cilindrada = null;
  }
  if (fields.placa) {
    fields.placa = String(fields.placa).replace(/[\s-]/g, '').toUpperCase();
  }
  if (fields.marca) fields.marca = String(fields.marca).trim().toUpperCase();
  if (fields.color) {
    const c = String(fields.color).trim();
    fields.color = c ? c.charAt(0).toUpperCase() + c.slice(1).toLowerCase() : null;
  }

  mapPropietarioFromBinacionalCarnet(fields);

  delete fields.anio;
  delete fields.vin;
  delete fields.numeroMotor;
  delete fields.numero_motor;
}

/**
 * Normaliza campos del carnet vehicular.
 * - nacional: Venezuela INTT
 * - extranjero: Colombia (Licencia de Tránsito) → tipoPlaca extranjera
 * - binacional: vehículo venezolano hacia Colombia (no confundir con docs CO)
 */
function normalizeCertificadoFields(fields) {
  if (!fields || typeof fields !== 'object') return fields;

  for (const key of ['marca', 'modelo', 'linea', 'placa', 'serial', 'serialMotor', 'color', 'cilindrada', 'vin', 'numeroMotor', 'numero_motor']) {
    if (key in fields && isNullishOcrValue(fields[key])) fields[key] = null;
  }

  const tipoRaw = String(fields.tipoCarnet || fields.tipo_carnet || '').toLowerCase();
  const hasLinea = Boolean(sanitizeOcrString(fields.linea));
  const placaNorm = String(fields.placa || '').replace(/[\s-]/g, '').toUpperCase();

  if (fields.vin && !fields.serial) fields.serial = fields.vin;
  if (fields.numeroMotor && !fields.serialMotor) fields.serialMotor = fields.numeroMotor;
  if (fields.numero_motor && !fields.serialMotor) fields.serialMotor = fields.numero_motor;

  const isExtranjero = isExtranjeroCarnetColombia(fields, tipoRaw, placaNorm, hasLinea);
  const isBinacional = !isExtranjero && tipoRaw === 'binacional';
  // Campos corridos en TODAS las variantes: una placa VE vieja (GCP64G) puede caer como
  // extranjero si Gemini no devuelve tipoCarnet.
  const propietariosLeidos = variantesPropietario(fields);

  if (isExtranjero) {
    fields.tipoCarnet = 'extranjero';
    fields.tipoPlaca = 'extranjera';
    applyColombiaTransitDocMapping(fields);
    descartarCamposCorridos(fields, [...new Set([...propietariosLeidos, ...variantesPropietario(fields)])]);
    return fields;
  }

  if (isBinacional) {
    fields.tipoCarnet = 'binacional';
    fields.tipoPlaca = 'binacional';
    applyColombiaTransitDocMapping(fields);
    descartarCamposCorridos(fields, [...new Set([...propietariosLeidos, ...variantesPropietario(fields)])]);
    return fields;
  }

  // ── Nacional (Venezuela INTT) ────────────────────────────────────────────
  fields.tipoCarnet = 'nacional';
  fields.tipoPlaca = 'nacional';

  const modeloRaw = String(fields.modelo || '');
  let yearRaw = fields.anio ?? fields['año'];

  if (yearRaw != null && yearRaw !== '') {
    let yearStr = String(yearRaw).trim();

    const dualYear = yearStr.match(/^((?:19|20)\d{2})\s*\/\s*((?:19|20)\d{2})$/);
    if (dualYear) {
      yearStr = dualYear[1];
    } else {
      const embedded = yearStr.match(/(?:19|20)\d{2}/);
      if (embedded && yearStr.length > 4) {
        yearStr = embedded[0];
      }
    }

    const añoNum = parseInt(yearStr, 10);
    const suffixMatch = modeloRaw.match(/\/\s*(\d{1,2})\s*$/);
    if (suffixMatch) {
      const falseYear = 2000 + parseInt(suffixMatch[1], 10);
      if (añoNum === falseYear) {
        console.warn(
          `[OCR] año ${falseYear} descartado: parece sufijo del modelo "${modeloRaw}"`,
        );
        yearRaw = null;
      }
    }

    const maxYear = new Date().getFullYear() + 1;
    if (
      yearRaw != null &&
      Number.isFinite(añoNum) &&
      añoNum >= 1980 &&
      añoNum <= maxYear
    ) {
      fields['año'] = String(añoNum);
    } else if (yearRaw != null) {
      fields['año'] = null;
    }
  }

  const strippedModelo = modeloRaw.replace(/\s*\/\s*\d{1,2}\s*$/u, '').trim();
  const codeMatch = modeloRaw.match(/\b([A-Za-z]{1,4}\d{2,4}(?:-\d+)?)\b/);
  const fromLine = codeMatch ? codeMatch[1].replace(/\s*\/\s*\d{1,2}\s*$/u, '').trim() : '';

  const geminiModelo = String(fields.modelo || '').trim();
  let modelo = strippedModelo || geminiModelo;
  if (fromLine.length > modelo.length) modelo = fromLine;
  if (geminiModelo.length > modelo.length) modelo = geminiModelo;

  fields.modelo = isNullishOcrValue(modelo) ? null : modelo.toUpperCase();

  if (fields.placa) {
    fields.placa = String(fields.placa).replace(/[\s-]/g, '').toUpperCase();
  }

  fields.serial = sanitizeVinOrMotor(fields.serial);
  fields.serialMotor = sanitizeVinOrMotor(fields.serialMotor);
  if (fields.marca) fields.marca = String(fields.marca).trim().toUpperCase();
  if (fields.color) {
    const c = String(fields.color).trim();
    fields.color = c ? c.charAt(0).toUpperCase() + c.slice(1).toLowerCase() : null;
  }

  // Antes de mapear el propietario (que limpia y reparte el nombre): se compara con lo leído tal cual.
  const propietarios = variantesPropietario(fields);
  mapPropietarioFromNacionalCarnet(fields);
  descartarCamposCorridos(fields, [...new Set([...propietarios, ...variantesPropietario(fields)])]);
  // El motor es opcional: si se leyó el serial de carrocería en su lugar, queda vacío.
  if (fields.serialMotor && soloAlfanumerico(fields.serialMotor) === soloAlfanumerico(fields.serial)) {
    fields.serialMotor = null;
  }

  delete fields.anio;
  delete fields.vin;
  delete fields.numeroMotor;
  delete fields.numero_motor;
  return fields;
}

/**
 * Campos críticos que validamos por tipo de documento. Si están vacíos en la
 * primera respuesta, intentamos con el siguiente modelo de la cadena.
 */
const CRITICAL_FIELDS = {
  cedula:             ['identificacion', 'nombre', 'apellido'],
  licencia:           ['numeroLicencia'],
  // Marca y modelo también: una lectura con placa pero sin modelo suele ser una lectura
  // mala (VIN/placa inventados) y debe pasar al siguiente modelo.
  certificado:        ['placa', 'marca', 'modelo'],
  certificado_medico: ['identificacion', 'fechaVencimiento'],
  rif:                ['rif'],
  factura:            ['nfactura'],
  // compra_venta: identificación del comprador + placa o serial (ver validateCriticalFields).
};

/**
 * Verifica que los campos críticos del resultado estén presentes y no vacíos.
 * Devuelve { ok, missing[] } para diagnóstico.
 */
function validateCriticalFields(docType, fields) {
  if (Object.hasOwn(nauticalLabels, docType)) {
    return hasMinimumNauticalFields(docType, fields)
      ? { ok: true, missing: [] }
      : { ok: false, missing: ['matricula'] };
  }
  // Todo RIF trae DOMICILIO FISCAL: si falta la dirección, se reintenta con el siguiente modelo.
  const faltaDireccionRif = fields?.documentoTipo === 'rif'
    && (docType === 'cedula_rif' || docType === 'rif')
    && (!fields?.direccionFiscal || isNullishOcrValue(fields.direccionFiscal));
  // Solo cédula o RIF (patrimoniales): empresa válida con RIF + razón social, sin apellido.
  if (docType === 'cedula_rif') {
    const hasId = Boolean(
      (fields?.identificacion && !isNullishOcrValue(fields.identificacion)) ||
      (fields?.rif && !isNullishOcrValue(fields.rif))
    );
    const hasName = Boolean(
      (fields?.nombre && !isNullishOcrValue(fields.nombre)) ||
      (fields?.apellido && !isNullishOcrValue(fields.apellido)) ||
      (fields?.razonSocial && !isNullishOcrValue(fields.razonSocial))
    );
    const missing = [];
    if (!hasId) missing.push('identificacion');
    if (!hasName) missing.push('nombre');
    if (faltaDireccionRif) missing.push('direccionFiscal');
    return { ok: missing.length === 0, missing };
  }
  if (docType === 'compra_venta') return missingCompraVentaFields(fields);
  const required = CRITICAL_FIELDS[docType] || [];
  const missing = [];
  for (const f of required) {
    const v = fields ? fields[f] : null;
    if (v == null || isNullishOcrValue(v) || String(v).trim() === '') missing.push(f);
  }
  if (faltaDireccionRif) missing.push('direccionFiscal');
  return { ok: missing.length === 0, missing };
}

/**
 * Campo de validacion compartido por todos los esquemas.
 * Gemini SIEMPRE debe identificar el tipo de documento real en la imagen,
 * independientemente del slot donde se subio.
 *
 * Headers oficiales que la IA debe reconocer:
 *   - cedula:      "REPUBLICA BOLIVARIANA DE VENEZUELA" + "CEDULA DE IDENTIDAD"
 *   - licencia:    "Licencia para Conducir" + INTT
 *   - certificado: INTT VE ("CERTIFICADO DE CIRCULACION" / "TITULO DE PROPIEDAD" / "CERTIFICADO DE ORIGEN")
 *                  O Colombia ("LICENCIA DE TRANSITO" / "TARJETA DE REGISTRO DE REMOLQUE…")
 *   - rif:         "REGISTRO UNICO DE INFORMACION FISCAL" + SENIAT
 */
const DOC_TYPE_PROP = {
  type: Type.STRING,
  enum: ['cedula', 'licencia', 'certificado', 'certificado_medico', 'rif', 'pasaporte', 'factura', 'compra_venta', 'desconocido'],
  description:
    'Tipo de documento DETECTADO en la imagen, INDEPENDIENTE de lo que se haya pedido. ' +
    'Devuelve "cedula" si la imagen es documento de identidad personal: ' +
    '"CEDULA DE IDENTIDAD" (Venezuela) O "CEDULA DE CIUDADANIA" / "REPUBLICA DE COLOMBIA" (Colombia). ' +
    'Devuelve "licencia" si es licencia de conducir: ' +
    '"Licencia para Conducir" (INTT Venezuela) O "Licencia de Conduccion" (Colombia / Ministerio de Transporte). ' +
    'Devuelve "certificado" si es documento vehicular: ' +
    '"CERTIFICADO DE CIRCULACION" / "TITULO DE PROPIEDAD" / "CERTIFICADO DE ORIGEN" ' +
    '(INTT Venezuela; el de origen es del vehiculo nuevo, aun sin certificado de circulacion) ' +
    'O "LICENCIA DE TRANSITO" / "TARJETA DE REGISTRO DE REMOLQUE O SEMIRREMOLQUE" ' +
    '(Republica de Colombia / Ministerio de Transporte). ' +
    'Devuelve "certificado_medico" si es CERTIFICADO MEDICO PARA CONDUCIR VEHICULOS / CERTIFICADO MEDICO VIAL ' +
    '(Colegio de Medicos / Federación Médica Venezolana / MPPS). ' +
    'Devuelve "rif" si dice "REGISTRO UNICO DE INFORMACION FISCAL" (SENIAT). ' +
    'Devuelve "pasaporte" si es un PASAPORTE / PASSPORT de cualquier pais (zona MRZ de 2 lineas con "<" al pie, la primera empieza por "P"). ' +
    'Devuelve "factura" si es ticket / factura fiscal de farmacia o comercio ' +
    '(FARMATODO, FARMAHORRO, etc.) con la palabra FACTURA y un numero de factura. ' +
    'Devuelve "compra_venta" si es un DOCUMENTO DE VENTA de un vehiculo (notaria, registro o SAREN) con frases como ' +
    '"doy en venta pura y simple, perfecta e irrevocable"; si el archivo trae tambien el certificado del vehiculo ' +
    'y el tipo solicitado es certificado, devuelve "certificado". ' +
    'Devuelve "desconocido" si no es ninguno de los anteriores.',
};

/**
 * Esquemas de respuesta por tipo de documento.
 */
const VENCIMIENTO_IDENTIDAD = {
  type: Type.STRING,
  nullable: true,
  description: 'Fecha impresa en F. VENCIMIENTO de la cedula o FECHA DE VENCIMIENTO del RIF. ' +
    'DD/MM/YYYY o DD-MM-YYYY se devuelve YYYY-MM-DD; MM-YYYY o MM/YYYY se devuelve YYYY-MM sin inventar dia. Null si es ilegible o no aparece.',
};

const { fieldNames: nauticalFields, labels: nauticalLabels, hasMinimumNauticalFields } = require('./nauticalDocuments');
const nauticalSchema = {
  type: Type.OBJECT,
  required: ['documentoTipo'],
  properties: {
    documentoTipo: {
      type: Type.STRING,
      enum: [...DOC_TYPE_PROP.enum, ...Object.keys(nauticalLabels)],
      description: 'Clasifica por el encabezado real. Licencia/Patente de Navegación: embarcacion; rematriculación, registro naval o título náutico: renave; certificado de navegabilidad: navegabilidad. Usa licencia y certificado para documentos vehiculares.',
    },
    ...Object.fromEntries(nauticalFields.map(name => [name, { type: Type.STRING, nullable: true }])),
  },
};

const SCHEMAS = {
  embarcacion: nauticalSchema,
  renave: nauticalSchema,
  navegabilidad: nauticalSchema,
  cedula: {
    type: Type.OBJECT,
    properties: {
      documentoTipo: DOC_TYPE_PROP,
      nombre: { type: Type.STRING, description: 'Nombres del titular, todos y tal como aparecen' },
      apellido: { type: Type.STRING, description: 'Apellidos del titular, todos y tal como aparecen' },
      identificacion: {
        type: Type.STRING,
        description:
          'Numero de documento, solo digitos sin prefijo ni puntos. ' +
          'Venezuela: sin V-/E-. Colombia: campo NUMERO (ej. 1007028627).',
      },
      tipoDoc: {
        type: Type.STRING,
        enum: ['V', 'E', 'P'],
        description:
          'V=venezolano, E=extranjero/colombiano (C.C. Colombia), P=pasaporte',
      },
      paisEmisor: {
        type: Type.STRING,
        enum: ['VE', 'CO'],
        description: 'VE=Venezuela, CO=Colombia (Cedula de Ciudadania)',
      },
      fechaVencimiento: VENCIMIENTO_IDENTIDAD,
      fechaNacimiento: {
        type: Type.STRING,
        description:
          'SOLO el campo rotulado F. NACIMIENTO / FECHA DE NACIMIENTO. ' +
          'Cedula VE: el impreso es DD/MM/YYYY (ej. 08/10/1997 → 1997-10-08). ' +
          'NUNCA uses F. EXPEDICION, F. VENCIMIENTO ni un ano inventado. ' +
          'Si no lees F. NACIMIENTO, null. Formato de salida YYYY-MM-DD.',
      },
      sexo: {
        type: Type.STRING,
        enum: ['Masculino', 'Femenino'],
      },
      nacionalidad: {
        type: Type.STRING,
        description: 'Solo pasaporte: codigo de nacionalidad de 3 letras (ej. CHN, COL, VEN).',
      },
      mrz: {
        type: Type.STRING,
        description:
          'Solo pasaporte: las 2 lineas MRZ del pie, copiadas EXACTAS caracter por caracter con los "<", ' +
          'separadas por un salto de linea (44 caracteres cada una). Null si no es pasaporte.',
      },
      estadoCivil: {
        type: Type.STRING,
        enum: ['Soltero(a)', 'Casado(a)', 'Divorciado(a)', 'Viudo(a)'],
        description:
          'Estado civil del titular. La cedula venezolana lo trae con codigo: ' +
          'S=Soltero(a), C=Casado(a), D=Divorciado(a), V=Viudo(a). ' +
          'Devuelve siempre el valor expandido entre parentesis (ej. "Soltero(a)").',
      },
    },
    required: ['documentoTipo'],
  },

  /** Cédula o RIF (persona natural o jurídica). Solo productos con aceptaRif (patrimoniales). */
  cedula_rif: {
    type: Type.OBJECT,
    properties: {
      documentoTipo: DOC_TYPE_PROP,
      nombre: {
        type: Type.STRING,
        description: 'Nombres del titular (todos, tal como aparecen) si es persona natural, o razón social si es empresa / RIF jurídico',
      },
      apellido: {
        type: Type.STRING,
        description: 'Apellidos del titular (todos, tal como aparecen) si es persona natural. Para empresas o RIF jurídico dejar null',
      },
      razonSocial: {
        type: Type.STRING,
        description: 'Razón social o denominación comercial si es un RIF jurídico o comercial (SENIAT)',
      },
      rif: {
        type: Type.STRING,
        description: 'RIF completo con formato si es RIF (ej. J-12345678-9 o V-12345678-0)',
      },
      identificacion: {
        type: Type.STRING,
        description:
          'Numero de documento, solo digitos sin prefijo ni puntos. ' +
          'Venezuela Cédula/RIF: solo dígitos. Colombia: campo NUMERO (ej. 1007028627).',
      },
      tipoDoc: {
        type: Type.STRING,
        enum: ['V', 'E', 'J', 'G', 'C', 'P'],
        description:
          'V=venezolano, E=extranjero/colombiano (C.C. Colombia), J=juridico/empresa, G=gubernamental, C=comunal, P=pasaporte',
      },
      domicilioFiscal: {
        type: Type.STRING,
        nullable: true,
        description:
          'Solo RIF: copia LITERAL y COMPLETA del texto tras "DOMICILIO FISCAL" (incluye ciudad, estado y "ZONA POSTAL nnnn"). ' +
          'Obligatorio si el documento es RIF. Null si es cédula.',
      },
      direccionFiscal: {
        type: Type.STRING,
        description:
          'Solo RIF: texto tras "DOMICILIO FISCAL" SIN el estado ni "ZONA POSTAL". Null si es cédula.',
      },
      estadoFiscal: {
        type: Type.STRING,
        description: 'Solo RIF: estado de Venezuela al final del domicilio fiscal (ej. NUEVA ESPARTA, DISTRITO CAPITAL).',
      },
      zonaPostal: {
        type: Type.STRING,
        description: 'Solo RIF: 4 dígitos tras "ZONA POSTAL".',
      },
      fechaInscripcion: {
        type: Type.STRING,
        description: 'Solo RIF: FECHA DE INSCRIPCIÓN en YYYY-MM-DD (el impreso es DD/MM/YYYY).',
      },
      fechaVencimiento: VENCIMIENTO_IDENTIDAD,
      nComprobante: {
        type: Type.STRING,
        description: 'Solo RIF: N° COMPROBANTE (NO es el RIF ni la identificación).',
      },
      paisEmisor: {
        type: Type.STRING,
        enum: ['VE', 'CO'],
        description: 'VE=Venezuela, CO=Colombia (Cedula de Ciudadania)',
      },
      fechaNacimiento: {
        type: Type.STRING,
        description:
          'SOLO el campo rotulado F. NACIMIENTO / FECHA DE NACIMIENTO. ' +
          'Cedula VE: el impreso es DD/MM/YYYY (ej. 08/10/1997 → 1997-10-08). ' +
          'NUNCA uses F. EXPEDICION, F. VENCIMIENTO ni un ano inventado. ' +
          'Si no lees F. NACIMIENTO o es empresa, null. Formato de salida YYYY-MM-DD.',
      },
      sexo: {
        type: Type.STRING,
        enum: ['Masculino', 'Femenino'],
      },
      nacionalidad: {
        type: Type.STRING,
        description: 'Solo pasaporte: codigo de nacionalidad de 3 letras (ej. CHN, COL, VEN).',
      },
      mrz: {
        type: Type.STRING,
        description:
          'Solo pasaporte: las 2 lineas MRZ del pie, copiadas EXACTAS caracter por caracter con los "<", ' +
          'separadas por un salto de linea (44 caracteres cada una). Null si no es pasaporte.',
      },
      estadoCivil: {
        type: Type.STRING,
        enum: ['Soltero(a)', 'Casado(a)', 'Divorciado(a)', 'Viudo(a)'],
        description:
          'Estado civil del titular. La cedula venezolana lo trae con codigo: ' +
          'S=Soltero(a), C=Casado(a), D=Divorciado(a), V=Viudo(a). ' +
          'Devuelve siempre el valor expandido entre parentesis (ej. "Soltero(a)"). Si es empresa, null.',
      },
    },
    required: ['documentoTipo', 'domicilioFiscal'],
  },

  licencia: {
    type: Type.OBJECT,
    properties: {
      documentoTipo: DOC_TYPE_PROP,
      nombre: { type: Type.STRING, description: 'Nombres del titular de la licencia, todos y tal como aparecen' },
      apellido: { type: Type.STRING, description: 'Apellidos del titular de la licencia, todos y tal como aparecen' },
      identificacion: {
        type: Type.STRING,
        description:
          'Cedula / C.I. / documento de identidad del TITULAR de la licencia, solo digitos. ' +
          'NO pongas aqui el numero de la licencia.',
      },
      tipoDoc: {
        type: Type.STRING,
        enum: ['V', 'E', 'P'],
        description: 'V=venezolano, E=extranjero/colombiano, P=pasaporte',
      },
      fechaNacimiento: {
        type: Type.STRING,
        description:
          'SOLO fecha de nacimiento del titular (no vencimiento). ' +
          'VE: DD/MM/YYYY impreso → YYYY-MM-DD. Si no aparece, null.',
      },
      numeroLicencia: {
        type: Type.STRING,
        description: 'Numero de la licencia de conducir (campo No.), distinto de la cedula',
      },
      categoria: {
        type: Type.STRING,
        description: 'Grado o categoria (1ra, 2da, 3ra, 4ta, 5ta, A, B, C)',
      },
      vencimiento: {
        type: Type.STRING,
        description: 'Fecha de vencimiento en formato YYYY-MM-DD',
      },
    },
    required: ['documentoTipo'],
  },

  certificado: {
    type: Type.OBJECT,
    properties: {
      documentoTipo: DOC_TYPE_PROP,
      tipoCarnet: {
        type: Type.STRING,
        enum: ['nacional', 'binacional', 'extranjero'],
        description:
          'Variante del documento vehicular. "nacional" = Venezuela INTT ' +
          '(CERTIFICADO DE CIRCULACION / TITULO DE PROPIEDAD). ' +
          '"extranjero" = Colombia Ministerio de Transporte ' +
          '(LICENCIA DE TRANSITO / TARJETA DE REGISTRO DE REMOLQUE O SEMIRREMOLQUE) — placa extranjera. ' +
          '"binacional" = vehiculo venezolano con permiso binacional hacia Colombia (NO es documento colombiano).',
      },
      placa: {
        type: Type.STRING,
        description: 'Placa del vehiculo, sin espacios ni guiones (ej. AE123KT o WON028)',
      },
      marca: { type: Type.STRING, description: 'Marca o fabricante del vehiculo (ej. BERA, BMW, SHACMAN)' },
      linea: {
        type: Type.STRING,
        description:
          'Solo Colombia extranjero: valor del campo LINEA / LINEA (ej. X5000, T800, 320I, LUV). ' +
          'En documentos venezolanos deja null.',
      },
      modelo: {
        type: Type.STRING,
        description:
          'Venezuela: codigo completo del modelo bajo la marca (ej. "BR200-2" desde "BR200-2 / 22"). ' +
          'Colombia: NO pongas aqui el ano; el ano va en "anio". Si no hay LINEA separada, ' +
          'puedes repetir la linea aqui; preferible llenar "linea".',
      },
      anio: {
        type: Type.STRING,
        description:
          'Ano del vehiculo en 4 digitos (ej. "2025"). ' +
          'Venezuela INTT: esquina INFERIOR DERECHA AAAA/AAAA — usa el primer ano. ' +
          'Colombia: campo etiquetado MODELO (es el ano, NO la linea). ' +
          'NO uses numeros tras "/" en la linea del modelo venezolano (ej. "BR200-2 / 22").',
      },
      serial: {
        type: Type.STRING,
        description:
          'VIN / serial de carroceria. Venezuela: serial carroceria. ' +
          'Colombia: campo VIN, o NÚMERO DE IDENTIFICACIÓN / NÚMERO DE CHASIS / NÚMERO DE SERIE. ' +
          'Si aparece enmascarado con ****** devuelve null.',
      },
      serialMotor: {
        type: Type.STRING,
        description:
          'Numero de motor. Venezuela: campo SERIAL MOTOR si esta impreso; si no, null. Colombia: NÚMERO DE MOTOR. Remolques/semirremolques suelen no tenerlo (null). ' +
          'Si aparece ****** devuelve null.',
      },
      cilindrada: {
        type: Type.STRING,
        description:
          'Cilindrada CC tal como aparece (ej. "13.000", "1.998", "2.300"). ' +
          'Solo documentos colombianos con CILINDRADA CC. Remolques: null.',
      },
      color: {
        type: Type.STRING,
        description:
          'Color principal de la carroceria (ej: "Blanco", "Negro", "Plata", "Azul"). ' +
          'Capitaliza la primera letra. Si hay dos colores con "/", usa el primero. ' +
          'Si no aparece, null.',
      },
      propietario: {
        type: Type.STRING,
        description:
          'Nombre completo del propietario. Colombia: PROPIETARIO APELLIDO(S) Y NOMBRE(S). ' +
          'Venezuela INTT: titular en TITULO DE PROPIEDAD / CERTIFICADO DE CIRCULACION.',
      },
      identificacionPropietario: {
        type: Type.STRING,
        description:
          'Cédula del propietario (solo digitos). Colombia: tras C.C. / C.E. ' +
          'Venezuela INTT: C.I. / Cédula / RIF del titular si aparece en el documento.',
      },
      tipoDocPropietario: {
        type: Type.STRING,
        description:
          'Prefijo del documento del propietario (V, E, J, CC, CE, NIT). ' +
          'Venezuela: V o E según C.I.; Colombia: CC, CE o NIT.',
      },
      tipoVehiculo: {
        type: Type.STRING,
        description:
          'Clase/tipo impreso en el carnet INTT (ej. PASEO, MOTO PARTICULAR, RUSTICO, CAMIONETA). ' +
          'Solo Venezuela nacional; null si no aparece.',
      },
      claseUso: {
        type: Type.STRING,
        description:
          'Uso o clase adicional en el carnet (ej. PARTICULAR, PUBLICO). Null si no aparece.',
      },
    },
    required: ['documentoTipo', 'tipoCarnet'],
  },

  rif: {
    type: Type.OBJECT,
    properties: {
      documentoTipo: DOC_TYPE_PROP,
      rif: {
        type: Type.STRING,
        description: 'RIF en formato J-XXXXXXXX-X o V-XXXXXXX-X',
      },
      razonSocial: {
        type: Type.STRING,
        description: 'Razon social o nombre completo del contribuyente',
      },
      identificacion: {
        type: Type.STRING,
        description: 'Solo los 9 digitos del RIF (sin letra ni guiones). NUNCA el codigo de FIRMA AUTORIZADA ni el N° COMPROBANTE.',
      },
      tipoDoc: {
        type: Type.STRING,
        enum: ['V', 'E', 'J', 'G', 'C', 'P'],
        description: 'Letra del RIF: J=juridico, G=gubernamental, C=comunal, V/E=persona natural',
      },
      domicilioFiscal: {
        type: Type.STRING,
        nullable: true,
        description:
          'Solo RIF: copia LITERAL y COMPLETA del texto tras "DOMICILIO FISCAL" (incluye ciudad, estado y "ZONA POSTAL nnnn"). ' +
          'Obligatorio si el documento es RIF. Null si es cédula.',
      },
      direccionFiscal: {
        type: Type.STRING,
        description:
          'Solo RIF: texto tras "DOMICILIO FISCAL" SIN el estado ni "ZONA POSTAL". Null si es cédula.',
      },
      estadoFiscal: {
        type: Type.STRING,
        description: 'Solo RIF: estado de Venezuela al final del domicilio fiscal (ej. NUEVA ESPARTA, DISTRITO CAPITAL).',
      },
      zonaPostal: {
        type: Type.STRING,
        description: 'Solo RIF: 4 dígitos tras "ZONA POSTAL".',
      },
      fechaInscripcion: {
        type: Type.STRING,
        description: 'Solo RIF: FECHA DE INSCRIPCIÓN en YYYY-MM-DD (el impreso es DD/MM/YYYY).',
      },
      fechaVencimiento: {
        type: Type.STRING,
        description: 'Solo RIF: FECHA DE VENCIMIENTO en YYYY-MM-DD. Null si no aparece.',
      },
      nComprobante: {
        type: Type.STRING,
        description: 'Solo RIF: N° COMPROBANTE (NO es el RIF ni la identificación).',
      },
    },
    required: ['documentoTipo', 'domicilioFiscal'],
  },

  certificado_medico: {
    type: Type.OBJECT,
    properties: {
      documentoTipo: DOC_TYPE_PROP,
      nombre: { type: Type.STRING, nullable: true, description: 'Nombre(s) del titular del certificado médico' },
      apellido: { type: Type.STRING, nullable: true, description: 'Apellido(s) del titular del certificado médico' },
      identificacion: {
        type: Type.STRING,
        nullable: true,
        description: 'Cédula / C.I. del titular del certificado médico, solo dígitos sin prefijo ni puntos.',
      },
      tipoDoc: {
        type: Type.STRING,
        nullable: true,
        enum: ['V', 'E', 'P'],
        description: 'V=venezolano, E=extranjero, P=pasaporte',
      },
      grado: {
        type: Type.STRING,
        nullable: true,
        description: 'Grado para conducir autorizado (ej. 2do, 3ro, 4to, 5to) si aparece.',
      },
      fechaExpedicion: {
        type: Type.STRING,
        nullable: true,
        description: 'Fecha rotulada EXPEDIDO / FECHA DE EXPEDICIÓN (puede venir como DD / MM / YYYY), devuelta en YYYY-MM-DD si aparece.',
      },
      fechaVencimiento: {
        type: Type.STRING,
        nullable: true,
        description:
          'Fecha de vencimiento del certificado médico vial, rotulada VENCE / VENCIMIENTO / VÁLIDO HASTA ' +
          '(puede venir manuscrita o impresa con espacios, p. ej. "27 / 01 / 2030" → "2030-01-27"). ' +
          'DD/MM/YYYY o DD-MM-YYYY se devuelve YYYY-MM-DD; MM-YYYY o MM/YYYY se devuelve YYYY-MM sin inventar dia. ' +
          'NO uses la fecha de EXPEDIDO ni de nacimiento. Null solo si es ilegible o no aparece.',
      },
    },
    required: ['documentoTipo'],
  },

  factura: {
    type: Type.OBJECT,
    properties: {
      documentoTipo: DOC_TYPE_PROP,
      nfactura: {
        type: Type.STRING,
        description:
          'Numero de FACTURA fiscal (no el ticket). Suele estar a la derecha de la palabra FACTURA, ' +
          'con ceros a la izquierda (ej. 00162341, 00169063, 00113430). Solo digitos.',
      },
      fecha: {
        type: Type.STRING,
        description: 'Fecha de la factura si aparece (DD-MM-YYYY o YYYY-MM-DD).',
      },
      rifComercio: {
        type: Type.STRING,
        description: 'RIF del comercio emisor (ej. J-000202001).',
      },
      itemLaMundial: {
        type: Type.STRING,
        description:
          'Texto LITERAL de la linea de item vendido que sea un producto de La Mundial de Seguros ' +
          '(ej. "Tarjeta La Mundial De Segur (E)", "POLIZA DE GASTOS FUNERARIOS (E)"). ' +
          'Cadena vacia si ningun item es de La Mundial, una poliza o un seguro. No inventes.',
      },
    },
    required: ['documentoTipo'],
  },

  // Documento de compra-venta de vehiculo usado (iTop R-095526).
  compra_venta: {
    type: Type.OBJECT,
    properties: {
      documentoTipo: DOC_TYPE_PROP,
      nombreComprador: { type: Type.STRING, description: 'Nombre(s) del COMPRADOR: la persona a quien se le da en venta el vehiculo.' },
      apellidoComprador: { type: Type.STRING, description: 'Apellido(s) del COMPRADOR.' },
      identificacionComprador: { type: Type.STRING, description: 'Cedula del COMPRADOR si es persona natural (NO su RIF), o RIF si es empresa; solo digitos (sin V-, puntos ni guiones).' },
      tipoDocComprador: { type: Type.STRING, description: 'Letra del documento del COMPRADOR: V, E o J.' },
      propietarioAnterior: { type: Type.STRING, description: 'Nombre completo de quien VENDE el vehiculo (propietario anterior).' },
      identificacionPropietarioAnterior: { type: Type.STRING, description: 'Cedula o RIF de quien VENDE, solo digitos.' },
      tipoDocPropietarioAnterior: { type: Type.STRING, description: 'Letra del documento de quien VENDE: V, E o J.' },
      placa: { type: Type.STRING, description: 'Placa del vehiculo vendido, sin espacios ni guiones (ej. AE123KT).' },
      serial: { type: Type.STRING, description: 'Serial de carroceria / NIV / VIN del vehiculo vendido.' },
      serialMotor: { type: Type.STRING, description: 'Serial del motor del vehiculo vendido.' },
      marca: { type: Type.STRING, description: 'Marca del vehiculo (ej. TOYOTA).' },
      modelo: { type: Type.STRING, description: 'Modelo del vehiculo (ej. COROLLA).' },
      anio: { type: Type.STRING, description: 'Ano del vehiculo en 4 digitos.' },
      color: { type: Type.STRING, description: 'Color del vehiculo.' },
      fechaDocumento: { type: Type.STRING, description: 'Fecha de la venta o de la autenticacion en YYYY-MM-DD, si aparece.' },
    },
    required: ['documentoTipo'],
  },
};

const VALIDATION_PREAMBLE =
  'PASO 1 (OBLIGATORIO): Identifica el HEADER del documento y devuelve documentoTipo: ' +
  '"cedula" si ves documento de identidad personal: ' +
  '"CEDULA DE IDENTIDAD" (Venezuela) O "CEDULA DE CIUDADANIA" / "REPUBLICA DE COLOMBIA"; ' +
  '"licencia" si ves licencia de conducir: ' +
  '"Licencia para Conducir" (INTT Venezuela) O "Licencia de Conduccion" (Colombia); ' +
  '"certificado" si ves documento de vehiculo: ' +
  '"CERTIFICADO DE CIRCULACION" / "TITULO DE PROPIEDAD" / "CERTIFICADO DE ORIGEN" ' +
  '(INTT Venezuela; el de origen es del vehiculo nuevo, aun sin certificado de circulacion) ' +
  'O "LICENCIA DE TRANSITO" / "TARJETA DE REGISTRO DE REMOLQUE O SEMIRREMOLQUE" ' +
  '(Republica de Colombia / Ministerio de Transporte); ' +
  '"certificado_medico" si ves un CERTIFICADO MEDICO PARA CONDUCIR VEHICULOS / CERTIFICADO MEDICO VIAL ' +
  '(Colegio de Medicos / Federacion Medica Venezolana / MPPS); ' +
  '"rif" si ves "REGISTRO UNICO DE INFORMACION FISCAL" del SENIAT; ' +
  '"pasaporte" si ves un PASAPORTE / PASSPORT de cualquier pais (zona MRZ con "<" al pie); ' +
  '"factura" si ves un ticket o factura fiscal de comercio (palabra FACTURA + numero); ' +
  '"compra_venta" si ves un documento de venta de vehiculo (notaria, registro o SAREN: "doy en venta pura y simple, ' +
  'perfecta e irrevocable"); si ademas trae el certificado del vehiculo y el tipo solicitado es certificado, devuelve "certificado"; ' +
  '"desconocido" en cualquier otro caso. ' +
  'PASO 2: Si y SOLO SI documentoTipo coincide con el tipo solicitado, extrae los demas campos. ' +
  'Si NO coincide, devuelve solamente documentoTipo y deja el resto en null. ' +
  'NUNCA inventes datos para forzar el tipo solicitado. ';

const nauticalPrompt =
  'PASO 1 (OBLIGATORIO): Clasifica honestamente el encabezado real en documentoTipo: ' +
  '"embarcacion" (Licencia/Patente de Navegación), "renave" (registro naval o propiedad náutica), ' +
  '"navegabilidad" (Certificado de Navegabilidad), "cedula", "rif", "pasaporte", "licencia", ' +
  '"certificado", "factura" o "desconocido", aunque difiera del documento solicitado. ' +
  'PASO 2: Extrae datos SOLO SI corresponde al documento náutico solicitado y es legible. ' +
  'Si no coincide o no es legible, deja todos los demás campos en null. ' +
  'NUNCA inventes datos para forzar el tipo solicitado. ' +
  'Lee nombre actual y matrícula del buque, tipo y servicio (uso), constructor o marca del casco, modelo, año de construcción, ' +
  'materialCasco (Material de construcción del casco: Fibra de Vidrio, Aluminio, Acero, Madera, etc., o null si no figura), ' +
  'serial del casco u OMI, y resume cantidad, marca, modelo, potencia y seriales de motores. ' +
  'Transcribe arqueos conservando separadores impresos, puerto de registro, bandera y zona de navegación. ' +
  'Convierte las fechas a YYYY-MM-DD: fecha de registro o adquisición en fechaAdquisicion y válido hasta en fechaVencimiento. ' +
  'Lee propietario o armador, su tipo y número de identificación y domicilio. Devuelve null para campos ausentes.';

const PROMPTS = {
  ...Object.fromEntries(Object.entries(nauticalLabels).map(([type, label]) =>
    [type, 'Documento solicitado: ' + label + '. ' + nauticalPrompt])),
  cedula:
    VALIDATION_PREAMBLE +
    'Tipo solicitado: DOCUMENTO DE IDENTIDAD PERSONAL (Venezuela o Colombia — flujo RCV extranjero — o PASAPORTE). ' +
    '=== Si es PASAPORTE (cualquier pais; este slot TAMBIEN acepta pasaporte) === ' +
    'documentoTipo="pasaporte", tipoDoc="P". identificacion = numero de pasaporte TAL CUAL, alfanumerico (ej. EM2849387). ' +
    'apellido = SURNAME/APELLIDOS; nombre = GIVEN NAMES/NOMBRES; sexo; fechaNacimiento YYYY-MM-DD; ' +
    'nacionalidad = codigo de 3 letras; mrz = las 2 lineas MRZ exactas. estadoCivil = null. ' +
    '=== Venezuela === ' +
    'Header "CEDULA DE IDENTIDAD". tipoDoc="V" si VENEZOLANO, "E" si EXTRANJERO. ' +
    '=== Colombia === ' +
    'Header "REPUBLICA DE COLOMBIA" + "CEDULA DE CIUDADANIA". paisEmisor="CO", tipoDoc="E". ' +
    'apellido = campo APELLIDOS; nombre = campo NOMBRES; identificacion = NUMERO (solo digitos). ' +
    'fechaNacimiento = UNICAMENTE F. NACIMIENTO (VE: DD/MM/YYYY → YYYY-MM-DD). ' +
    'Ejemplo: 08/10/1997 es 1997-10-08 (8 de octubre de 1997), NO 1997-08-10 ni otro ano. ' +
    'Lee F. VENCIMIENTO por separado en fechaVencimiento. No uses F. EXPEDICION. NUNCA inventes el ano (p. ej. 1945). ' +
    'El campo identificacion debe contener solo digitos. ' +
    'Para estadoCivil venezolano: S->"Soltero(a)", C->"Casado(a)", D->"Divorciado(a)", V->"Viudo(a)".',
  cedula_rif:
    VALIDATION_PREAMBLE +
    'Tipo solicitado: DOCUMENTO DE IDENTIDAD PERSONAL O RIF (Cédula de Venezuela o Colombia, Pasaporte, o Registro Único de Información Fiscal RIF del SENIAT de persona natural o jurídica). ' +
    '=== Si es Cédula de Identidad (Venezuela o Colombia) === ' +
    'Venezuela: Header "CEDULA DE IDENTIDAD". tipoDoc="V" si VENEZOLANO, "E" si EXTRANJERO. ' +
    'Colombia: Header "REPUBLICA DE COLOMBIA" + "CEDULA DE CIUDADANIA". paisEmisor="CO", tipoDoc="E". ' +
    'apellido = campo APELLIDOS; nombre = campo NOMBRES; identificacion = NUMERO (solo digitos). ' +
    'fechaNacimiento = UNICAMENTE F. NACIMIENTO (VE: DD/MM/YYYY → YYYY-MM-DD). ' +
    'Ejemplo: 08/10/1997 es 1997-10-08 (8 de octubre de 1997), NO 1997-08-10 ni otro ano. ' +
    'Lee F. VENCIMIENTO por separado en fechaVencimiento. No uses F. EXPEDICION. NUNCA inventes el ano (p. ej. 1945). ' +
    'El campo identificacion debe contener solo digitos. ' +
    'Para estadoCivil venezolano: S->"Soltero(a)", C->"Casado(a)", D->"Divorciado(a)", V->"Viudo(a)". ' +
    '=== Si es PASAPORTE (cualquier pais; este slot TAMBIEN acepta pasaporte) === ' +
    'documentoTipo="pasaporte", tipoDoc="P". identificacion = numero de pasaporte TAL CUAL, alfanumerico (ej. EM2849387). ' +
    'apellido = SURNAME/APELLIDOS; nombre = GIVEN NAMES/NOMBRES; sexo; fechaNacimiento YYYY-MM-DD; ' +
    'nacionalidad = codigo de 3 letras; mrz = las 2 lineas MRZ exactas. estadoCivil = null. ' +
    '=== Si es RIF (SENIAT Venezuela) === ' +
    'Header "REGISTRO UNICO DE INFORMACION FISCAL" (SENIAT). ' +
    'rif = numero de RIF completo con letra y guiones (ej. J-12345678-9, V-12345678-0, G-20001234-5, E-81234567-9). ' +
    'identificacion = solo los digitos del RIF (sin letra ni guiones). ' +
    'tipoDoc = primera letra del RIF ("J", "V", "G", "E" o "C"). ' +
    'Si es persona jurídica o empresa: razonSocial = nombre de la empresa / razón social; nombre = razonSocial; apellido = null; fechaNacimiento = null; sexo = null; estadoCivil = null. ' +
    'REGLAS RIF: el RIF es la letra J/G/V/E/C seguida de 9 digitos (con o sin guiones, o tras "RIF:"). ' +
    'IGNORA el codigo de 10 digitos + guion + 3 letras junto a "FIRMA AUTORIZADA" o "SISTEMA" (ej. 3313005495-IKX): NO es el RIF. ' +
    'IGNORA el N° COMPROBANTE: va solo en nComprobante. ' +
    'razonSocial = texto a la derecha del RIF (formato clasico) o la linea siguiente a "RIF:" (RIF Digital v2.0). ' +
    'DOMICILIO FISCAL (OBLIGATORIO en todo RIF, nunca null): formato clasico = en la MISMA linea tras la etiqueta en negrita "DOMICILIO FISCAL"; ' +
    'RIF Digital v2.0 = en el bloque "IDENTIFICACION DEL CONTRIBUYENTE", en la(s) linea(s) bajo "DOMICILIO FISCAL:". ' +
    'domicilioFiscal = copia literal de TODO ese texto (incluye ciudad, estado y ZONA POSTAL); ' +
    'direccionFiscal = texto tras "DOMICILIO FISCAL" sin el estado ni la zona postal; estadoFiscal = estado de Venezuela al final del domicilio; ' +
    'zonaPostal = 4 digitos tras "ZONA POSTAL". fechaInscripcion y fechaVencimiento en YYYY-MM-DD (impreso DD/MM/YYYY). ' +
    'Si es RIF de persona natural (V o E): apellido = APELLIDOS y nombre = NOMBRES del contribuyente (el SENIAT imprime APELLIDOS NOMBRES), razonSocial = null; ' +
    'direccionFiscal igual que en empresa; fechaNacimiento solo si aparece impresa (si no, null). NUNCA inventes datos.',
  licencia:
    VALIDATION_PREAMBLE +
    'Tipo solicitado: LICENCIA DE CONDUCIR (Venezuela INTT o Colombia — flujo RCV extranjero). ' +
    '=== Venezuela === "Licencia para Conducir" INTT. ' +
    '=== Colombia === "Licencia de Conduccion" Republica de Colombia / Ministerio de Transporte. ' +
    'identificacion = C.I. / cedula del TITULAR (solo digitos). NUNCA copies numeroLicencia a identificacion. ' +
    'nombre y apellido = titular de la licencia. fechaNacimiento si aparece. ' +
    'numeroLicencia = numero del documento (campo No.). ' +
    'Pon especial atencion a la fecha de vencimiento y al grado o categoria.',
  certificado:
    VALIDATION_PREAMBLE +
    'Tipo solicitado: DOCUMENTO VEHICULAR (carnet de circulacion). ' +
    'Detecta la variante en tipoCarnet: ' +
    '"nacional" si es Venezuela INTT (CERTIFICADO DE CIRCULACION / TITULO DE PROPIEDAD / ' +
    'CERTIFICADO DE ORIGEN de vehiculo nuevo); ' +
    '"extranjero" si es Colombia (LICENCIA DE TRANSITO o TARJETA DE REGISTRO DE REMOLQUE/SEMIRREMOLQUE ' +
    'del Ministerio de Transporte / Republica de Colombia — placa extranjera). ' +
    '"binacional" SOLO si es carnet venezolano INTT con indicacion explicita de permiso binacional ' +
    '(vehiculo venezolano hacia Colombia; NO uses binacional para documentos colombianos). ' +
    'La placa debe ir sin espacios ni guiones. ' +
    '=== SI tipoCarnet=nacional (Venezuela) === ' +
    'ANO: esquina INFERIOR DERECHA AAAA/AAAA; solo el primer ano. ' +
    'NUNCA uses el numero tras "/" en la linea del MODELO (ej. "BR200-2 / 22"). ' +
    'MODELO: codigo completo bajo la marca (ej. "BR200-2"). linea y cilindrada: null. ' +
    'serial: serial de carroceria. Extrae COLOR si aparece. ' +
    'serialMotor: copia el campo "SERIAL MOTOR" / "SERIAL DEL MOTOR" tal cual, solo si esta impreso (Certificado de Registro de Vehiculo, ' +
    'Certificado de Origen). El carnet de circulacion suele NO traerlo: en ese caso null. ' +
    'NUNCA copies ahi el serial de carroceria, el N.I.V. ni el serial de chasis. ' +
    'propietario = nombre del titular si aparece en el documento. ' +
    'identificacionPropietario = C.I. / cédula del titular (solo digitos). ' +
    'tipoDocPropietario = V, E o J segun el prefijo del documento. ' +
    'tipoVehiculo = clase impresa (PASEO, MOTO PARTICULAR, RUSTICO, CAMIONETA…). ' +
    'claseUso = uso si aparece (PARTICULAR, PUBLICO…). ' +
    '=== SI tipoCarnet=extranjero (Colombia — placa extranjera) === ' +
    'PLACA = campo PLACA / No. DE PLACA. ' +
    'linea = campo LINEA (equivale al modelo comercial: X5000, T800, 320I…). ' +
    'anio = campo MODELO (en Colombia MODELO es el ANO en 4 digitos, ej. 2023). ' +
    'marca = MARCA. color = COLOR si existe. ' +
    'serial = VIN, o NÚMERO DE IDENTIFICACIÓN / NÚMERO DE CHASIS / NÚMERO DE SERIE (prioriza VIN). ' +
    'serialMotor = NÚMERO DE MOTOR (null en remolques/semirremolques). ' +
    'cilindrada = CILINDRADA CC tal cual (ej. "13.000"). ' +
    'propietario = PROPIETARIO APELLIDO(S) Y NOMBRE(S) completo. ' +
    'identificacionPropietario = numero tras C.C. / C.E. (solo digitos). ' +
    'tipoDocPropietario = CC, CE o NIT segun el carnet. ' +
    'Si un valor esta enmascarado con ****** usa null. ' +
    'NO confundas la LICENCIA DE TRANSITO colombiana con la licencia de conducir venezolana.',
  rif:
    VALIDATION_PREAMBLE +
    'Tipo solicitado: REGISTRO UNICO DE INFORMACION FISCAL (RIF) venezolano (SENIAT). ' +
    'Mantiene el formato canonico con guiones (ej. J-12345678-9). identificacion = solo los 9 digitos; tipoDoc = la letra. ' +
    'REGLAS RIF: el RIF es la letra J/G/V/E/C seguida de 9 digitos (con o sin guiones, o tras "RIF:"). ' +
    'IGNORA el codigo de 10 digitos + guion + 3 letras junto a "FIRMA AUTORIZADA" o "SISTEMA" (ej. 3313005495-IKX): NO es el RIF. ' +
    'IGNORA el N° COMPROBANTE: va solo en nComprobante. ' +
    'razonSocial = texto a la derecha del RIF (formato clasico) o la linea siguiente a "RIF:" (RIF Digital v2.0). ' +
    'DOMICILIO FISCAL (OBLIGATORIO en todo RIF, nunca null): formato clasico = en la MISMA linea tras la etiqueta en negrita "DOMICILIO FISCAL"; ' +
    'RIF Digital v2.0 = en el bloque "IDENTIFICACION DEL CONTRIBUYENTE", en la(s) linea(s) bajo "DOMICILIO FISCAL:". ' +
    'domicilioFiscal = copia literal de TODO ese texto (incluye ciudad, estado y ZONA POSTAL); ' +
    'direccionFiscal = texto tras "DOMICILIO FISCAL" sin el estado ni la zona postal; estadoFiscal = estado de Venezuela al final del domicilio; ' +
    'zonaPostal = 4 digitos tras "ZONA POSTAL". fechaInscripcion y fechaVencimiento en YYYY-MM-DD (impreso DD/MM/YYYY). ' +
    'Si es persona juridica, apellido = null.',
  certificado_medico:
    VALIDATION_PREAMBLE +
    'Tipo solicitado: CERTIFICADO MEDICO VIAL / CERTIFICADO MEDICO PARA CONDUCIR VEHICULOS (Venezuela). ' +
    'Extrae identificacion (solo digitos de la cedula del titular), tipoDoc (V o E), nombre, apellido, grado, ' +
    'fechaExpedicion (campo EXPEDIDO, YYYY-MM-DD) y fechaVencimiento (campo VENCE / VENCIMIENTO / VALIDO HASTA: ' +
    'YYYY-MM-DD si trae dia/mes/ano —ej. "27 / 01 / 2030" → "2030-01-27"— o YYYY-MM si solo trae mes/ano). ' +
    'No confundas EXPEDIDO ni fecha de nacimiento con fechaVencimiento.',
  factura:
    VALIDATION_PREAMBLE +
    'Tipo solicitado: FACTURA FISCAL venezolana (ticket termico de farmacia o comercio). ' +
    'Debe verse la palabra FACTURA (no confundir con ticket, caja, ni codigo de barras). ' +
    'nfactura = el numero alineado con "FACTURA" o "FACTURA:", con ceros a la izquierda. ' +
    'Ejemplos: 00162341, 00169063, 00113430. Solo digitos. ' +
    'NO uses el numero de Ticket, Tienda, Caja, ni el serial del pie (T4XX...). ' +
    'Puede aparecer un item "Tarjeta La Mundial" o "Poliza de Gastos Funerarios"; no lo copies como nfactura. ' +
    'itemLaMundial = copia literal de esa linea de item; si no hay ningun item de La Mundial/poliza/seguro, deja itemLaMundial vacio.',
  compra_venta:
    VALIDATION_PREAMBLE +
    'Tipo solicitado: DOCUMENTO DE COMPRA-VENTA de un vehiculo usado (Venezuela). ' +
    'El archivo puede tener varias paginas: planilla del SAREN, el documento de venta, la nota de autenticacion ' +
    'de la notaria, el certificado de registro del INTT, cedulas y otros soportes. Si alguna pagina es el documento ' +
    'de venta, documentoTipo="compra_venta". Toma los datos del TEXTO DE LA VENTA (no de la planilla ni del certificado). ' +
    'En la frase "doy en venta pura y simple, perfecta e irrevocable a ..." (o "vendo a ..."), la persona que recibe ' +
    'el vehiculo es el COMPRADOR y la que declara que vende es el propietario anterior. NUNCA los inviertas. ' +
    'identificacionComprador y identificacionPropietarioAnterior: persona natural = numero de CEDULA (no el RIF), empresa = RIF; ' +
    'solo digitos (V-12.345.678 -> 12345678) y la letra va en tipoDoc. ' +
    'Si el comprador tiene varios nombres y apellidos, nombreComprador = nombres y apellidoComprador = apellidos. ' +
    'Vehiculo: placa sin espacios ni guiones; serial = serial de carroceria / NIV / VIN; serialMotor = serial del motor; ' +
    'marca, modelo, anio (4 digitos) y color tal como los describe la venta. Si un dato no aparece en la venta pero si ' +
    'en el certificado del mismo archivo, puedes tomarlo de alli.',
};

const SYSTEM_INSTRUCTION =
  'Eres un extractor OCR estricto de documentos oficiales de vehiculos, identidad, ' +
  'documentos de compra-venta de vehiculos y facturas fiscales venezolanas (tickets de farmacia). ' +
  'SIEMPRE empiezas verificando el header del documento (titulo y emisor) ' +
  'para determinar `documentoTipo`. Devuelve EXCLUSIVAMENTE un JSON con ' +
  'los campos pedidos. Si un campo no es legible o no aparece, usa null. ' +
  'NUNCA inventes datos. NUNCA fuerces datos cuando el documento no coincide ' +
  'con el tipo solicitado. Devuelve fechas en formato YYYY-MM-DD. Responde en espanol.';

/**
 * Llama a Gemini con un modelo específico y reintentos automáticos para errores
 * transitorios (5xx, rate-limit, timeout). Devuelve el JSON parseado o lanza.
 */
async function callGeminiWithRetry(model, docType, base64, mimetype, schemaKey = docType) {
  const ai = getClient();
  const maxRetries = parseInt(process.env.GEMINI_MAX_RETRIES, 10) || 2;
  let lastErr;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const startedAt = Date.now();
      const response = await ai.models.generateContent({
        model,
        contents: [
          {
            role: 'user',
            parts: [
              { text: PROMPTS[schemaKey] },
              { inlineData: { mimeType: mimetype, data: base64 } },
            ],
          },
        ],
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: SCHEMAS[schemaKey],
          temperature: 0.1,
        },
      });

      const elapsedMs = Date.now() - startedAt;
      const rawText = (response && response.text) ? response.text : '';

      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch (parseErr) {
        // JSON inválido también es transitorio — lo reintentamos.
        throw new Error(
          `Gemini devolvio JSON invalido: ${parseErr.message}. Texto: ${rawText.slice(0, 200)}`
        );
      }

      if (docType === 'certificado' && parsed) {
        normalizeCertificadoFields(parsed);
      }
      if ((docType === 'cedula' || docType === 'rif') && parsed) {
        normalizeCedulaFields(parsed);
      }
      if (docType === 'licencia' && parsed) {
        normalizeLicenciaFields(parsed);
      }
      if (docType === 'certificado_medico' && parsed) {
        normalizeCertificadoMedicoFields(parsed);
      }
      if (docType === 'compra_venta' && parsed) {
        normalizeCompraVentaFields(parsed);
      }

      return { fields: parsed, elapsedMs, attempt: attempt + 1 };
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries && isTransientError(err)) {
        const backoffMs = 600 * Math.pow(2, attempt) + Math.floor(Math.random() * 300);
        console.warn(
          `[OCR] modelo=${model} intento=${attempt + 1}/${maxRetries + 1} fallo transitorio, ` +
          `reintentando en ${backoffMs}ms — ${err.message}`
        );
        await sleep(backoffMs);
        continue;
      }
      // Error permanente o ya agotamos reintentos.
      throw err;
    }
  }
  throw lastErr;
}

/**
 * Ejecuta el OCR sobre un archivo guardado por multer.
 *
 * Estrategia: itera la cadena de modelos. Para cada modelo intenta hasta
 * GEMINI_MAX_RETRIES veces si hay errores transitorios. Si el resultado
 * carece de campos críticos, baja al siguiente modelo de la cadena.
 *
 * @param {string} filePath  Ruta absoluta al archivo subido.
 * @param {string} mimetype  MIME del archivo.
 * @param {string} docType   cedula | licencia | certificado | rif.
 * @returns {Promise<{fields:object, meta:object}>}
 */
async function extract(filePath, mimetype, docType, opts = {}) {
  // Cédula o RIF en el mismo slot solo si el producto lo pide (patrimoniales). RCV/funerario: prompt original.
  const schemaKey = docType === 'cedula' && opts.aceptaRif ? 'cedula_rif' : docType;
  if (!SCHEMAS[docType]) {
    throw new Error(`Tipo de documento no soportado por Gemini: ${docType}`);
  }
  if (!SUPPORTED_MIME.has(mimetype)) {
    throw new Error(
      `Formato ${mimetype} no soportado por Gemini OCR. Usa JPG, PNG, WebP o PDF.`
    );
  }

  const buffer = await fs.readFile(filePath);
  const base64 = buffer.toString('base64');
  // Copia recortada (documentCrop): solo para el primer modelo. Si no basta, los siguientes
  // leen la foto completa, por si el recorte dejó fuera un dato.
  const recorte = opts.lecturaPath
    ? { base64: (await fs.readFile(opts.lecturaPath)).toString('base64'), mimetype: 'image/webp' }
    : null;

  // opts.modelChain: cadena propia del llamador (monitor de expedientes); si no, la de emisión.
  const chain = Array.isArray(opts.modelChain) && opts.modelChain.length
    ? opts.modelChain
    : getModelChain();
  const overallStart = Date.now();
  const attemptsLog = [];
  let lastErr;
  // Carnet con placa pero sin marca/modelo: se guarda la lectura más completa por si
  // ningún modelo de la cadena la mejora (mejor precargar algo que bloquear al cliente).
  let bestPartial = null;
  /** RIF leído completo salvo la dirección: se devuelve si ningún modelo la trae. */
  let sinDireccion = null;

  for (const [indice, model] of chain.entries()) {
    const imagen = indice === 0 && recorte ? recorte : { base64, mimetype };
    try {
      const r = await callGeminiWithRetry(model, docType, imagen.base64, imagen.mimetype, schemaKey);
      const validation = validateCriticalFields(schemaKey, r.fields);
      // Carnet con campos corridos (serial = propietario, placa = modelo…): lo descartado cuenta
      // como faltante para que lo intente el siguiente modelo de la cadena.
      // El serial de motor es opcional: descartarlo no obliga a releer con otro modelo.
      const descartados = ((docType === 'certificado' && r.fields && r.fields._camposDescartados) || [])
        .filter((campo) => campo !== 'serialMotor');
      for (const campo of descartados) {
        if (!validation.missing.includes(campo)) validation.missing.push(campo);
      }
      if (descartados.length) validation.ok = false;

      attemptsLog.push({
        model,
        attempts: r.attempt,
        elapsedMs: r.elapsedMs,
        criticalOk: validation.ok,
        missing: validation.missing,
        ...(descartados.length ? { descartados } : {}),
      });

      // Si el documento no coincide con el slot, devolvemos inmediatamente:
      // los campos críticos no aplican porque legítimamente no es ese doc.
      const detectedDocType = r.fields && r.fields.documentoTipo;
      // Cédula o RIF (aceptaRif): un RIF detectado en el slot de cédula NO es mismatch;
      // se validan sus campos críticos (RIF + razón social) para que el siguiente modelo
      // reintente si vinieron vacíos, en vez de devolver una lectura nula al front.
      const rifEnSlotCedula = schemaKey === 'cedula_rif' && detectedDocType === 'rif';
      // Pasaporte en el slot de cédula (personas y RCV): válido, no es mismatch.
      const pasaporteEnSlotCedula = docType === 'cedula' && detectedDocType === 'pasaporte';
      const isMismatch =
        detectedDocType && detectedDocType !== docType && !rifEnSlotCedula && !pasaporteEnSlotCedula;

      // Si los campos críticos están bien (o el doc no coincide), devolvemos.
      if (validation.ok || isMismatch) {
        return {
          fields: r.fields,
          meta: {
            provider: 'gemini',
            model,
            elapsedMs: Date.now() - overallStart,
            singleCallMs: r.elapsedMs,
            chainAttempts: attemptsLog,
          },
        };
      }

      // Faltan campos críticos pero la llamada terminó OK. Probamos siguiente
      // modelo con la esperanza de que sea más preciso. Si era el último,
      // devolvemos lo que tenemos para no perder la lectura parcial.
      console.warn(
        `[OCR] modelo=${model} resultado incompleto (faltan: ${validation.missing.join(', ')}), ` +
        `intentando siguiente modelo si hay`
      );
      if (!sinDireccion && validation.missing.every((m) => m === 'direccionFiscal')) {
        sinDireccion = { fields: r.fields, model, singleCallMs: r.elapsedMs };
      }
      lastErr = new Error(`Campos críticos vacíos: ${validation.missing.join(', ')}`);
      // También sin placa si fue descartada por corrida: se devuelve en null para escribirla a mano.
      // En certificado_medico, si leyó identificación pero no el vencimiento, se prueba el siguiente modelo y se guarda parcial.
      // Compra-venta con el comprador leído pero sin placa/serial: sirve igual (el vehículo sale del certificado).
      const parcialAceptable =
        (docType === 'certificado' && (!validation.missing.includes('placa') || descartados.includes('placa'))) ||
        (docType === 'certificado_medico' && !validation.missing.includes('identificacion')) ||
        (docType === 'compra_venta' && !validation.missing.includes('identificacionComprador'));
      if (parcialAceptable && (!bestPartial || validation.missing.length < bestPartial.missing)) {
        bestPartial = { fields: r.fields, model, singleCallMs: r.elapsedMs, missing: validation.missing.length };
      }
    } catch (err) {
      attemptsLog.push({
        model,
        error: err.message,
        transient: isTransientError(err),
      });
      console.error(`[OCR] modelo=${model} fallo: ${err.message}`);
      lastErr = err;
      // Probamos siguiente modelo
    }
  }

  if (sinDireccion) {
    return {
      fields: sinDireccion.fields,
      meta: {
        provider: 'gemini',
        model: sinDireccion.model,
        elapsedMs: Date.now() - overallStart,
        singleCallMs: sinDireccion.singleCallMs,
        chainAttempts: attemptsLog,
      },
    };
  }

  // Si llegamos acá, ningún modelo dio campos críticos completos. Devolvemos
  // el último intento parseable o lanzamos el último error.
  // Buscamos el último intento con fields parseados aunque falten críticos:
  // re-llamamos al primer modelo y devolvemos lo que sea.
  // Para no encarecer, simplemente lanzamos el último error con el log.
  if (bestPartial) {
    return {
      fields: bestPartial.fields,
      meta: {
        provider: 'gemini',
        model: bestPartial.model,
        elapsedMs: Date.now() - overallStart,
        singleCallMs: bestPartial.singleCallMs,
        chainAttempts: attemptsLog,
        partial: true,
      },
    };
  }
  const errorMsg =
    lastErr ? lastErr.message : 'Todos los modelos Gemini fallaron sin error específico';
  const enhancedErr = new Error(
    `OCR fallo en toda la cadena de modelos [${chain.join(' → ')}]: ${errorMsg}`
  );
  enhancedErr.chainAttempts = attemptsLog;
  enhancedErr.totalElapsedMs = Date.now() - overallStart;
  throw enhancedErr;
}

module.exports = {
  extract,
  SUPPORTED_MIME,
  getModelChain,
  getExpedientesModelChain,
  DEFAULT_EXPEDIENTES_CHAIN,
  /** Solo para tests. */
  _internal: {
    normalizeCedulaFields,
    normalizeCertificadoMedicoFields,
    normalizeFechaVencimientoOcr,
    validateCriticalFields,
    normalizeCertificadoFields,
    motivoCampoCorrido,
  },
};

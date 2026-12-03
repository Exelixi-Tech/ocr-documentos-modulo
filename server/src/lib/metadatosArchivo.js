/**
 * Metadatos del archivo para el monitor de expedientes (señales de alteración).
 * Lectura simple de bytes, sin IA ni dependencias: EXIF (Software / ImageDescription),
 * texto PNG (Software), XMP (CreatorTool) y presencia de manifiesto C2PA/JUMBF.
 * Nunca lanza: si no se puede leer devuelve null.
 */
const fs = require('fs');

const MAX_BYTES = 12 * 1024 * 1024;
const GENERADORES_IA =
  /(midjourney|dall[\s-]?e|stable\s*diffusion|firefly|imagen|gemini|openai|chatgpt|nano\s*banana|leonardo|ideogram|flux|trainedAlgorithmicMedia)/i;

function limpiar(v) {
  const s = String(v || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 80);
  return s || null;
}

/** Lee cadenas ASCII de IFD0 del bloque TIFF (tags 0x0131 Software y 0x010E ImageDescription). */
function exifTexto(tiff) {
  if (tiff.length < 8) return {};
  const le = tiff.toString('latin1', 0, 2) === 'II';
  const u16 = (o) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const u32 = (o) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  const out = {};
  try {
    const ifd = u32(4);
    const n = u16(ifd);
    for (let i = 0; i < Math.min(n, 64); i++) {
      const e = ifd + 2 + i * 12;
      if (e + 12 > tiff.length) break;
      const tag = u16(e);
      if (tag !== 0x0131 && tag !== 0x010e) continue;
      const count = u32(e + 4);
      const off = count <= 4 ? e + 8 : u32(e + 8);
      if (off + count > tiff.length || count > 512) continue;
      const txt = tiff.toString('latin1', off, off + count);
      out[tag === 0x0131 ? 'software' : 'descripcion'] = txt;
    }
  } catch {
    /* EXIF dañado: se ignora */
  }
  return out;
}

function exifJpeg(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return {};
  let p = 2;
  while (p + 4 < buf.length && buf[p] === 0xff) {
    const marker = buf[p + 1];
    if (marker === 0xda) break;
    const len = buf.readUInt16BE(p + 2);
    if (marker === 0xe1 && buf.toString('latin1', p + 4, p + 10) === 'Exif\0\0') {
      return exifTexto(buf.subarray(p + 10, p + 2 + len));
    }
    p += 2 + len;
  }
  return {};
}

function leerMetadatosBuffer(buf) {
  if (!buf || buf.length < 12) return null;
  const txt = buf.toString('latin1');
  let exif = {};
  if (buf[0] === 0xff && buf[1] === 0xd8) exif = exifJpeg(buf);

  let software = limpiar(exif.software);
  if (!software) {
    const png = /Software\0([\x20-\x7e]{2,80})/.exec(txt);
    if (png) software = limpiar(png[1]);
  }
  if (!software) {
    const xmp = /xmp:CreatorTool(?:="|>)([^"<]{2,80})/.exec(txt);
    if (xmp) software = limpiar(xmp[1]);
  }
  // Descripción con marca de generador (p. ej. «Created with Midjourney»): se usa si no hay Software.
  if (!software && exif.descripcion && GENERADORES_IA.test(exif.descripcion)) {
    software = limpiar(exif.descripcion);
  }
  // Fuente digital declarada como IA en XMP/IPTC.
  if (!software && /DigitalSourceType[^<]{0,120}trainedAlgorithmicMedia/i.test(txt)) {
    software = 'trainedAlgorithmicMedia';
  }

  const hayC2pa = /c2pa|jumb/.test(txt) && /c2pa/i.test(txt);
  let c2pa = hayC2pa;
  if (hayC2pa) {
    const m = GENERADORES_IA.exec(txt);
    if (m) c2pa = `c2pa:${m[1].toLowerCase()}`;
  }
  return { software, c2pa };
}

/** Lee el archivo (tope 12 MB) y devuelve { software, c2pa } o null si no se puede. */
function leerMetadatosArchivo(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    return leerMetadatosBuffer(fs.readFileSync(filePath));
  } catch {
    return null;
  }
}

module.exports = { leerMetadatosArchivo, leerMetadatosBuffer };

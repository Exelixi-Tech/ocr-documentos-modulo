/**
 * Firma de URLs de /files (HMAC-SHA256). Solo el OCR conoce FILES_SIGNING_KEY.
 * Mensaje firmado: `${rutaRelativaDecodificada}|${exp}` (exp = epoch en segundos, ruta con "/").
 * Query: ?exp=<epoch s>&sig=<hex>. La URL canonica sin firma (file.url / ref) no cambia.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const expedienteFs = require('./expedienteFs');

const flag = (name, def) => {
  const v = String(process.env[name] ?? '').trim().toLowerCase();
  if (!v) return def;
  return v === 'true' || v === '1';
};

const signingKey = () => String(process.env.FILES_SIGNING_KEY || '');
const requireSignature = () => flag('FILES_REQUIRE_SIGNATURE', false);
const publicPrefix = () => String(process.env.FILES_PUBLIC_PREFIX ?? '/ocr').replace(/\/+$/, '');

function ttlPorDefectoMin() {
  const n = parseInt(process.env.FILES_FIRMA_TTL_MIN, 10);
  return Number.isFinite(n) && n > 0 ? n : 30;
}
function ttlMaxMin() {
  const n = parseInt(process.env.FILES_FIRMA_TTL_MAX_MIN, 10);
  return Number.isFinite(n) && n > 0 ? n : 240;
}

/** Normaliza una ruta relativa decodificada; null si es invalida (traversal, NUL, absoluta). */
function normalizarRel(raw) {
  if (typeof raw !== 'string' || !raw || raw.includes('\0')) return null;
  const partes = raw.split(path.win32.sep).join('/').split('/').filter((p) => p !== '' && p !== '.');
  if (!partes.length || partes.some((p) => p === '..')) return null;
  if (/^[a-zA-Z]:$/.test(partes[0])) return null;
  return partes.join('/');
}

/** Rutas que nunca se sirven por /files (con o sin firma). */
function esRutaProhibida(rel) {
  const partes = rel.split('/');
  if (partes.some((p) => p.startsWith('.'))) return true;
  if (partes.includes('_tmp')) return true;
  if (partes[partes.length - 1].toLowerCase() === 'documentos.json') return true;
  return false;
}

const esInbox = (rel) => rel.split('/').includes('_inbox');

function hmac(rel, exp) {
  return crypto.createHmac('sha256', signingKey()).update(`${rel}|${exp}`).digest('hex');
}

function firmarRel(rel, ttlMin, ahora = Date.now()) {
  const exp = Math.floor(ahora / 1000) + Math.round(ttlMin * 60);
  return { exp, sig: hmac(rel, exp) };
}

function verificarFirma(rel, exp, sig, ahora = Date.now()) {
  if (!signingKey()) return false;
  const e = Number(exp);
  if (!Number.isInteger(e) || e * 1000 < ahora) return false;
  if (typeof sig !== 'string' || !/^[0-9a-f]{64}$/i.test(sig)) return false;
  const esperado = Buffer.from(hmac(rel, e), 'hex');
  const recibido = Buffer.from(sig, 'hex');
  return esperado.length === recibido.length && crypto.timingSafeEqual(esperado, recibido);
}

/** URL firmada para una ruta relativa a UPLOAD_ROOT. */
function urlFirmadaDeRel(rel, ttlMin = ttlPorDefectoMin()) {
  const { exp, sig } = firmarRel(rel, ttlMin);
  const ruta = rel.split('/').map(encodeURIComponent).join('/');
  return { url: `${publicPrefix()}/files/${ruta}?exp=${exp}&sig=${sig}`, exp };
}

/** URL firmada desde una ruta absoluta bajo UPLOAD_ROOT; null si no aplica. */
function urlFirmadaDeAbs(absPath, ttlMin) {
  if (!signingKey()) return null;
  const root = expedienteFs.uploadRoot();
  const rel = normalizarRel(path.relative(root, absPath));
  if (!rel || esRutaProhibida(rel)) return null;
  return urlFirmadaDeRel(rel, ttlMin);
}

/** Middleware delante de express.static('/files'). */
function middlewareFiles(req, res, next) {
  res.set('Cache-Control', 'private, no-store');
  res.set('Referrer-Policy', 'no-referrer');
  let rel;
  try {
    rel = normalizarRel(decodeURIComponent(req.path));
  } catch {
    return res.status(400).json({ success: false, code: 'FILES_RUTA_INVALIDA' });
  }
  if (!rel) return res.status(404).end();
  if (esRutaProhibida(rel)) return res.status(404).end();
  const firmaOk = verificarFirma(rel, req.query.exp, req.query.sig);
  if (esInbox(rel) && !firmaOk) return res.status(404).end();
  if (requireSignature() && !firmaOk) {
    return res.status(403).json({ success: false, code: 'FILES_FIRMA_INVALIDA', message: 'Enlace no firmado o vencido.' });
  }
  return next();
}

/** Resuelve refs a URLs firmadas (solo archivos existentes). */
function firmarRefs(refs, ttlMin) {
  return refs.map((ref) => {
    if (!signingKey()) return { ref, url: null, error: 'FIRMA_NO_CONFIGURADA' };
    const abs = expedienteFs.resolveExpedienteRef(ref);
    if (!abs) return { ref, url: null, error: 'REF_INVALIDO' };
    let ok = false;
    try { ok = fs.statSync(abs).isFile(); } catch { ok = false; }
    if (!ok) return { ref, url: null, error: 'NO_ENCONTRADO' };
    let root = expedienteFs.uploadRoot();
    try { root = fs.realpathSync(root); } catch { /* raiz sin crear */ }
    const rel = normalizarRel(path.relative(root, abs));
    if (!rel || esRutaProhibida(rel)) return { ref, url: null, error: 'REF_INVALIDO' };
    const f = urlFirmadaDeRel(rel, ttlMin);
    return { ref, url: f.url, expira: f.exp };
  });
}

module.exports = {
  flag, signingKey, requireSignature, ttlPorDefectoMin, ttlMaxMin, normalizarRel, esRutaProhibida,
  verificarFirma, urlFirmadaDeRel, urlFirmadaDeAbs, middlewareFiles, firmarRefs,
};

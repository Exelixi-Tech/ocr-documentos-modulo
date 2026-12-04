/**
 * Acceso autenticado a /files (documentos de identidad, certificados, RIF…). Antes era express.static público.
 *
 * Se acepta cualquiera de:
 *   1. Servidor a servidor: cabecera `x-expediente-key` = EXPEDIENTE_INTERNAL_KEY.
 *   2. Token firmado por Nexus: `Authorization: Bearer`, `x-nexus-token` o `?nexus_token=` (un <img>/<iframe>
 *      no manda cabeceras). Vale un tenant_access de cualquier módulo del flujo o un token de mesa
 *      (config-panel / revision-panel). Secretos: TENANT_TOKEN_SECRET, NEXUS_JWT_SECRET, JWT_SECRET.
 *   3. URL firmada de corta vida `?exp=&sig=` (signFileUrl): la entrega este backend al subir el documento
 *      (`file.previewUrl`) para los flujos sin token (activación de tarjeta).
 *
 * FILES_AUTH_ENABLED=false lo apaga (solo desarrollo local). Por defecto está activo y, si no hay ningún
 * secreto ni clave configurada, responde 503 en vez de servir archivos.
 */
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

const PANEL_SCOPES = new Set(['config-panel', 'revision-panel']);

const clean = (s) => (typeof s === 'string' ? s.trim() : '');
const tokenSecrets = () => [
  ...new Set(
    [process.env.TENANT_TOKEN_SECRET, process.env.NEXUS_JWT_SECRET, process.env.JWT_SECRET]
      .map(clean)
      .filter(Boolean),
  ),
];
const signingSecret = () => clean(process.env.FILES_URL_SECRET) || clean(process.env.TENANT_TOKEN_SECRET);
const ttlSeconds = () => {
  const n = parseInt(process.env.FILES_URL_TTL_SECONDS, 10);
  return Number.isInteger(n) && n > 0 ? n : 2 * 60 * 60;
};

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Ruta relativa a uploads, decodificada, a partir de `/files/...` (con o sin prefijo /ocr o host). */
function relOf(fileUrl) {
  let p = String(fileUrl || '').split('?')[0].split('#')[0];
  const i = p.indexOf('/files/');
  if (i >= 0) p = p.slice(i + '/files'.length);
  try { return decodeURIComponent(p); } catch { return null; }
}

function signature(secret, rel, exp) {
  return crypto.createHmac('sha256', secret).update(`files:${rel}:${exp}`).digest('base64url');
}

/**
 * URL firmada de corta vida para un `/files/...` público. Devuelve null si no hay secreto para firmar.
 * @param {string} fileUrl
 * @param {number} [nowMs]
 */
function signFileUrl(fileUrl, nowMs = Date.now()) {
  const secret = signingSecret();
  const rel = relOf(fileUrl);
  if (!secret || !rel || !fileUrl) return null;
  const exp = Math.floor(nowMs / 1000) + ttlSeconds();
  const base = String(fileUrl).split('?')[0];
  return `${base}?exp=${exp}&sig=${signature(secret, rel, exp)}`;
}

function validSignedUrl(req) {
  const secret = signingSecret();
  const exp = Number(req.query.exp);
  const sig = req.query.sig;
  if (!secret || typeof sig !== 'string' || !Number.isInteger(exp)) return false;
  const now = Math.floor(Date.now() / 1000);
  if (exp < now || exp > now + ttlSeconds() + 60) return false;
  let rel;
  try { rel = decodeURIComponent(req.path); } catch { return false; }
  return safeEqual(sig, signature(secret, rel, exp));
}

function validToken(req) {
  const raw = req.headers.authorization || req.headers['x-nexus-token'] || req.query.nexus_token;
  const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '').trim() : '';
  if (!token) return false;
  for (const secret of tokenSecrets()) {
    try {
      // Misma política que nexusAuth: el heartbeat renueva el token; aquí basta la firma.
      const p = jwt.verify(token, secret, { algorithms: ['HS256'], ignoreExpiration: true });
      if (p && typeof p === 'object' && ((p.type === 'tenant_access' && p.empresaId) || PANEL_SCOPES.has(p.scope))) return true;
    } catch { /* siguiente secreto */ }
  }
  return false;
}

function filesAuth(req, res, next) {
  if (process.env.FILES_AUTH_ENABLED === 'false') return next();
  const internalKey = clean(process.env.EXPEDIENTE_INTERNAL_KEY);
  if (!internalKey && tokenSecrets().length === 0 && !signingSecret()) {
    return res.status(503).json({ success: false, code: 'FILES_AUTH_MISCONFIGURED', message: 'Acceso a documentos sin configurar.' });
  }
  const sent = req.headers['x-expediente-key'];
  if (internalKey && typeof sent === 'string' && safeEqual(sent, internalKey)) return next();
  if (validToken(req) || validSignedUrl(req)) return next();
  return res.status(401).json({ success: false, code: 'FILES_AUTH_REQUIRED', message: 'Acceso al documento no autorizado.' });
}

/** Router de /files: guard + estático (sin caché compartida: son documentos personales). */
function filesRouter(uploadDir) {
  const router = express.Router();
  router.use(filesAuth);
  router.use(express.static(uploadDir, { setHeaders: (res) => res.setHeader('Cache-Control', 'private, no-store') }));
  return router;
}

module.exports = { filesAuth, filesRouter, signFileUrl };

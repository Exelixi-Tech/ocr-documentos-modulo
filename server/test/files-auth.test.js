/**
 * H7: /files servía los documentos subidos (cédulas, RIF, certificados) sin autenticación.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('node:http');
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-files-auth-'));
fs.mkdirSync(path.join(DIR, 'La Mundial', '12345678', 'pendiente'), { recursive: true });
fs.writeFileSync(path.join(DIR, 'La Mundial', '12345678', 'pendiente', 'cedula.jpg'), 'CEDULA');
const RUTA = '/files/La%20Mundial/12345678/pendiente/cedula.jpg';

const TENANT = 'tenant-secret-de-prueba-con-32-caracteres!!';
const JWT = 'jwt-secret-de-prueba-para-el-panel-0123456789';
process.env.TENANT_TOKEN_SECRET = TENANT;
process.env.JWT_SECRET = JWT;
process.env.EXPEDIENTE_INTERNAL_KEY = 'clave-interna-de-prueba';
delete process.env.FILES_AUTH_ENABLED;
delete process.env.FILES_URL_SECRET;

const { filesRouter, signFileUrl } = require('../src/middleware/filesAuth');
const app = express();
app.use('/files', filesRouter(DIR));
let server;
let base;
test.before(async () => {
  server = http.createServer(app);
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); fs.rmSync(DIR, { recursive: true, force: true }); });

const pedir = (ruta, headers = {}) => fetch(`${base}${ruta}`, { headers });

test('sin credenciales no se sirve el documento (ni con token mal firmado o de tipo desconocido)', async () => {
  const r = await pedir(RUTA);
  assert.equal(r.status, 401);
  assert.doesNotMatch(await r.text(), /CEDULA/);
  const ajeno = jwt.sign({ type: 'tenant_access', empresaId: 1, submoduloId: 16 }, 'otro-secreto-0123456789-0123456789-abc');
  assert.equal((await pedir(`${RUTA}?nexus_token=${ajeno}`)).status, 401);
  const otroTipo = jwt.sign({ type: 'otro', empresaId: 1 }, TENANT);
  assert.equal((await pedir(RUTA, { authorization: `Bearer ${otroTipo}` })).status, 401);
  assert.equal((await pedir(RUTA, { 'x-expediente-key': 'clave-incorrecta' })).status, 401);
});

test('front OCR y módulos: nexus_token por cabecera o por query (img / iframe)', async () => {
  const token = jwt.sign({ type: 'tenant_access', empresaId: 1, submoduloId: 16 }, TENANT);
  const porQuery = await pedir(`${RUTA}?nexus_token=${token}`);
  assert.equal(porQuery.status, 200);
  assert.equal(await porQuery.text(), 'CEDULA');
  assert.match(porQuery.headers.get('cache-control'), /private/);
  assert.equal((await pedir(RUTA, { authorization: `Bearer ${token}` })).status, 200);
});

test('mesa técnica (token de panel) y servidor a servidor (x-expediente-key)', async () => {
  const mesa = jwt.sign({ scope: 'revision-panel', empresaId: 1 }, JWT);
  assert.equal((await pedir(`${RUTA}?nexus_token=${mesa}`)).status, 200);
  assert.equal((await pedir(RUTA, { 'x-expediente-key': 'clave-interna-de-prueba' })).status, 200);
});

test('URL firmada de corta vida: vale para ese archivo y hasta que vence', async () => {
  const firmada = signFileUrl(RUTA);
  assert.equal((await pedir(firmada)).status, 200);
  // La firma de un archivo no abre otro.
  const [, qs] = firmada.split('?');
  assert.equal((await pedir(`/files/La%20Mundial/12345678/pendiente/otro.jpg?${qs}`)).status, 401);
  // Vencida.
  const vieja = signFileUrl(RUTA, Date.now() - 3 * 60 * 60 * 1000);
  assert.equal((await pedir(vieja)).status, 401);
  // Con prefijo /ocr (Apache) se firma la misma ruta relativa.
  assert.equal(signFileUrl(`/ocr${RUTA}`, 0).split('sig=')[1], signFileUrl(RUTA, 0).split('sig=')[1]);
});

test('sin ningún secreto configurado falla cerrado (503), no abierto', async () => {
  const saved = { t: process.env.TENANT_TOKEN_SECRET, j: process.env.JWT_SECRET, k: process.env.EXPEDIENTE_INTERNAL_KEY };
  delete process.env.TENANT_TOKEN_SECRET; delete process.env.JWT_SECRET; delete process.env.EXPEDIENTE_INTERNAL_KEY;
  try {
    assert.equal((await pedir(RUTA)).status, 503);
  } finally {
    process.env.TENANT_TOKEN_SECRET = saved.t; process.env.JWT_SECRET = saved.j; process.env.EXPEDIENTE_INTERNAL_KEY = saved.k;
  }
});

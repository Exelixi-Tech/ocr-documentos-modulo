/**
 * /files firmado: middleware de firma HMAC, rutas prohibidas y POST /api/internal/expedientes/firmar.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'files-firmados-'));
const ROOT = path.join(BASE_DIR, 'root');
const REL = 'Empresa/12345678/pendiente/cedula.pdf';
fs.mkdirSync(path.join(ROOT, 'Empresa/12345678/pendiente'), { recursive: true });
fs.mkdirSync(path.join(ROOT, '_tmp'), { recursive: true });
fs.mkdirSync(path.join(ROOT, '_inbox'), { recursive: true });
fs.writeFileSync(path.join(ROOT, ...REL.split('/')), 'contenido-pdf');
fs.writeFileSync(path.join(ROOT, '_tmp', 'a.pdf'), 'tmp');
fs.writeFileSync(path.join(ROOT, '_inbox', 'b.pdf'), 'inbox');
fs.writeFileSync(path.join(ROOT, 'Empresa', 'documentos.json'), '{}');
process.env.EXPEDIENTES_ROOT = ROOT;
process.env.OCR_PROVIDER = 'mock';
process.env.EXPEDIENTE_INTERNAL_KEY = 'clave-interna';
process.env.FILES_SIGNING_KEY = 'clave-firma-de-prueba';
delete process.env.FILES_REQUIRE_SIGNATURE;

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const filesFirma = require('../src/lib/filesFirma');
const { uploadRoot } = require('../src/lib/expedienteFs');
const router = require('../src/routes/expedienteDocumento');

const app = express();
app.use('/files', filesFirma.middlewareFiles, express.static(uploadRoot(), { index: false, dotfiles: 'deny' }));
app.use('/api/internal/expedientes', router);

let server; let base;
test.before(async () => {
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); fs.rmSync(BASE_DIR, { recursive: true, force: true }); });

const firmar = (body, key = 'clave-interna') => fetch(`${base}/api/internal/expedientes/firmar`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(key ? { 'x-expediente-key': key } : {}) },
  body: JSON.stringify(body),
});
const aLocal = (url) => base + url.replace(/^\/ocr/, '');

test('bandera apagada: sin firma sirve igual que antes', async () => {
  const r = await fetch(`${base}/files/${REL.split('/').map(encodeURIComponent).join('/')}`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'private, no-store');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
});

test('firmar: exige clave', async () => {
  assert.equal((await firmar({ refs: [REL] }, null)).status, 401);
  assert.equal((await firmar({ refs: [REL] }, 'mala')).status, 401);
});

test('firmar: valida cuerpo', async () => {
  assert.equal((await firmar({})).status, 400);
  assert.equal((await firmar({ refs: [] })).status, 400);
  assert.equal((await firmar({ refs: [1] })).status, 400);
});

test('firmar: URL firmada funciona; ref inválido o inexistente da error por item', async () => {
  const r = await firmar({ refs: [REL, '../../etc/passwd', 'Empresa/no-existe.pdf', 'Empresa/documentos.json'], ttlMin: 5 });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.ok, true);
  assert.equal(j.ttlMin, 5);
  assert.match(j.items[0].url, /^\/ocr\/files\/Empresa\/12345678\/pendiente\/cedula\.pdf\?exp=\d+&sig=[0-9a-f]{64}$/);
  assert.equal(j.items[1].error, 'REF_INVALIDO');
  assert.equal(j.items[2].error, 'NO_ENCONTRADO');
  assert.equal(j.items[3].error, 'REF_INVALIDO');
  assert.equal(j.items[0].ref, REL);
  const ok = await fetch(aLocal(j.items[0].url));
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), 'contenido-pdf');
});

test('ttl pedido se limita al máximo', async () => {
  const j = await (await firmar({ refs: [REL], ttlMin: 99999 })).json();
  assert.equal(j.ttlMin, 240);
});

test('FILES_REQUIRE_SIGNATURE=true: exige firma válida y vigente', async () => {
  process.env.FILES_REQUIRE_SIGNATURE = 'true';
  try {
    const j = await (await firmar({ refs: [REL] })).json();
    const url = aLocal(j.items[0].url);
    assert.equal((await fetch(url)).status, 200);
    assert.equal((await fetch(`${base}/files/${REL}`)).status, 403);
    assert.equal((await fetch(url.replace(/sig=./, 'sig=0'))).status, 403);
    // firma de otro archivo
    const otro = url.replace('cedula.pdf', 'otra.pdf');
    assert.equal((await fetch(otro)).status, 403);
    // vencida
    const exp = Math.floor(Date.now() / 1000) - 10;
    const { createHmac } = require('crypto');
    const sig = createHmac('sha256', process.env.FILES_SIGNING_KEY).update(`${REL}|${exp}`).digest('hex');
    assert.equal((await fetch(`${base}/files/${REL}?exp=${exp}&sig=${sig}`)).status, 403);
  } finally { delete process.env.FILES_REQUIRE_SIGNATURE; }
});

test('rutas prohibidas: _tmp, _inbox sin firma, documentos.json, dotfiles, traversal', async () => {
  assert.equal((await fetch(`${base}/files/_tmp/a.pdf`)).status, 404);
  assert.equal((await fetch(`${base}/files/_inbox/b.pdf`)).status, 404);
  assert.equal((await fetch(`${base}/files/Empresa/documentos.json`)).status, 404);
  assert.equal((await fetch(`${base}/files/Empresa/.env`)).status, 404);
  assert.equal((await fetch(`${base}/files/%2e%2e/secreto`)).status, 404);
  const { url } = filesFirma.urlFirmadaDeRel('_tmp/a.pdf');
  assert.equal((await fetch(aLocal(url))).status, 404);
  const ib = filesFirma.urlFirmadaDeRel('_inbox/b.pdf');
  assert.equal((await fetch(aLocal(ib.url))).status, 200);
});

test('sin FILES_SIGNING_KEY: firmar responde 503', async () => {
  const k = process.env.FILES_SIGNING_KEY; delete process.env.FILES_SIGNING_KEY;
  try { assert.equal((await firmar({ refs: [REL] })).status, 503); } finally { process.env.FILES_SIGNING_KEY = k; }
});

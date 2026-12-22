/**
 * EXE-149 (Reaseguro): soloLeer=1 devuelve lo leído y borra el archivo, sin tocar el expediente (pendiente/).
 * Sin soloLeer, la subida sigue guardando igual que siempre. Proveedor simulado; sin llamadas reales a Gemini.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-leer-'));
process.env.EXPEDIENTES_ROOT = ROOT;
delete process.env.EXPEDIENTE_EMPRESA_FALLBACK;
process.env.OCR_PROVIDER = 'mock';

const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const express = require('express');

async function foto(dir, nombre) {
  const ruta = path.join(dir, nombre);
  await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 200, g: 200, b: 200 } } }).jpeg().toFile(ruta);
  return ruta;
}

async function levantar(t) {
  const router = require('../src/routes/ocr');
  const app = express();
  app.use('/api', router);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/api/documents/upload`;
}

const archivosGuardados = () => {
  const out = [];
  const rec = (d) => { for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) { const p = path.join(d, e.name); if (e.isDirectory()) rec(p); else out.push(p); } };
  rec(ROOT);
  return out;
};

test('soloLeer=1: devuelve los campos, no guarda nada y no deja temporales', async (t) => {
  const url = await levantar(t);
  const dir = fs.mkdtempSync(path.join(ROOT, '..', 'sl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ruta = await foto(dir, 'rif.jpg');
  const enviar = async (extra) => {
    const fd = new FormData();
    fd.append('file', new Blob([fs.readFileSync(ruta)], { type: 'image/jpeg' }), 'rif.jpg');
    fd.append('docType', 'rif');
    for (const [k, v] of Object.entries(extra)) fd.append(k, v);
    const res = await fetch(url, { method: 'POST', body: fd });
    return { status: res.status, body: await res.json() };
  };

  const r = await enviar({ soloLeer: '1' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.success, true);
  assert.equal(r.body.soloLeer, true);
  assert.equal(r.body.docType, 'rif');
  assert.equal(r.body.ocr.rif, 'J-40123456-7');
  assert.equal(r.body.file, undefined, 'no devuelve un archivo guardado');
  assert.equal(r.body.viewUrl, undefined);
  assert.deepEqual(archivosGuardados(), [], 'no queda nada en el expediente ni en _tmp');

  // «true» también vale.
  const r2 = await enviar({ soloLeer: 'true', cedulaTitular: '500585039' });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.soloLeer, true);
  assert.deepEqual(archivosGuardados(), []);

  // Sin soloLeer todo sigue como antes: el archivo entra a pendiente/.
  const r3 = await enviar({ cedulaTitular: '500585039', empresaNombre: 'Empresa Prueba' });
  assert.equal(r3.status, 200, JSON.stringify(r3.body));
  assert.equal(r3.body.soloLeer, undefined);
  assert.ok(r3.body.file && r3.body.file.url, 'sin soloLeer devuelve el archivo guardado');
  assert.equal(archivosGuardados().filter((p) => p.includes('pendiente')).length, 1);

  // soloLeer=0 o vacío tampoco cambia el comportamiento.
  const r4 = await enviar({ soloLeer: '0', cedulaTitular: '500585039' });
  assert.equal(r4.status, 200);
  assert.equal(r4.body.soloLeer, undefined);
});

test('soloLeer=1 con un tipo inválido sigue rechazando con 400 y no deja archivos', async (t) => {
  const url = await levantar(t);
  const dir = fs.mkdtempSync(path.join(ROOT, '..', 'sl2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const antes = archivosGuardados().length;
  const fd = new FormData();
  fd.append('file', new Blob([fs.readFileSync(await foto(dir, 'x.jpg'))], { type: 'image/jpeg' }), 'x.jpg');
  fd.append('docType', 'no-existe');
  fd.append('soloLeer', '1');
  const res = await fetch(url, { method: 'POST', body: fd });
  assert.equal(res.status, 400);
  assert.equal(archivosGuardados().length, antes);
});

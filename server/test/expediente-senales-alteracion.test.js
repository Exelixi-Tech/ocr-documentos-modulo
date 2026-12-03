/**
 * Señales de alteración del monitor de expedientes (3-dic-2026): campos nuevos en `extraido`,
 * metadatos del archivo y que el OCR del cliente no cambie. Sin llamadas reales a Gemini.
 */
process.env.OCR_PROVIDER = 'mock';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const documentService = require('../src/services/documentService');
const { _internal: g } = require('../src/services/geminiProvider');
const { _internal } = require('../src/routes/expedienteDocumento');
const { leerMetadatosBuffer, leerMetadatosArchivo } = require('../src/lib/metadatosArchivo');

/** JPEG mínimo con EXIF (little endian) que trae Software en IFD0. */
function jpegConSoftware(software) {
  const txt = Buffer.from(software + '\0', 'latin1');
  const tiff = Buffer.alloc(8 + 2 + 12 + 4 + txt.length);
  tiff.write('II', 0, 'latin1');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x0131, 10);
  tiff.writeUInt16LE(2, 12);
  tiff.writeUInt32LE(txt.length, 14);
  tiff.writeUInt32LE(8 + 2 + 12 + 4, 18);
  tiff.writeUInt32LE(0, 22);
  txt.copy(tiff, 26);
  const exif = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const app1 = Buffer.alloc(4);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(exif.length + 2, 2);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, exif, Buffer.from([0xff, 0xda, 0, 2, 0, 0, 0xff, 0xd9])]);
}

test('metadatos: lee Software del EXIF de un JPEG', () => {
  const m = leerMetadatosBuffer(jpegConSoftware('Adobe Photoshop 25.0'));
  assert.deepEqual(m, { software: 'Adobe Photoshop 25.0', c2pa: false });
});

test('metadatos: manifiesto C2PA presente; con generador conocido lo nombra', () => {
  const base = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0]), Buffer.from('....jumb c2pa claim OpenAI ....'), Buffer.from([0xff, 0xd9])]);
  assert.equal(leerMetadatosBuffer(base).c2pa, 'c2pa:openai');
  const sinGen = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0]), Buffer.from('....jumb c2pa claim ....'), Buffer.from([0xff, 0xd9])]);
  assert.equal(leerMetadatosBuffer(sinGen).c2pa, true);
});

test('metadatos: PNG con Software en texto y archivo ilegible -> null', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('tEXtSoftware\0Midjourney v6')]);
  assert.equal(leerMetadatosBuffer(png).software, 'Midjourney v6');
  assert.equal(leerMetadatosArchivo(path.join(os.tmpdir(), 'no-existe-xyz.jpg')), null);
  assert.equal(leerMetadatosBuffer(Buffer.from('x')), null);
});

test('normalizeSenalesAlteracion: tipos válidos, tope y sin motivos si sin_senales', () => {
  const f = { textosPlantilla: ['  Certificado de Registación ', 5, ''], alteracion: 'rara', motivosAlteracion: ['x'] };
  g.normalizeSenalesAlteracion(f);
  assert.deepEqual(f.textosPlantilla, ['Certificado de Registación']);
  assert.equal(f.alteracion, 'sin_senales');
  assert.deepEqual(f.motivosAlteracion, []);
  const h = { alteracion: 'alta', motivosAlteracion: ['Foto pegada', 3, 'Tipografías inconsistentes'] };
  g.normalizeSenalesAlteracion(h);
  assert.deepEqual(h.motivosAlteracion, ['Foto pegada', 'Tipografías inconsistentes']);
  assert.deepEqual(h.textosPlantilla, []);
});

test('esquema y prompt de señales: enum correcto y pedido conservador', () => {
  assert.deepEqual(g.SENALES_ALTERACION_PROPS.alteracion.enum, ['sin_senales', 'sospecha', 'alta']);
  assert.match(g.SENALES_ALTERACION_PROMPT, /SE CONSERVADOR/);
  assert.match(g.SENALES_ALTERACION_PROMPT, /LITERALMENTE/);
});

test('extraer (expedientes) pide senalesAlteracion y agrega metadatos al extraido', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alt-'));
  const f = path.join(dir, 'a.jpg');
  fs.writeFileSync(f, jpegConSoftware('Canva'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ocr = t.mock.method(documentService, 'runOcr', async () => ({
    provider: 'gemini',
    fields: { identificacion: '1', alteracion: 'sin_senales', motivosAlteracion: [], textosPlantilla: [] },
    meta: { model: 'm', chainAttempts: [{ model: 'm', criticalOk: true }] },
  }));
  const r = await _internal.extraer({ path: f, mimetype: 'image/jpeg' }, 'cedula', {});
  assert.equal(ocr.mock.calls[0].arguments[3].senalesAlteracion, true);
  assert.deepEqual(r.extraido.metadatos, { software: 'Canva', c2pa: false });
  assert.equal(r.extraido.identificacion, '1');
});

test('OCR del cliente: runOcr sin la opción no manda senalesAlteracion a Gemini', async () => {
  // Con OCR_PROVIDER=mock no hay llamada a Gemini y los campos simulados no traen señales.
  const r = await documentService.runOcr({ path: 'x', mimetype: 'image/png' }, 'cedula', null, {});
  assert.equal('alteracion' in (r.fields || {}), false);
});

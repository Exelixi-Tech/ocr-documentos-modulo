const { test } = require('node:test');
const assert = require('node:assert/strict');
const { docTypeMatchesSlot, VALID_DOC_TYPES, runOcr } = require('../src/services/documentService');
const { normalizeNauticalFields } = require('../src/services/nauticalDocuments');

for (const slot of ['embarcacion', 'renave', 'navegabilidad']) {
  test(slot + ' distingue la clase real del documento', () => {
    assert.ok(VALID_DOC_TYPES.includes(slot));
    assert.ok(docTypeMatchesSlot(slot, slot, {}));
    assert.ok(docTypeMatchesSlot(slot, 'desconocido', { matricula: 'ARSK-CA-0145' }));
    assert.ok(docTypeMatchesSlot(slot, 'desconocido', { nombreEmbarcacion: 'ANGEL FALLS' }));
    assert.equal(docTypeMatchesSlot(slot, 'desconocido', { matricula: 'N/A' }), false);
    for (const other of VALID_DOC_TYPES.filter(type => type !== slot)) {
      assert.equal(docTypeMatchesSlot(slot, other, { matricula: 'ARSK-CA-0145' }), false);
    }
    assert.equal(docTypeMatchesSlot('cedula', slot, {}, true), false);
  });

  test(slot + ' devuelve OCR simulado sin red', async t => {
    const previous = process.env.OCR_PROVIDER;
    process.env.OCR_PROVIDER = 'mock';
    t.after(() => {
      if (previous === undefined) delete process.env.OCR_PROVIDER;
      else process.env.OCR_PROVIDER = previous;
    });
    const result = await runOcr({}, slot);
    assert.equal(result.provider, 'mock');
    assert.equal(result.fields.documentoTipo, slot);
    assert.ok(result.fields.matricula);
    assert.equal(result.fields.arqueoBruto, '2.50');
  });
}

test('vigencia de navegabilidad y reglas de los documentos existentes', () => {
  assert.ok(docTypeMatchesSlot('navegabilidad', 'desconocido', { fechaVencimiento: '2028-01-01' }));
  for (const slot of ['cedula', 'licencia', 'certificado', 'rif', 'pasaporte', 'factura']) {
    assert.ok(docTypeMatchesSlot(slot, slot, {}));
    assert.equal(docTypeMatchesSlot(slot, 'desconocido', {}), false);
  }
  assert.ok(docTypeMatchesSlot('cedula', 'rif', {}, true));
  assert.equal(docTypeMatchesSlot('cedula', 'rif', {}), false);
});

test('normaliza arqueos, fechas e identificación y descarta marcadores vacíos', () => {
  const fields = normalizeNauticalFields({
    arqueoBruto: '37.709,00', arqueoNeto: '2,50', fechaAdquisicion: '02/10/2025',
    fechaVencimiento: '31/02/2025', propietario: ' NA ', marca: 'N/D', modelo: 'N/T',
    serial: '--', domicilioPropietario: 'NULL', identificacionPropietario: 'J-507082768',
  });
  assert.equal(fields.arqueoBruto, '37709');
  assert.equal(fields.arqueoNeto, '2.50');
  assert.equal(fields.fechaAdquisicion, '2025-10-02');
  assert.equal(fields.identificacionPropietario, '507082768');
  assert.equal(fields.tipoDocPropietario, 'J');
  for (const name of ['propietario', 'marca', 'modelo', 'serial', 'domicilioPropietario', 'fechaVencimiento']) {
    assert.equal(fields[name], null);
  }
});

test('upload guarda el documento con su hash y la identificación del titular o propietario', async t => {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const os = require('node:os');
  const crypto = require('node:crypto');
  const express = require('express');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-nautico-'));
  const previous = { EXPEDIENTES_ROOT: process.env.EXPEDIENTES_ROOT, OCR_PROVIDER: process.env.OCR_PROVIDER };
  process.env.EXPEDIENTES_ROOT = root;
  process.env.OCR_PROVIDER = 'mock';
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  const app = express();
  app.use(require('../src/routes/ocr'));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const bytes = Buffer.from('%PDF-1.4' + ' '.repeat(2048) + '%%EOF');
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  for (const slot of ['embarcacion', 'renave', 'navegabilidad']) {
    const data = new FormData();
    data.append('file', new Blob([bytes], { type: 'application/pdf' }), 'prueba.pdf');
    data.append('docType', slot);
    if (slot === 'renave') data.append('cedulaTitular', '11223344');
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/documents/upload', {
      method: 'POST', body: data,
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ocr.documentoTipo, slot);
    assert.equal(body.hash, hash);
    assert.ok(body.file.url.includes('/' + (slot === 'renave' ? '11223344' : '18456329') + '/'));
    const saved = path.join(root, body.file.url.replace('/files/', ''));
    assert.deepEqual(await fs.readFile(saved), bytes);
  }
});

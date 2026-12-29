const { test } = require('node:test');
const assert = require('node:assert/strict');
const { docTypeMatchesSlot, VALID_DOC_TYPES, runOcr, validateDocument } = require('../src/services/documentService');
const { normalizeNauticalFields, hasMinimumNauticalFields } = require('../src/services/nauticalDocuments');
const { validateCriticalFields } = require('../src/services/geminiProvider')._internal;

for (const slot of ['embarcacion', 'renave', 'navegabilidad']) {
  test(slot + ' distingue la clase real del documento', () => {
    assert.ok(VALID_DOC_TYPES.includes(slot));
    assert.equal(docTypeMatchesSlot(slot, slot, {}), false);
    assert.ok(docTypeMatchesSlot(slot, slot, { matricula: 'ARSK-CA-0145' }));
    assert.ok(docTypeMatchesSlot(slot, slot, { nombreEmbarcacion: 'ANGEL FALLS' }));
    assert.ok(docTypeMatchesSlot(slot, 'desconocido', { matricula: 'ARSK-CA-0145' }));
    assert.ok(docTypeMatchesSlot(slot, 'desconocido', { nombreEmbarcacion: 'ANGEL FALLS' }));
    assert.equal(docTypeMatchesSlot(slot, 'desconocido', { matricula: 'N/A' }), false);
    const interchangeable = { embarcacion: 'renave', renave: 'embarcacion' };
    if (interchangeable[slot]) {
      const peer = interchangeable[slot];
      assert.equal(docTypeMatchesSlot(slot, peer, {}), false);
      assert.ok(docTypeMatchesSlot(slot, peer, { matricula: 'ARSK-CA-0145' }));
      assert.ok(docTypeMatchesSlot(slot, peer, { nombreEmbarcacion: 'ANGEL FALLS' }));
    }
    for (const other of VALID_DOC_TYPES.filter(type => type !== slot && type !== interchangeable[slot])) {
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
    assert.equal(result.fields.arqueoBruto, '2.5');
  });

  test(slot + ' exige campos mínimos antes de aceptar la lectura de un modelo', () => {
    for (const fields of [undefined, {}, { documentoTipo: slot }, { matricula: 'N/A', nombreEmbarcacion: 'NULL' }]) {
      assert.equal(hasMinimumNauticalFields(slot, fields), false);
      assert.deepEqual(validateCriticalFields(slot, fields), { ok: false, missing: ['matricula'] });
    }
    for (const fields of [{ matricula: 'ARSK-CA-0145' }, { nombreEmbarcacion: 'ANGEL FALLS' }]) {
      assert.equal(hasMinimumNauticalFields(slot, fields), true);
      assert.deepEqual(validateCriticalFields(slot, fields), { ok: true, missing: [] });
    }
  });
}

test('vigencia de navegabilidad y reglas de los documentos existentes', () => {
  // Rechaza lecturas débiles con un solo campo suelto (incluso solo fechaVencimiento)
  for (const weak of [
    { fechaVencimiento: '2028-01-01' },
    { fechaVencimiento: '5/3/2026' },
    { areaNavegacion: 'COSTERA' },
    { tipoEmbarcacion: 'YATE' },
    { arqueoBruto: '2,50 TRB' },
    { arqueoNeto: '0,62' },
    { puertoBase: 'LA GUAIRA' },
    { fechaVencimiento: '31/02/2025', areaNavegacion: 'COSTERA' },
  ]) {
    assert.equal(hasMinimumNauticalFields('navegabilidad', weak), false);
    assert.equal(docTypeMatchesSlot('navegabilidad', 'navegabilidad', weak), false);
    assert.equal(docTypeMatchesSlot('navegabilidad', 'desconocido', weak), false);
    assert.deepEqual(validateCriticalFields('navegabilidad', weak), { ok: false, missing: ['matricula'] });
    assert.equal(hasMinimumNauticalFields('embarcacion', weak), false);
    assert.equal(hasMinimumNauticalFields('renave', weak), false);
  }
  // Acepta fechaVencimiento combinada con al menos otro campo náutico
  for (const strong of [
    { fechaVencimiento: '2028-01-01', areaNavegacion: 'COSTERA' },
    { fechaVencimiento: '5/3/2026', tipoEmbarcacion: 'YATE' },
    { fechaVencimiento: '31/12/27', arqueoBruto: '2,50 TRB' },
    { fechaVencimiento: '15 Ene 2028', arqueoNeto: '0,625' },
    { fechaVencimiento: '31 de diciembre de 2027', puertoBase: 'LA GUAIRA' },
  ]) {
    assert.ok(docTypeMatchesSlot('navegabilidad', 'navegabilidad', strong));
    assert.ok(docTypeMatchesSlot('navegabilidad', 'desconocido', strong));
    assert.deepEqual(validateCriticalFields('navegabilidad', strong), { ok: true, missing: [] });
    assert.equal(hasMinimumNauticalFields('embarcacion', strong), false);
    assert.equal(hasMinimumNauticalFields('renave', strong), false);
  }
  assert.equal(hasMinimumNauticalFields('cedula', { matricula: 'ARSK-CA-0145' }), false);
  assert.deepEqual(VALID_DOC_TYPES, [
    'cedula',
    'licencia',
    'certificado',
    'rif',
    'pasaporte',
    'factura',
    'compra_venta',
    'cedula_rep_legal',
    'embarcacion',
    'renave',
    'navegabilidad',
    'acta_constitutiva',
    'recibo_servicio',
    'referencia_bancaria',
    'declaracion_islr',
  ]);
  assert.equal(validateDocument({ size: 1, mimetype: 'application/pdf' }).valid, false);
  assert.equal(validateDocument({ size: 2048, mimetype: 'text/plain' }).valid, false);
  assert.equal(validateDocument({ size: 2048, mimetype: 'application/pdf' }).valid, true);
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
  assert.equal(fields.arqueoNeto, '2.5');
  assert.equal(fields.fechaAdquisicion, '2025-10-02');
  assert.equal(fields.identificacionPropietario, '507082768');
  assert.equal(fields.tipoDocPropietario, 'J');
  for (const name of ['propietario', 'marca', 'modelo', 'serial', 'domicilioPropietario', 'fechaVencimiento']) {
    assert.equal(fields[name], null);
  }
});

test('normaliza arqueos con unidades, separadores de miles y decimales', () => {
  for (const [raw, expected] of [
    ['0,125', '0.125'], ['0.625', '0.625'], ['0,625 TRB', '0.625'],
    ['1,234', '1.234'], ['1.234', '1.234'], ['12,50', '12.5'], ['12.50', '12.5'],
    ['12,5 UAB', '12.5'], ['2,50 TRB', '2.5'],
    ['37.709,50', '37709.5'], ['37,709.50', '37709.5'],
    ['1.234,56', '1234.56'], ['1,234.56', '1234.56'],
    ['1,234.56 GT', '1234.56'], ['1.234,50 TRB', '1234.5'],
    ['1.234.567', '1234567'], ['1,234,567', '1234567'],
    ['37709', '37709'], ['2.50', '2.5'], ['2.00', '2'], ['0', '0'], [12, '12'],
    ['1.234.567,89 TRB', '1234567.89'], ['1,234,567.89 GT', '1234567.89'],
    ['no legible', null], ['1,23,4 GT', null], ['-2 TRB', null],
  ]) {
    const fields = normalizeNauticalFields({ arqueoBruto: raw, arqueoNeto: raw });
    assert.equal(fields.arqueoBruto, expected, String(raw));
    assert.equal(fields.arqueoNeto, expected, String(raw));
  }
});

test('normaliza fechas de uno o dos dígitos, MM/DD y texto en español y rechaza fechas inexistentes', () => {
  for (const [raw, expected] of [
    ['2/10/2025', '2025-10-02'], ['5/3/2026', '2026-03-05'], ['02/10/2025', '2025-10-02'],
    ['5-3-2026', '2026-03-05'], ['2026-3-5', '2026-03-05'], ['2026/3/5', '2026-03-05'],
    ['29/2/2024', '2024-02-29'],
    ['31/12/27', '2027-12-31'], ['31-12-27', '2027-12-31'],
    ['12/31/2027', '2027-12-31'], ['12-31-2027', '2027-12-31'],
    ['31 de diciembre de 2027', '2027-12-31'], ['15 Ene 2028', '2028-01-15'],
    ['15 Ene. 2028', '2028-01-15'], ['02 de octubre del 2025', '2025-10-02'],
    ['29/2/2025', null], ['31/02/2025', null], ['31/02/2027', null],
    ['99/99/2027', null], ['31 de febrero de 2027', null],
    ['2026/13/5', null], ['0/3/2026', null], ['N/A', null],
  ]) {
    const fields = normalizeNauticalFields({ fechaAdquisicion: raw, fechaVencimiento: raw });
    assert.equal(fields.fechaAdquisicion, expected, raw);
    assert.equal(fields.fechaVencimiento, expected, raw);
  }
});

test('normaliza tipos de identificación del propietario y usa el prefijo como fallback', () => {
  for (const [type, expected] of [
    ['V', 'V'], ['V-', 'V'], ['V.', 'V'], ['Venezolano', 'V'], ['Venezolana', 'V'],
    ['E', 'E'], ['E-', 'E'], ['Extranjero', 'E'], ['Extranjera', 'E'],
    ['J', 'J'], ['J-', 'J'], ['Juridico', 'J'], ['Jurídico', 'J'], ['Juridica', 'J'], ['Jurídica', 'J'],
    ['G', 'G'], ['G-', 'G'], ['Gobierno', 'G'], ['Gubernamental', 'G'], ['C', 'C'], ['C-', 'C'],
    ['P', 'P'], ['P-', 'P'], ['Pasaporte', 'P'], ['Passport', 'P'],
  ]) {
    assert.equal(normalizeNauticalFields({ tipoDocPropietario: type }).tipoDocPropietario, expected, type);
  }
  for (const type of [undefined, null, '', 'texto no reconocido']) {
    const fields = normalizeNauticalFields({ tipoDocPropietario: type, identificacionPropietario: 'J-50.708.276-8' });
    assert.equal(fields.tipoDocPropietario, 'J');
    assert.equal(fields.identificacionPropietario, '507082768');
  }
  assert.equal(normalizeNauticalFields({ tipoDocPropietario: 'RIF' }).tipoDocPropietario, null);
  const rifSinPrefijo = normalizeNauticalFields({ tipoDocPropietario: 'RIF', identificacionPropietario: '123456789' });
  assert.equal(rifSinPrefijo.tipoDocPropietario, null);
  assert.equal(rifSinPrefijo.identificacionPropietario, '123456789');
  const rifJuridico = normalizeNauticalFields({ tipoDocPropietario: 'RIF', identificacionPropietario: 'J-12345678-9' });
  assert.equal(rifJuridico.tipoDocPropietario, 'J');
  assert.equal(rifJuridico.identificacionPropietario, '123456789');
  const rifNatural = normalizeNauticalFields({ tipoDocPropietario: 'RIF', identificacionPropietario: 'V-12345678-0' });
  assert.equal(rifNatural.tipoDocPropietario, 'V');
  assert.equal(rifNatural.identificacionPropietario, '123456780');
  assert.equal(normalizeNauticalFields({ tipoDocPropietario: 'RIF', identificacionPropietario: 'V.12345678' }).tipoDocPropietario, 'V');
  assert.equal(normalizeNauticalFields({ tipoDocPropietario: 'desconocido' }).tipoDocPropietario, null);
});

test('conserva los pasaportes e identificaciones alfanuméricas del propietario', () => {
  for (const raw of ['EM2849387', 'P-EM2849387', 'P EM2849387', 'em 2849387']) {
    const fields = normalizeNauticalFields({ tipoDocPropietario: 'Pasaporte', identificacionPropietario: raw });
    assert.equal(fields.tipoDocPropietario, 'P');
    assert.equal(fields.identificacionPropietario, 'EM2849387');
  }
  const fields = normalizeNauticalFields({ tipoDocPropietario: 'irreconocible', identificacionPropietario: 'P-EM2849387' });
  assert.equal(fields.tipoDocPropietario, 'P');
  assert.equal(fields.identificacionPropietario, 'EM2849387');

  for (const [raw, expected] of [
    ['EM2849387', 'EM2849387'],
    ['AB-123456', 'AB123456'],
    ['em 2849387', 'EM2849387'],
  ]) {
    const withoutType = normalizeNauticalFields({ tipoDocPropietario: null, identificacionPropietario: raw });
    assert.equal(withoutType.tipoDocPropietario, null);
    assert.equal(withoutType.identificacionPropietario, expected);
  }
});

test('la cadena Gemini reintenta lecturas náuticas vacías con el siguiente modelo sin red', async t => {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const os = require('node:os');
  const genaiPath = require.resolve('@google/genai');
  const providerPath = require.resolve('../src/services/geminiProvider');
  const originalGenai = require.cache[genaiPath].exports;
  const originalProvider = require.cache[providerPath];
  const originalKey = process.env.GEMINI_API_KEY;
  const calls = [];
  let slot;
  require.cache[genaiPath].exports = {
    ...originalGenai,
    GoogleGenAI: class {
      constructor() {
        this.models = { generateContent: async ({ model, contents }) => {
          calls.push(model);
          const prompt = contents[0].parts[0].text;
          assert.ok(prompt.includes('NUNCA inventes datos para forzar el tipo solicitado'));
          assert.ok(prompt.includes('deja todos los demás campos en null'));
          return { text: JSON.stringify({ documentoTipo: slot, ...(model === 'valid-model' ? { matricula: 'ARSK-CA-0145' } : {}) }) };
        } };
      }
    },
  };
  delete require.cache[providerPath];
  process.env.GEMINI_API_KEY = 'prueba-sin-red';
  t.after(() => {
    require.cache[genaiPath].exports = originalGenai;
    require.cache[providerPath] = originalProvider;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
  });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-nautico-modelos-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'prueba.pdf');
  await fs.writeFile(file, '%PDF-1.4 prueba');
  const gemini = require(providerPath);
  for (slot of ['embarcacion', 'renave', 'navegabilidad']) {
    const result = await gemini.extract(file, 'application/pdf', slot, { modelChain: ['empty-model', 'valid-model'] });
    assert.equal(result.meta.model, 'valid-model');
    assert.equal(result.meta.chainAttempts[0].criticalOk, false);
    assert.deepEqual(result.meta.chainAttempts[0].missing, ['matricula']);
    assert.equal(result.meta.chainAttempts[1].criticalOk, true);
  }
  assert.deepEqual(calls, ['empty-model', 'valid-model', 'empty-model', 'valid-model', 'empty-model', 'valid-model']);
});

test('upload conserva hash y titular explícito, y usa _inbox si solo hay propietario del buque', async t => {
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
    assert.equal(body.ocr.identificacionPropietario, '18456329');
    assert.ok(body.file.url.includes('/' + (slot === 'renave' ? '11223344' : '_inbox') + '/'));
    assert.equal(body.file.url.includes('/18456329/'), false);
    const saved = path.join(root, body.file.url.replace('/files/', ''));
    assert.deepEqual(await fs.readFile(saved), bytes);
  }
});

test('normaliza materialCasco en normalizeNauticalFields', () => {
  for (const valid of ['Fibra de Vidrio', '  Aluminio  ', 'Acero', 'Madera']) {
    const fields = normalizeNauticalFields({ materialCasco: valid });
    assert.equal(fields.materialCasco, valid.trim());
  }
  for (const empty of [undefined, null, '', '  ', 'N/A', 'NULL', 'n/d', '--']) {
    const fields = normalizeNauticalFields({ materialCasco: empty });
    assert.equal(fields.materialCasco, null);
  }
});

test('runOcr para documentos de soporte devuelve provider none y fields vacíos sin llamar a Gemini', async t => {
  const previous = process.env.OCR_PROVIDER;
  process.env.OCR_PROVIDER = 'gemini';
  t.after(() => {
    if (previous === undefined) delete process.env.OCR_PROVIDER;
    else process.env.OCR_PROVIDER = previous;
  });
  for (const docType of ['acta_constitutiva', 'recibo_servicio', 'referencia_bancaria', 'declaracion_islr']) {
    const result = await runOcr({}, docType);
    assert.deepEqual(result, { provider: 'none', fields: {} });
  }
});

test('docTypeMatchesSlot para cedula_rep_legal acepta cédula y rechaza RIF', () => {
  assert.ok(docTypeMatchesSlot('cedula_rep_legal', 'cedula', { identificacion: '18456329', nombre: 'Maria' }));
  assert.ok(docTypeMatchesSlot('cedula_rep_legal', 'pasaporte', { identificacion: 'EM2849387', nombre: 'Maria' }));
  assert.ok(docTypeMatchesSlot('cedula_rep_legal', 'desconocido', { identificacion: '18456329', nombre: 'Maria' }));
  assert.equal(docTypeMatchesSlot('cedula_rep_legal', 'rif', { rif: 'J-40123456-7', razonSocial: 'EMPRESA' }, true), false);
  assert.equal(docTypeMatchesSlot('cedula_rep_legal', 'rif', { rif: 'V-18456329-0', nombre: 'Maria' }, false), false);
  assert.equal(docTypeMatchesSlot('cedula_rep_legal', 'desconocido', { identificacion: '401234567', tipoDoc: 'J', razonSocial: 'EMPRESA' }, true), false);
});

test('upload guarda documentos de soporte y cedula_rep_legal respeta cedulaTitular primero', async t => {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const os = require('node:os');
  const express = require('express');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-soporte-'));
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

  for (const docType of ['acta_constitutiva', 'recibo_servicio', 'referencia_bancaria', 'declaracion_islr']) {
    const data = new FormData();
    data.append('file', new Blob([bytes], { type: 'application/pdf' }), `${docType}.pdf`);
    data.append('docType', docType);
    data.append('cedulaTitular', 'J-40123456-7');
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/documents/upload', {
      method: 'POST', body: data,
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ocrProvider, 'none');
    assert.deepEqual(body.ocr, {});
    assert.ok(body.file.url.includes('/401234567/'));
  }

  const repData = new FormData();
  repData.append('file', new Blob([bytes], { type: 'application/pdf' }), 'rep.pdf');
  repData.append('docType', 'cedula_rep_legal');
  repData.append('cedulaTitular', '401234567');
  const repRes = await fetch('http://127.0.0.1:' + server.address().port + '/documents/upload', {
    method: 'POST', body: repData,
  });
  assert.equal(repRes.status, 200);
  const repBody = await repRes.json();
  assert.equal(repBody.ocr.identificacion, '18456329');
  assert.ok(repBody.file.url.includes('/401234567/'));
  assert.equal(repBody.file.url.includes('/18456329/'), false);
});

test('POST /api/documents/upload-internal exige x-expediente-key sin bypass loopback, valida docType soporte y guarda con sha256', async t => {
  const fs = require('node:fs/promises');
  const crypto = require('node:crypto');
  const express = require('express');
  const expedienteFs = require('../src/lib/expedienteFs');
  const expedienteInternal = require('../src/routes/expedienteInternal');
  assert.equal(expedienteInternal.allowInternal, undefined);
  assert.equal(typeof expedienteInternal.resolveEmpresaNombre, 'function');

  const previous = {
    EXPEDIENTE_COMMIT_EXIGE_CLAVE: process.env.EXPEDIENTE_COMMIT_EXIGE_CLAVE,
    EXPEDIENTE_INTERNAL_KEY: process.env.EXPEDIENTE_INTERNAL_KEY,
  };
  delete process.env.EXPEDIENTE_COMMIT_EXIGE_CLAVE;
  delete process.env.EXPEDIENTE_INTERNAL_KEY;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const app = express();
  app.use('/api/documents/upload-internal', require('../src/routes/uploadInternal'));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));

  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/documents/upload-internal';
  const bytes = Buffer.from('%PDF-1.4' + ' '.repeat(2048) + '%%EOF');
  const expectedHash = crypto.createHash('sha256').update(bytes).digest('hex');

  // 1. Sin EXPEDIENTE_INTERNAL_KEY responde 503 incluso desde loopback 127.0.0.1
  const disabledForm = new FormData();
  disabledForm.append('file', new Blob([bytes], { type: 'application/pdf' }), 'recibo.pdf');
  disabledForm.append('docType', 'recibo_servicio');
  const disabledRes = await fetch(endpoint, { method: 'POST', body: disabledForm });
  assert.equal(disabledRes.status, 503);
  const disabledBody = await disabledRes.json();
  assert.equal(disabledBody.code, 'EXPEDIENTE_INTERNAL_UNAVAILABLE');

  process.env.EXPEDIENTE_INTERNAL_KEY = 'clave-secreta-soporte';

  // 2. Sin header x-expediente-key responde 403 incluso desde loopback 127.0.0.1 y sin EXPEDIENTE_COMMIT_EXIGE_CLAVE
  const unauthForm = new FormData();
  unauthForm.append('file', new Blob([bytes], { type: 'application/pdf' }), 'recibo.pdf');
  unauthForm.append('docType', 'recibo_servicio');
  const unauthRes = await fetch(endpoint, { method: 'POST', body: unauthForm });
  assert.equal(unauthRes.status, 403);
  const unauthBody = await unauthRes.json();
  assert.equal(unauthBody.code, 'EXPEDIENTE_FORBIDDEN');

  // 3. Con clave incorrecta responde 403 incluso desde loopback 127.0.0.1
  const wrongKeyForm = new FormData();
  wrongKeyForm.append('file', new Blob([bytes], { type: 'application/pdf' }), 'recibo.pdf');
  wrongKeyForm.append('docType', 'recibo_servicio');
  const wrongKeyRes = await fetch(endpoint, {
    method: 'POST',
    headers: { 'x-expediente-key': 'clave-equivocada' },
    body: wrongKeyForm,
  });
  assert.equal(wrongKeyRes.status, 403);
  const wrongKeyBody = await wrongKeyRes.json();
  assert.equal(wrongKeyBody.code, 'EXPEDIENTE_FORBIDDEN');

  // 4. Rechaza docType no soporte como cedula (400)
  const badTypeForm = new FormData();
  badTypeForm.append('file', new Blob([bytes], { type: 'application/pdf' }), 'cedula.pdf');
  badTypeForm.append('docType', 'cedula');
  const badTypeRes = await fetch(endpoint, {
    method: 'POST',
    headers: { 'x-expediente-key': 'clave-secreta-soporte' },
    body: badTypeForm,
  });
  assert.equal(badTypeRes.status, 400);

  // 5. Acepta recibo_servicio con clave válida y devuelve 200 con file.url y hash
  const validForm = new FormData();
  validForm.append('file', new Blob([bytes], { type: 'application/pdf' }), 'recibo.pdf');
  validForm.append('docType', 'recibo_servicio');
  validForm.append('cedulaTitular', 'J-40123456-7');
  validForm.append('empresaNombre', 'La Mundial Test');
  const validRes = await fetch(endpoint, {
    method: 'POST',
    headers: { 'x-expediente-key': 'clave-secreta-soporte' },
    body: validForm,
  });
  assert.equal(validRes.status, 200);
  const validBody = await validRes.json();
  assert.equal(validBody.success, true);
  assert.equal(validBody.docType, 'recibo_servicio');
  assert.equal(validBody.hash, expectedHash);
  assert.ok(validBody.file.url.includes('/401234567/'));
  assert.ok(validBody.file.url.includes('recibo_servicio'));
  const savedPath = expedienteFs.resolveLocalPathFromUrl(validBody.file.url);
  assert.ok(savedPath);
  assert.deepEqual(await fs.readFile(savedPath), bytes);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { validarVencimientoCedula } = require('../src/lib/vencimientoCedula');
const evaluar = (fecha, ahora, detected = 'cedula', campos = {}) =>
  validarVencimientoCedula({ detected, fields: { tipoDoc: 'V', fechaVencimiento: fecha, ...campos } }, new Date(ahora));

test('01-2024 impreso: vigente hasta medianoche del ultimo dia en Caracas', () => {
  assert.equal(evaluar('2024-01', '2024-02-01T03:59:59Z'), null);
  assert.equal(evaluar('2024-01', '2024-02-01T04:00:00Z').code, 'DOC_EXPIRED');
});

test('fecha completa, ilegible e imposible', () => {
  const hoy = '2024-02-29T12:00:00Z';
  assert.equal(evaluar('2024-02-29', hoy), null);
  assert.equal(evaluar('2024-02-28', hoy).code, 'DOC_EXPIRED');
  for (const fecha of [null, '2024-13', '2024-02-30']) {
    assert.equal(evaluar(fecha, hoy).code, 'DOC_EXPIRY_UNREADABLE');
  }
});

test('respeta los otros documentos aceptados en el slot', () => {
  const hoy = '2026-12-01T12:00:00Z';
  for (const detected of ['rif', 'pasaporte']) assert.equal(evaluar('2024-01', hoy, detected), null);
  assert.equal(evaluar(null, hoy, 'cedula', { paisEmisor: 'CO' }), null);
  assert.equal(evaluar('2024-01', hoy, 'desconocido').code, 'DOC_EXPIRED');
});


test('la normalizacion de identidad conserva el mes de vencimiento de una cedula', () => {
  const { normalizeCedulaFields, normalizeCertificadoMedicoFields, normalizeFechaVencimientoOcr } =
    require('../src/services/geminiProvider')._internal;
  const fields = normalizeCedulaFields({ documentoTipo: 'cedula', tipoDoc: 'V', fechaVencimiento: '2024-01' });
  assert.equal(fields.fechaVencimiento, '2024-01');
  assert.equal(normalizeFechaVencimientoOcr('01-2024'), '2024-01');
  assert.equal(normalizeFechaVencimientoOcr('25/02/2027'), '2027-02-25');
  assert.equal(normalizeFechaVencimientoOcr('2024-02-30'), null);

  const cm = normalizeCertificadoMedicoFields({
    documentoTipo: 'certificado_medico',
    identificacion: 'V-29.532.180',
    fechaVencimiento: '05/2025',
  });
  assert.equal(cm.identificacion, '29532180');
  assert.equal(cm.tipoDoc, 'V');
  assert.equal(cm.fechaVencimiento, '2025-05');

  const cmExt = normalizeCertificadoMedicoFields({
    documentoTipo: 'certificado_medico',
    identificacion: 'E-12.345.678',
    fechaVencimiento: '2028-10-15',
  });
  assert.equal(cmExt.identificacion, '12345678');
  assert.equal(cmExt.tipoDoc, 'E');
  assert.equal(cmExt.fechaVencimiento, '2028-10-15');
  assert.equal(normalizeFechaVencimientoOcr('2030-02-019'), null);
});

test('certificado_medico exige coincidencia estricta de tipo y cedula adicional conserva vencimiento normalizado al promoverse', () => {
  const { docTypeMatchesSlot } = require('../src/services/documentService');
  const { normalizeCedulaFields, validateCriticalFields } = require('../src/services/geminiProvider')._internal;
  const { priorizarPersonaNatural } = require('../src/lib/documentosAdicionales');

  assert.equal(docTypeMatchesSlot('certificado_medico', 'certificado_medico', { identificacion: '29532180' }), true);
  assert.equal(
    docTypeMatchesSlot('certificado_medico', 'desconocido', { identificacion: '29532180', nombre: 'Alexa', fechaVencimiento: '2024-01' }),
    false,
  );
  assert.deepEqual(validateCriticalFields('certificado_medico', { identificacion: '29532180', fechaVencimiento: null }).missing, [
    'fechaVencimiento',
  ]);

  const multi = normalizeCedulaFields({
    documentoTipo: 'rif',
    tipoDoc: 'J',
    rif: 'J-40123456-7',
    razonSocial: 'EXELIXI CA',
    documentosAdicionales: [
      { tipoDoc: 'V', identificacion: '29532180', nombre: 'Alexa', apellido: 'Villegas', fechaVencimiento: '05/2030' },
    ],
  });
  assert.equal(priorizarPersonaNatural(multi), true);
  assert.equal(multi.fechaVencimiento, '2030-05');
  assert.equal(validarVencimientoCedula({ detected: 'cedula', fields: multi }, new Date('2026-12-01T12:00:00Z')), null);
});

test('upload aplica las validaciones opcionales solo al tipo solicitado', async (t) => {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const os = require('node:os');
  const express = require('express');
  const expediente = require('../src/lib/expedienteFs');
  const gemini = require('../src/services/geminiProvider');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'upload-flags-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  t.mock.method(expediente, 'uploadRoot', () => root);
  const guardar = t.mock.method(expediente, 'placePending', async () => ({ url: '/files/prueba' }));
  const proveedor = process.env.OCR_PROVIDER;
  process.env.OCR_PROVIDER = 'gemini';
  t.after(() => {
    if (proveedor === undefined) delete process.env.OCR_PROVIDER;
    else process.env.OCR_PROVIDER = proveedor;
  });
  let tipoDetectado = 'cedula';
  let fechaVencimiento = '2000-01';
  t.mock.method(gemini, 'extract', async () => ({
    fields: { documentoTipo: tipoDetectado, tipoDoc: 'V', identificacion: '12345678', fechaVencimiento },
    meta: {},
  }));
  const app = express();
  app.use('/api', require('../src/routes/ocr'));
  const server = app.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  async function subir(docType, flags = {}) {
    const form = new FormData();
    form.append('file', new Blob([Buffer.alloc(2048)], { type: 'application/pdf' }), 'prueba.pdf');
    for (const [k, v] of Object.entries({ docType, ...flags })) form.append(k, v);
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/documents/upload`, { method: 'POST', body: form });
    return { status: res.status, body: await res.json() };
  }

  for (const flags of [{}, { rechazarCedulaVencida: 'false' }, { validarCertificadoMedico: '1' }]) {
    const r = await subir('cedula', flags);
    assert.equal(r.status, 200);
    assert.equal(r.body.ocr.fechaVencimiento, fechaVencimiento);
  }
  for (const [fecha, code] of [['2000-01', 'DOC_EXPIRED'], [null, 'DOC_EXPIRY_UNREADABLE']]) {
    fechaVencimiento = fecha;
    const r = await subir('cedula', { rechazarCedulaVencida: '1' });
    assert.equal(r.status, 422);
    assert.equal(r.body.code, code);
  }
  fechaVencimiento = '2099-12';
  assert.equal((await subir('cedula', { rechazarCedulaVencida: 'true' })).status, 200);

  for (const flags of [{}, { validarCertificadoMedico: '0' }, { rechazarCedulaVencida: 'true' }]) {
    const r = await subir('certificado_medico', flags);
    assert.equal(r.status, 200);
    assert.equal(r.body.ocrProvider, 'none');
    assert.equal(guardar.mock.calls.at(-1).arguments[1].docType, 'certificado_medico');
  }
  const incorrecto = await subir('certificado_medico', { validarCertificadoMedico: 'true' });
  assert.equal(incorrecto.status, 422);
  assert.equal(incorrecto.body.code, 'DOC_TYPE_MISMATCH');
  tipoDetectado = 'certificado_medico';
  const correcto = await subir('certificado_medico', { validarCertificadoMedico: '1' });
  assert.equal(correcto.status, 200);
  assert.equal(correcto.body.ocr.identificacion, '12345678');
});

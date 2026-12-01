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
  const { normalizeCedulaFields } = require('../src/services/geminiProvider')._internal;
  const fields = normalizeCedulaFields({ documentoTipo: 'cedula', tipoDoc: 'V', fechaVencimiento: '2024-01' });
  assert.equal(fields.fechaVencimiento, '2024-01');
});

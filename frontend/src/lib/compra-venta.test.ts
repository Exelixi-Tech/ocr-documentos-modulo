/**
 * Se corre con: node --test frontend/src/lib/compra-venta.test.ts
 * iTop R-095526: comprador del documento de compra-venta y cruce con el certificado (solo aviso).
 * Datos ficticios.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  agregarCompraVentaOpcional,
  compradorDesdeCompraVenta,
  cruzarCompraVentaConCertificado,
  mismaIdentificacionComprador,
  textoAvisosCruce,
} from './compra-venta.ts';

const CV = {
  nombreComprador: 'Pedro Luis',
  apellidoComprador: 'Ficticio',
  identificacionComprador: '20111222',
  tipoDocComprador: 'V',
  placa: 'AB123CD',
  serial: '8XBBA42E6ER000001',
  serialMotor: '1ZZB000001',
};

test('comprador con la forma de una persona del flujo', () => {
  assert.deepEqual(compradorDesdeCompraVenta(CV), {
    identificacion: '20111222',
    tipoDoc: 'V',
    nombre: 'Pedro Luis',
    apellido: 'Ficticio',
    fechaNac: '',
  });
  assert.equal(compradorDesdeCompraVenta({ ...CV, tipoDocComprador: null })?.tipoDoc, 'V');
  assert.equal(compradorDesdeCompraVenta({ ...CV, identificacionComprador: null }), null);
  assert.equal(compradorDesdeCompraVenta(undefined), null);
});

test('misma identificación ignora formato y ceros a la izquierda', () => {
  assert.ok(mismaIdentificacionComprador('V-20.111.222', '020111222'));
  assert.ok(!mismaIdentificacionComprador('20111222', '20111223'));
  assert.ok(!mismaIdentificacionComprador('', ''));
});

test('cruce: placa, NIV y motor iguales (aunque cambie el formato) → sin avisos', () => {
  const cert = { placa: 'ab-123-cd', serial: '8xbba42e6er000001', serialMotor: '1ZZ-B000001' };
  assert.deepEqual(cruzarCompraVentaConCertificado(cert, CV), []);
});

test('cruce: diferencias → avisos legibles, sin bloquear', () => {
  const cert = { placa: 'AB123CE', serial: '8XBBA42E6ER000001', serialMotor: '2ZZB000009' };
  const avisos = cruzarCompraVentaConCertificado(cert, CV);
  assert.deepEqual(avisos.map((a) => a.campo), ['placa', 'serialMotor']);
  assert.equal(
    textoAvisosCruce(avisos),
    'Placa: AB123CE en el certificado y AB123CD en el compra-venta. '
      + 'Serial de motor: 2ZZB000009 en el certificado y 1ZZB000001 en el compra-venta',
  );
});

test('cruce: dato ausente en un documento no se compara', () => {
  assert.deepEqual(cruzarCompraVentaConCertificado({ placa: 'AB123CD', serial: 'null' }, { ...CV, serial: '' }), []);
  assert.deepEqual(cruzarCompraVentaConCertificado(undefined, CV), []);
});

test('el compra-venta se ofrece como opcional solo con vehículo y certificado', () => {
  assert.deepEqual(agregarCompraVentaOpcional(['cedula', 'certificado'], ['licencia', 'rif'], true), ['licencia', 'rif', 'compra_venta']);
  assert.deepEqual(agregarCompraVentaOpcional(['cedula'], ['rif'], true), ['rif']);
  assert.deepEqual(agregarCompraVentaOpcional(['cedula', 'certificado'], [], false), []);
  assert.deepEqual(agregarCompraVentaOpcional(['cedula', 'certificado'], ['compra_venta'], true), ['compra_venta']);
});

/**
 * Documento de compra-venta de un vehículo usado (iTop R-095526).
 *
 * Cuando el Certificado de Registro (INTT) sigue a nombre de quien vende, el cliente sube además el
 * documento de compra-venta (notaría o SAREN). La persona a quien se le «da en venta pura y simple,
 * perfecta e irrevocable» es el comprador: es quien se propone como asegurado. Los datos de quien
 * vende (propietario anterior) solo se usan para comparar; nunca se muestran como un rol del cliente.
 */

const LABEL = 'Documento de compra-venta';

const TIPOS_DOC = new Set(['V', 'E', 'J', 'G', 'P']);

function texto(value) {
  if (value == null) return null;
  const s = String(value).replace(/\s+/g, ' ').trim();
  if (!s || /^(null|undefined|n\/a|no aplica|-+)$/i.test(s)) return null;
  return s;
}

function soloAlfanumerico(value) {
  const s = texto(value);
  return s ? s.toUpperCase().replace(/[^0-9A-Z]/g, '') || null : null;
}

/**
 * Cédula o RIF: letra del tipo (si viene pegada) y solo dígitos. «V-15.700.385» → V / 15700385.
 * Persona natural (V/E) leída con su RIF personal («V-15700385-2» o 9 dígitos): una cédula tiene como
 * máximo 8 dígitos, así que el 9.º es el dígito verificador y se quita; también los ceros de relleno
 * del RIF («V-05123456-7» → 5123456). Si no, el asegurado saldría con una cédula que no existe.
 */
function separarIdentificacion(rawId, rawTipo) {
  const s = texto(rawId);
  const tipoExplicito = texto(rawTipo)?.toUpperCase().charAt(0) || null;
  const m = s ? s.toUpperCase().match(/^([VEJGP])[\s.\-:]*(.+)$/) : null;
  const tipo = TIPOS_DOC.has(tipoExplicito) ? tipoExplicito : (m ? m[1] : null);
  let digitos = s ? (m ? m[2] : s).replace(/\D/g, '') : '';
  if ((tipo === 'V' || tipo === 'E') && digitos.length === 9) {
    digitos = digitos.slice(0, 8).replace(/^0+/, '');
  }
  return { tipo: tipo === 'G' ? 'J' : tipo, identificacion: digitos || null };
}

/**
 * Normaliza en el mismo objeto la lectura de Gemini del documento de compra-venta.
 * @param {object} fields
 * @returns {object}
 */
function normalizeCompraVentaFields(fields) {
  if (!fields || typeof fields !== 'object') return fields;

  const comprador = separarIdentificacion(fields.identificacionComprador, fields.tipoDocComprador);
  fields.identificacionComprador = comprador.identificacion;
  fields.tipoDocComprador = comprador.tipo || (comprador.identificacion ? 'V' : null);
  fields.nombreComprador = texto(fields.nombreComprador);
  fields.apellidoComprador = texto(fields.apellidoComprador);

  const anterior = separarIdentificacion(
    fields.identificacionPropietarioAnterior,
    fields.tipoDocPropietarioAnterior,
  );
  fields.identificacionPropietarioAnterior = anterior.identificacion;
  fields.tipoDocPropietarioAnterior = anterior.tipo || (anterior.identificacion ? 'V' : null);
  fields.propietarioAnterior = texto(fields.propietarioAnterior);

  fields.placa = soloAlfanumerico(fields.placa);
  fields.serial = soloAlfanumerico(fields.serial);
  fields.serialMotor = soloAlfanumerico(fields.serialMotor);
  for (const k of ['marca', 'modelo', 'color', 'fechaDocumento']) fields[k] = texto(fields[k]);
  const anio = texto(fields.anio)?.match(/\b(19|20)\d{2}\b/);
  fields.anio = anio ? anio[0] : null;
  return fields;
}

/**
 * Lectura útil: identificación del comprador y la identidad del vehículo (placa o serial).
 * @param {object} fields
 * @returns {boolean}
 */
function hasMinimumCompraVentaFields(fields) {
  if (!fields || typeof fields !== 'object') return false;
  const id = String(fields.identificacionComprador ?? '').replace(/\D/g, '');
  const placa = String(fields.placa ?? '').replace(/[^0-9A-Za-z]/g, '');
  const serial = String(fields.serial ?? '').replace(/[^0-9A-Za-z]/g, '');
  return id.length >= 6 && (placa.length >= 5 || serial.length >= 10);
}

/**
 * Campos críticos para decidir si se prueba el siguiente modelo de la cadena.
 * @param {object} fields
 * @returns {{ ok: boolean, missing: string[] }}
 */
function missingCompraVentaFields(fields) {
  const missing = [];
  const id = String(fields?.identificacionComprador ?? '').replace(/\D/g, '');
  if (id.length < 6) missing.push('identificacionComprador');
  const placa = String(fields?.placa ?? '').replace(/[^0-9A-Za-z]/g, '');
  const serial = String(fields?.serial ?? '').replace(/[^0-9A-Za-z]/g, '');
  if (placa.length < 5 && serial.length < 10) missing.push('placa');
  return { ok: missing.length === 0, missing };
}

module.exports = {
  LABEL,
  normalizeCompraVentaFields,
  hasMinimumCompraVentaFields,
  missingCompraVentaFields,
};

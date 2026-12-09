const labels = {
  embarcacion: 'Licencia o Patente de Navegación',
  renave: 'RENAVE o documento de propiedad náutica',
  navegabilidad: 'Certificado de Navegabilidad',
};

const fieldNames = [
  'nombreEmbarcacion', 'matricula', 'tipoEmbarcacion', 'uso', 'marca', 'modelo', 'ano',
  'serial', 'motores', 'arqueoBruto', 'arqueoNeto', 'puertoBase', 'nacionalidad',
  'fechaAdquisicion', 'areaNavegacion', 'fechaVencimiento', 'propietario',
  'identificacionPropietario', 'tipoDocPropietario', 'domicilioPropietario',
];

function clean(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  return /^(?:null|n\/?a|n\/d|n\/t|--)?$/i.test(text) ? null : text;
}

function tonnage(value) {
  if (!value) return null;
  const decimal = /^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(value)
    ? value.replace(/\./g, '') : value;
  return /^\d+(?:[.,]\d+)?$/.test(decimal)
    ? decimal.replace(',', '.').replace(/\.0+$/, '') : null;
}

function date(value) {
  if (!value) return null;
  const iso = value.replace(/^(\d{2})\/(\d{2})\/(\d{4})$/, '$3-$2-$1');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const parsed = new Date(iso);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(iso) ? iso : null;
}

function normalizeNauticalFields(raw) {
  const fields = Object.fromEntries(fieldNames.map(name => [name, clean(raw?.[name])]));
  fields.documentoTipo = clean(raw?.documentoTipo) || 'desconocido';
  fields.arqueoBruto = tonnage(fields.arqueoBruto);
  fields.arqueoNeto = tonnage(fields.arqueoNeto);
  fields.fechaAdquisicion = date(fields.fechaAdquisicion);
  fields.fechaVencimiento = date(fields.fechaVencimiento);
  if (!/^\d{4}$/.test(fields.ano)) fields.ano = null;
  const id = fields.identificacionPropietario;
  const prefix = fields.tipoDocPropietario || id?.match(/^[VEJGCP]/i)?.[0];
  fields.tipoDocPropietario = /^[VEJGCP]$/i.test(prefix) ? prefix.toUpperCase() : null;
  fields.identificacionPropietario = id?.replace(/\D/g, '') || null;
  return fields;
}

module.exports = { labels, fieldNames, normalizeNauticalFields };

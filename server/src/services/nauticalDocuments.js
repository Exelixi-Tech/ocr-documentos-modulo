const labels = {
  embarcacion: 'Licencia o Patente de Navegación',
  renave: 'RENAVE o documento de propiedad náutica',
  navegabilidad: 'Certificado de Navegabilidad',
};

const fieldNames = [
  'nombreEmbarcacion', 'matricula', 'tipoEmbarcacion', 'uso', 'marca', 'modelo', 'ano',
  'serial', 'motores', 'arqueoBruto', 'arqueoNeto', 'puertoBase', 'nacionalidad',
  'fechaAdquisicion', 'areaNavegacion', 'fechaVencimiento', 'propietario',
  'identificacionPropietario', 'tipoDocPropietario', 'domicilioPropietario', 'materialCasco',
];

function clean(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  return /^(?:null|n\/?a|n\/d|n\/t|--)?$/i.test(text) ? null : text;
}

function tonnage(value) {
  if (!value) return null;
  const match = value.match(/^(\d+(?:[.,]\d+)*)(?:\s*[A-Za-z]+)?$/);
  if (!match) return null;
  let decimal = match[1];
  if (/^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(decimal)) {
    decimal = decimal.replace(/\./g, '').replace(',', '.');
  } else if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(decimal)) {
    decimal = decimal.replace(/,/g, '');
  } else {
    decimal = decimal.replace(',', '.');
  }
  return /^\d+(?:\.\d+)?$/.test(decimal) && Number.isFinite(Number(decimal))
    ? String(Number(decimal)) : null;
}

function date(value) {
  if (!value) return null;
  const yearFirst = value.replace(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/, '$3-$2-$1');
  const match = yearFirst.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (!match) return null;
  const iso = `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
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
  const type = fields.tipoDocPropietario?.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase().replace(/[-.\s]/g, '');
  const aliases = {
    VENEZOLANO: 'V', VENEZOLANA: 'V', EXTRANJERO: 'E', EXTRANJERA: 'E',
    JURIDICO: 'J', JURIDICA: 'J', GOBIERNO: 'G', GUBERNAMENTAL: 'G',
    PASAPORTE: 'P', PASSPORT: 'P',
  };
  const prefix = id?.match(/^([VEJGCP])(?=[-\s.]|[A-Z0-9])/i)?.[1].toUpperCase();
  fields.tipoDocPropietario = type === 'RIF' ? (prefix || 'J')
    : (/^[VEJGCP]$/.test(type) ? type : (aliases[type] || prefix || null));
  fields.identificacionPropietario = fields.tipoDocPropietario === 'P'
    ? (id?.toUpperCase().replace(/^P[-\s]+/, '').replace(/[^A-Z0-9]/g, '') || null)
    : (id?.replace(/\D/g, '') || null);
  return fields;
}

function hasMinimumNauticalFields(docType, fields) {
  const nautical = normalizeNauticalFields(fields);
  if (docType === 'embarcacion' || docType === 'renave') {
    return Boolean(nautical.matricula || nautical.nombreEmbarcacion);
  }
  if (docType === 'navegabilidad') {
    return Boolean(nautical.matricula || nautical.nombreEmbarcacion || nautical.fechaVencimiento ||
      nautical.areaNavegacion || nautical.tipoEmbarcacion || nautical.arqueoBruto ||
      nautical.arqueoNeto || nautical.puertoBase);
  }
  return false;
}

module.exports = { labels, fieldNames, normalizeNauticalFields, hasMinimumNauticalFields };

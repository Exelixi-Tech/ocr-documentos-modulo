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

const SPANISH_MONTHS = {
  ene: 1, enero: 1,
  feb: 2, febrero: 2,
  mar: 3, marzo: 3,
  abr: 4, abril: 4,
  may: 5, mayo: 5,
  jun: 6, junio: 6,
  jul: 7, julio: 7,
  ago: 8, agosto: 8,
  sep: 9, sept: 9, set: 9, septiembre: 9, setiembre: 9,
  oct: 10, octubre: 10,
  nov: 11, noviembre: 11,
  dic: 12, diciembre: 12,
};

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
  if (/^[1-9]\d{0,2}(?:\.\d{3})+,\d+$/.test(decimal)) {
    decimal = decimal.replace(/\./g, '').replace(',', '.');
  } else if (/^[1-9]\d{0,2}(?:,\d{3})+\.\d+$/.test(decimal)) {
    decimal = decimal.replace(/,/g, '');
  } else if (/^[1-9]\d{0,2}(?:\.\d{3}){2,}$/.test(decimal)) {
    decimal = decimal.replace(/\./g, '');
  } else if (/^[1-9]\d{0,2}(?:,\d{3}){2,}$/.test(decimal)) {
    decimal = decimal.replace(/,/g, '');
  } else {
    decimal = decimal.replace(',', '.');
  }
  return /^\d+(?:\.\d+)?$/.test(decimal) && Number.isFinite(Number(decimal))
    ? String(Number(decimal)) : null;
}

function expandYear(rawYear) {
  const num = Number(rawYear);
  if (rawYear.length === 2) return num >= 70 ? 1900 + num : 2000 + num;
  return num;
}

function buildIsoDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const iso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(iso) ? iso : null;
}

function date(value) {
  if (!value) return null;
  const raw = String(value).trim();

  const yearFirst = raw.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (yearFirst) {
    return buildIsoDate(Number(yearFirst[1]), Number(yearFirst[2]), Number(yearFirst[3]));
  }

  const slashOrDash = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/);
  if (slashOrDash) {
    const first = Number(slashOrDash[1]);
    const second = Number(slashOrDash[2]);
    const year = expandYear(slashOrDash[3]);
    if (first >= 1 && first <= 12 && second >= 13 && second <= 31) {
      return buildIsoDate(year, first, second);
    }
    return buildIsoDate(year, second, first);
  }

  const normalized = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const spanishText = normalized.match(/^(\d{1,2})(?:\s+de\s+|\s+|-)([a-z]+)\.?(?:\s+(?:de|del)\s+|\s+|-)(\d{2}|\d{4})$/);
  if (spanishText) {
    const month = SPANISH_MONTHS[spanishText[2]];
    if (!month) return null;
    return buildIsoDate(expandYear(spanishText[3]), month, Number(spanishText[1]));
  }

  return null;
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
  const prefix = id?.match(/^([VEJGCP])(?=[-\s.]|\d)/i)?.[1].toUpperCase();
  fields.tipoDocPropietario = type === 'RIF' ? (prefix || null)
    : (/^[VEJGCP]$/.test(type) ? type : (aliases[type] || prefix || null));
  const keepAlphanumeric = fields.tipoDocPropietario === 'P' ||
    (fields.tipoDocPropietario === null && Boolean(id && /[A-Za-z]/.test(id)));
  fields.identificacionPropietario = keepAlphanumeric
    ? (id?.toUpperCase().replace(fields.tipoDocPropietario === 'P' ? /^P[-\s.]+/ : /^$/, '').replace(/[^A-Z0-9]/g, '') || null)
    : (id?.replace(/\D/g, '') || null);
  return fields;
}

function hasMinimumNauticalFields(docType, fields) {
  const nautical = normalizeNauticalFields(fields);
  if (docType === 'embarcacion' || docType === 'renave') {
    return Boolean(nautical.matricula || nautical.nombreEmbarcacion);
  }
  if (docType === 'navegabilidad') {
    if (nautical.matricula || nautical.nombreEmbarcacion) return true;
    const hasSecondaryNautical = Boolean(
      nautical.areaNavegacion || nautical.tipoEmbarcacion ||
      nautical.arqueoBruto || nautical.arqueoNeto || nautical.puertoBase,
    );
    return Boolean(nautical.fechaVencimiento && hasSecondaryNautical);
  }
  return false;
}

module.exports = { labels, fieldNames, normalizeNauticalFields, hasMinimumNauticalFields };

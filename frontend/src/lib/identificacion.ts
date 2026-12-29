import type { DocType, DocumentState } from '../types';
import { EMBARCACIONES_SUPPORT_DOCS } from './embarcaciones';
import { isCedulaOcrSlot } from './ocr-engine-doc';

/** Comprueba si un valor es nulo o equivalente textual ("null", "N/A", etc.). */
export function isNullishOcrValue(value: unknown): boolean {
  if (value == null) return true;
  const s = String(value).trim();
  if (!s) return true;
  const u = s.toUpperCase();
  return (
    u === 'NULL' ||
    u === 'UNDEFINED' ||
    u === 'N/A' ||
    u === 'NA' ||
    u === 'NONE' ||
    u === 'ND' ||
    u === 'N/D' ||
    u === '—' ||
    u === '-'
  );
}

/** Retorna el string sanitizado o undefined si es nulo / nullish. */
export function sanitizeOcrString(value: unknown): string | undefined {
  if (isNullishOcrValue(value)) return undefined;
  return String(value).trim();
}

/** Normaliza número de cédula/RIF: solo dígitos (sin V-, puntos ni espacios). */
export function normalizeIdentificacionDigits(raw?: string | null): string {
  if (isNullishOcrValue(raw)) return '';
  return String(raw ?? '').replace(/\D/g, '');
}

/**
 * Número de documento según tipo: pasaporte (P) conserva letras y dígitos (ej. EM2849387);
 * cédula / RIF → solo dígitos.
 */
export function normalizeIdentificacionDoc(raw?: string | null, tipoDoc?: string | null): string {
  if (isNullishOcrValue(raw)) return '';
  if (String(tipoDoc ?? '').trim().toUpperCase() === 'P') {
    return String(raw ?? '').toUpperCase().replace(/^P[-s]+/, '').replace(/[^A-Z0-9]/g, '');
  }
  return normalizeIdentificacionDigits(raw);
}

/** Inferir V/E/J/P desde prefijo en texto OCR (ej. "V-12.345.678"). */
export function inferTipoDocFromRaw(raw?: string | null): string | null {
  if (isNullishOcrValue(raw)) return null;
  const m = String(raw ?? '').trim().toUpperCase().match(/^([VEJGP])[-\s.]*\d/);
  if (!m) return null;
  const t = m[1];
  if (t === 'G') return 'J'; // Backend lo trata como J
  return t;
}

/** Etiqueta V-12345678 solo si hay al menos 6 dígitos. */
export function formatDocumentoLabel(
  identificacion?: string | null,
  tipoDoc?: string | null,
): string {
  const rawTipo = sanitizeOcrString(tipoDoc);
  const digits = normalizeIdentificacionDoc(identificacion, rawTipo);
  if (digits.length < (rawTipo?.toUpperCase() === 'P' ? 5 : 6)) return '';
  const tipo = (rawTipo ?? 'V').toUpperCase() || 'V';
  return `${tipo}-${digits}`;
}

/**
 * Valida si los datos extraídos de una Cédula o RIF contienen los datos mínimos
 * requeridos (identificación y nombre/razón social) y no son valores nulos.
 */
export function validateCedulaOcr(
  ocr?: Record<string, unknown> | null,
  opts?: { minDigits?: number; allowJuridica?: boolean },
): {
  valid: boolean;
  hasId: boolean;
  hasName: boolean;
  identificacion?: string;
  nombre?: string;
  apellido?: string;
} {
  if (!ocr || typeof ocr !== 'object') {
    return { valid: false, hasId: false, hasName: false };
  }

  const minDigits = opts?.minDigits ?? 4;
  const allowJuridica = opts?.allowJuridica ?? true;
  const rawTipo = sanitizeOcrString(ocr.tipoDoc);
  const rawRif = sanitizeOcrString(ocr.rif);
  const rawId = sanitizeOcrString(
    allowJuridica ? (ocr.identificacion || ocr.rif || ocr.cedula) : (ocr.identificacion || ocr.cedula),
  );
  const inferred = inferTipoDocFromRaw(allowJuridica ? (rawRif || rawId) : (rawId || rawRif));
  const tipoUpper = String(rawTipo || inferred || '').toUpperCase();
  if (!allowJuridica && ['J', 'G', 'C'].includes(tipoUpper)) {
    return { valid: false, hasId: false, hasName: false };
  }

  const digits = normalizeIdentificacionDoc(rawId, rawTipo);
  const nombre = sanitizeOcrString(ocr.nombre);
  const apellido = sanitizeOcrString(ocr.apellido);
  const razonSocial = sanitizeOcrString(ocr.razonSocial);

  const hasId = Boolean(digits && digits.length >= minDigits);
  const hasName = allowJuridica ? Boolean(nombre || apellido || razonSocial) : Boolean(nombre || apellido);

  return {
    valid: hasId && hasName,
    hasId,
    hasName,
    identificacion: digits || undefined,
    nombre: nombre || (allowJuridica ? razonSocial : undefined) || undefined,
    apellido: apellido || undefined,
  };
}

export function isValidNauticalOcr(docType: DocType, ocr?: Record<string, unknown> | null): boolean {
  if (docType === 'embarcacion' || docType === 'renave') {
    return Boolean(sanitizeOcrString(ocr?.matricula) || sanitizeOcrString(ocr?.nombreEmbarcacion));
  }
  if (docType === 'navegabilidad') {
    return Boolean(sanitizeOcrString(ocr?.matricula) || sanitizeOcrString(ocr?.nombreEmbarcacion) ||
      sanitizeOcrString(ocr?.fechaVencimiento) || sanitizeOcrString(ocr?.areaNavegacion) ||
      sanitizeOcrString(ocr?.tipoEmbarcacion) || sanitizeOcrString(ocr?.arqueoBruto) ||
      sanitizeOcrString(ocr?.arqueoNeto) || sanitizeOcrString(ocr?.puertoBase));
  }
  return false;
}

/**
 * Verifica si un documento requerido está completado Y contiene datos OCR válidos
 * (es decir, no devolvió datos nulos / vacíos).
 */
export function isDocOcrDataValid(docType: DocType, docState?: DocumentState | null): boolean {
  if (!docState || docState.status !== 'done') return false;

  if ((EMBARCACIONES_SUPPORT_DOCS as readonly string[]).includes(docType)) {
    return Boolean(docState.file?.url);
  }

  const ocr = docState.ocr;
  if (!ocr || typeof ocr !== 'object') return false;

  if (docType === 'embarcacion' || docType === 'renave' || docType === 'navegabilidad') {
    return isValidNauticalOcr(docType, ocr as Record<string, unknown>);
  }

  if (docType === 'cedula_rep_legal') {
    return validateCedulaOcr(ocr as Record<string, unknown>, {
      minDigits: 6,
      allowJuridica: false,
    }).valid;
  }

  if (isCedulaOcrSlot(docType) || docType === 'rif') {
    return validateCedulaOcr(ocr as Record<string, unknown>).valid;
  }

  if (docType === 'certificado') {
    const placa = sanitizeOcrString(ocr.placa);
    return Boolean(placa && placa.length >= 3);
  }

  if (docType === 'licencia') {
    const numLic = sanitizeOcrString(ocr.numeroLicencia);
    const rawId = sanitizeOcrString(ocr.identificacion);
    const nombre = sanitizeOcrString(ocr.nombre || ocr.apellido);
    return Boolean(
      (numLic && numLic.length >= 3) ||
      (rawId && normalizeIdentificacionDigits(rawId).length >= 4) ||
      (nombre && nombre.length >= 2)
    );
  }

  if (docType === 'factura') {
    const nfactura = sanitizeOcrString(ocr.nfactura);
    return Boolean(nfactura && nfactura.length >= 1);
  }

  return true;
}

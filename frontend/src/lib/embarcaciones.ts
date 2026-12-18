import type { DocType } from '../types';
import { readSsoProductInfo } from './sso-metadata';

export const EMBARCACIONES_REQUIRED_DOCS: DocType[] = ['cedula', 'embarcacion', 'renave'];
export const EMBARCACIONES_OPTIONAL_DOCS: DocType[] = ['navegabilidad'];
export const EMBARCACIONES_SUPPORT_DOCS: readonly DocType[] = [
  'acta_constitutiva',
  'recibo_servicio',
  'referencia_bancaria',
  'declaracion_islr',
];

function isPersonaJuridicaCedulaOcr(
  ocr?: { tipoDoc?: string; rif?: string; identificacion?: string } | null,
): boolean {
  if (!ocr) return false;
  const tipo = String(ocr.tipoDoc ?? '').trim().toUpperCase();
  if (['J', 'G', 'C'].includes(tipo)) return true;
  if (['V', 'E', 'P'].includes(tipo)) return false;
  const raw = String(ocr.rif ?? ocr.identificacion ?? '').trim().toUpperCase();
  return /^[JGC](?:[-\s.]|\d)/.test(raw) || /^[JGC]$/.test(raw);
}

export function getEmbarcacionesStep1Docs(
  cedulaDoc?: {
    status?: string;
    ocr?: { tipoDoc?: string; rif?: string; identificacion?: string };
  } | null,
): { required: DocType[]; optional: DocType[] } {
  if (cedulaDoc?.status !== 'done') {
    return {
      required: [...EMBARCACIONES_REQUIRED_DOCS],
      optional: [...EMBARCACIONES_OPTIONAL_DOCS],
    };
  }
  if (isPersonaJuridicaCedulaOcr(cedulaDoc.ocr)) {
    return {
      required: ['cedula', 'acta_constitutiva', 'cedula_rep_legal', 'embarcacion', 'renave'],
      optional: [...EMBARCACIONES_OPTIONAL_DOCS],
    };
  }
  return {
    required: ['cedula', 'rif', 'embarcacion', 'renave'],
    optional: [...EMBARCACIONES_OPTIONAL_DOCS],
  };
}

export function isEmbarcacionesSession(metadataCanal?: Record<string, unknown> | null): boolean {
  const query = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search);
  const token = readSsoProductInfo(true);
  const code = String(metadataCanal?.cproducto ?? '').trim() || query.get('cproducto')?.trim();
  const form = String(metadataCanal?.xform ?? '').trim() || query.get('xform')?.trim();
  // Con un código explícito distinto, el token puede pertenecer a la emisión anterior.
  const sameProduct = !code || !token.cproducto || code.toUpperCase() === token.cproducto.toUpperCase();
  if (code?.toUpperCase() === 'EMB' || form?.toLowerCase().includes('embarcacion')) return true;
  if (code || form) return Boolean(code && !form && sameProduct && token.xform.toLowerCase().includes('embarcacion'));
  return token.cproducto.toUpperCase() === 'EMB' || token.xform.toLowerCase().includes('embarcacion');
}

import type { DocType } from '../types';
import { readSsoProductInfo } from './sso-metadata';

export const EMBARCACIONES_REQUIRED_DOCS: DocType[] = ['cedula', 'embarcacion', 'renave'];
export const EMBARCACIONES_OPTIONAL_DOCS: DocType[] = ['navegabilidad'];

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

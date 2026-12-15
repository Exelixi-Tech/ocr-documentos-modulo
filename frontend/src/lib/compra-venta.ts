/**
 * Documento de compra-venta de un vehículo usado (iTop R-095526).
 *
 * Cuando el certificado del vehículo sigue a nombre de quien vende, el cliente sube además el documento de
 * compra-venta. El comprador (a quien se le «da en venta pura y simple, perfecta e irrevocable») es quien se
 * propone como asegurado. Placa, serial de carrocería y serial de motor se comparan con el certificado:
 * si no coinciden solo se avisa, nunca se bloquea.
 */
import type { DocType, OcrResult, PersonData } from '../types';

/** Lectura OCR del documento de compra-venta (campos que devuelve el servidor). */
export interface CompraVentaOcr extends OcrResult {
  nombreComprador?: string | null;
  apellidoComprador?: string | null;
  identificacionComprador?: string | null;
  tipoDocComprador?: string | null;
  propietarioAnterior?: string | null;
  identificacionPropietarioAnterior?: string | null;
}

/** Máximo de fotos por documento (igual que el servidor del OCR). */
export const MAX_PAGINAS_COMPRA_VENTA = 8;

function digitos(v: unknown): string {
  return String(v ?? '').replace(/\D/g, '').replace(/^0+/, '');
}

function alfanumerico(v: unknown): string {
  const s = String(v ?? '').trim();
  if (!s || /^(null|undefined)$/i.test(s)) return '';
  return s.toUpperCase().replace(/[^0-9A-Z]/g, '');
}

/** Comprador según el documento de compra-venta, con la forma de una persona del flujo. */
export function compradorDesdeCompraVenta(cv?: OcrResult | null): Partial<PersonData> | null {
  const d = cv as CompraVentaOcr | null | undefined;
  const identificacion = String(d?.identificacionComprador ?? '').replace(/\D/g, '');
  if (!identificacion) return null;
  const tipo = String(d?.tipoDocComprador ?? '').trim().toUpperCase().charAt(0);
  return {
    identificacion,
    tipoDoc: ['V', 'E', 'J', 'P'].includes(tipo) ? tipo : 'V',
    nombre: String(d?.nombreComprador ?? '').trim(),
    apellido: String(d?.apellidoComprador ?? '').trim(),
    fechaNac: '',
  };
}

/** Misma persona (ignora ceros a la izquierda y el formato). */
export function mismaIdentificacionComprador(a?: string | null, b?: string | null): boolean {
  const x = digitos(a);
  const y = digitos(b);
  return !!x && x === y;
}

export interface AvisoCruceCompraVenta {
  campo: 'placa' | 'serial' | 'serialMotor';
  etiqueta: string;
  certificado: string;
  compraVenta: string;
}

const CAMPOS_CRUCE: { campo: AvisoCruceCompraVenta['campo']; etiqueta: string }[] = [
  { campo: 'placa', etiqueta: 'Placa' },
  { campo: 'serial', etiqueta: 'Serial de carrocería (NIV)' },
  { campo: 'serialMotor', etiqueta: 'Serial de motor' },
];

/**
 * Compara placa, serial de carrocería y serial de motor entre el certificado y el compra-venta.
 * Solo devuelve diferencias cuando el dato está en los dos documentos. Nunca bloquea.
 */
export function cruzarCompraVentaConCertificado(
  cert?: OcrResult | null,
  cv?: OcrResult | null,
): AvisoCruceCompraVenta[] {
  if (!cert || !cv) return [];
  const avisos: AvisoCruceCompraVenta[] = [];
  for (const { campo, etiqueta } of CAMPOS_CRUCE) {
    const a = alfanumerico(cert[campo]);
    const b = alfanumerico(cv[campo]);
    if (a && b && a !== b) avisos.push({ campo, etiqueta, certificado: a, compraVenta: b });
  }
  return avisos;
}

/** Texto corto para el aviso: «Placa: AB123CD en el certificado y AB123CE en el compra-venta». */
export function textoAvisosCruce(avisos: AvisoCruceCompraVenta[]): string {
  return avisos
    .map((a) => `${a.etiqueta}: ${a.certificado} en el certificado y ${a.compraVenta} en el compra-venta`)
    .join('. ');
}

/**
 * Agrega el compra-venta como documento opcional en los productos con vehículo que piden el certificado.
 * El documento solo se usa cuando el certificado sigue a nombre del propietario anterior.
 */
export function agregarCompraVentaOpcional(
  requiredDocs: DocType[],
  optionalDocs: DocType[],
  hasVehicle: boolean,
): DocType[] {
  const conCertificado = requiredDocs.includes('certificado') || optionalDocs.includes('certificado');
  if (!hasVehicle || !conCertificado) return optionalDocs;
  if (requiredDocs.includes('compra_venta') || optionalDocs.includes('compra_venta')) return optionalDocs;
  return [...optionalDocs, 'compra_venta'];
}

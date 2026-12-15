import type { OcrResult, PersonData } from '../types';
import { extractTomadorFromCertificado } from './carnet-propietario';
import { compradorDesdeCompraVenta, mismaIdentificacionComprador } from './compra-venta';
import { normalizeIdentificacionDigits } from './identificacion';
import { extractPersonFromOcr } from './ocr-person';

function resolveCarnetId(cert?: OcrResult | null): string {
  if (!cert) return '';
  return normalizeIdentificacionDigits(
    cert.identificacion
    || cert.identificacionPropietario
    || cert.propietarioIdentificacion,
  );
}

function normalizePersonName(nombre?: string, apellido?: string): string {
  return `${nombre ?? ''} ${apellido ?? ''}`
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export interface OcrPersonRolesResult {
  sameInsured: boolean;
  titularFromCarnet: boolean;
  /** El asegurado sale del documento de compra-venta (comprador ≠ tomador). */
  titularFromCompraVenta?: boolean;
  asegurado?: Partial<PersonData>;
  hasDriver: boolean;
  conductor?: Partial<PersonData>;
}

/**
 * Titular del carnet + conductor habitual según discrepancias OCR (RCV).
 * Con documento de compra-venta (iTop R-095526) el titular es el comprador, no el dueño del certificado
 * (que sigue a nombre de quien vende): si el comprador es la persona de la cédula, tomador = asegurado.
 */
export function resolveOcrPersonRoles(
  cedula?: OcrResult | null,
  certificado?: OcrResult | null,
  licencia?: OcrResult | null,
  compraVenta?: OcrResult | null,
): OcrPersonRolesResult {
  const cedulaId = normalizeIdentificacionDigits(cedula?.identificacion || cedula?.rif);
  const comprador = compradorDesdeCompraVenta(compraVenta);
  const carnetId = comprador ? '' : resolveCarnetId(certificado);
  const licenciaId = normalizeIdentificacionDigits(licencia?.identificacion);

  let sameInsured = true;
  let titularFromCarnet = false;
  let titularFromCompraVenta = false;
  let asegurado: Partial<PersonData> | undefined;

  const hayDiscrepanciaCarnet = !!cedulaId && !!carnetId && cedulaId !== carnetId;
  if (comprador) {
    if (cedulaId && !mismaIdentificacionComprador(cedulaId, comprador.identificacion)) {
      sameInsured = false;
      titularFromCompraVenta = true;
      asegurado = comprador;
    }
  } else if (hayDiscrepanciaCarnet && certificado) {
    const titularCarnet = extractTomadorFromCertificado(certificado);
    sameInsured = false;
    titularFromCarnet = true;
    asegurado = {
      identificacion: titularCarnet?.identificacion ?? carnetId,
      tipoDoc: titularCarnet?.tipoDoc ?? 'V',
      nombre: titularCarnet?.nombre ?? '',
      apellido: titularCarnet?.apellido ?? '',
      fechaNac: '',
    };
  }

  const fromLicencia = extractPersonFromOcr(licencia);
  const cedulaName = normalizePersonName(cedula?.nombre || cedula?.razonSocial, cedula?.apellido);
  // Con compra-venta, el «dueño» del vehículo para comparar la licencia es el comprador.
  const titularCarnet = comprador ?? (certificado ? extractTomadorFromCertificado(certificado) : null);
  const carnetName = titularCarnet
    ? normalizePersonName(titularCarnet.nombre, titularCarnet.apellido)
    : '';
  const duenoId = comprador ? normalizeIdentificacionDigits(comprador.identificacion) : carnetId;
  const licenciaName = normalizePersonName(licencia?.nombre, licencia?.apellido);

  const idDistinta =
    !!licenciaId
    && (!cedulaId || licenciaId !== cedulaId)
    && (!duenoId || licenciaId !== duenoId);

  const nombreDistinto =
    !licenciaId
    && !!licenciaName
    && (!cedulaName || licenciaName !== cedulaName)
    && (!carnetName || licenciaName !== carnetName);

  if (fromLicencia && (idDistinta || nombreDistinto)) {
    return {
      sameInsured,
      titularFromCarnet,
      titularFromCompraVenta,
      asegurado,
      hasDriver: true,
      conductor: fromLicencia,
    };
  }

  return { sameInsured, titularFromCarnet, titularFromCompraVenta, asegurado, hasDriver: false };
}

import axios, { AxiosError } from 'axios';
import type { DocType, OcrResult, DocumentFile } from '../types';
import { toOcrEngineDocType } from './ocr-engine-doc';
import { moduleApiBase, resolveUploadFileUrl } from './app-base';

const api = axios.create({ baseURL: moduleApiBase() });

// Inyecta el nexus_token (multi-tenant) en cada request al backend del módulo.
import { attachNexusTokenAxios } from './nexus-token-client';

const NEXUS_TOKEN_KEY = 'nexus_access_token_ocr';
attachNexusTokenAxios(api, NEXUS_TOKEN_KEY);

/** Vista previa local (blob) por id de archivo subido: no depende de /files ni de firmas. */
const vistasLocales = new Map<string, string>();
export function getVistaLocal(id: string | undefined | null): string | undefined {
  return id ? vistasLocales.get(id) : undefined;
}

export interface UploadResponse {
  success: boolean;
  message: string;
  docType: DocType;
  file: DocumentFile;
  /** URL firmada temporal (opcional); file.url sigue siendo la ruta canónica sin firma. */
  viewUrl?: string;
  ocr: OcrResult;
  ocrProvider?: string;
  /** SHA-256 del archivo (Circular SAA-02-1079-2026). */
  hash?: string;
  /**
   * Legacy: el API actual responde 503 `OCR_PROVIDER_FAILED` si Gemini cae.
   * Si llegara un 200 con esta bandera, el slot debe quedar en error (rojo).
   */
  ocrFailed?: boolean;
  ocrError?: string;
  /** Certificado vehicular colombiano/binacional — cédula y licencia opcionales. */
  carnetBinacional?: boolean;
}

/**
 * Error que se lanza cuando el documento subido no coincide
 * con el tipo esperado por el slot (validacion del header por OCR).
 */
export class PlanVehicleMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanVehicleMismatchError';
  }
}

/** Factura sin ítem de La Mundial (tarjeta/póliza): no sirve para activar. */
export class FacturaInvalidaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FacturaInvalidaError';
  }
}

export class DocTypeMismatchError extends Error {
  expected: DocType;
  detected: string;
  expectedLabel: string;
  detectedLabel: string;

  constructor(payload: {
    message: string;
    expected: DocType;
    detected: string;
    expectedLabel: string;
    detectedLabel: string;
  }) {
    super(payload.message);
    this.name = 'DocTypeMismatchError';
    this.expected = payload.expected;
    this.detected = payload.detected;
    this.expectedLabel = payload.expectedLabel;
    this.detectedLabel = payload.detectedLabel;
  }
}

/**
 * Uploads a document to the server with upload progress reporting.
 */
export async function uploadDocument(
  /** Varias fotos solo en el documento de compra-venta: el servidor las une en un PDF. */
  file: File | File[],
  docType: DocType,
  onProgress: (pct: number) => void,
  extras?: {
    cedulaTitular?: string;
    empresaNombre?: string;
    tarjetaCplan?: string | null;
    tarjetaCproducto?: string | null;
    tarjetaNombreProducto?: string | null;
    /** Producto acepta RIF de empresa en el slot de cédula (patrimoniales). */
    aceptaRif?: boolean;
    /** Slot de persona natural (titular/beneficiario de personas): rechaza RIF J/G/C. */
    rifSoloNatural?: boolean;
  },
): Promise<UploadResponse> {
  const form = new FormData();
  for (const f of Array.isArray(file) ? file : [file]) form.append('file', f);
  form.append('docType', toOcrEngineDocType(docType));
  const cedula = String(extras?.cedulaTitular || '').replace(/\D/g, '');
  if (cedula) form.append('cedulaTitular', cedula);
  if (extras?.empresaNombre) form.append('empresaNombre', extras.empresaNombre);
  if (extras?.tarjetaCplan) form.append('tarjetaCplan', extras.tarjetaCplan);
  if (extras?.tarjetaCproducto) form.append('tarjetaCproducto', extras.tarjetaCproducto);
  if (extras?.tarjetaNombreProducto) form.append('tarjetaNombreProducto', extras.tarjetaNombreProducto);
  if (extras?.aceptaRif) form.append('aceptaRif', '1');
  if (extras?.rifSoloNatural) form.append('rifSoloNatural', '1');

  try {
    const response = await api.post<UploadResponse>('/documents/upload', form, {
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress: (e) => {
        if (e.total) {
          onProgress(Math.round((e.loaded / e.total) * 100));
        }
      },
    });

    const data = response.data;
    if (data.file?.url) {
      data.file = { ...data.file, url: resolveUploadFileUrl(data.file.url) };
    }
    // Varias fotos (compra-venta) se unen en un PDF en el servidor: la vista local de una foto no sirve.
    if (data.file?.id && !Array.isArray(file) && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const previa = vistasLocales.get(data.file.id);
      if (previa) URL.revokeObjectURL(previa);
      vistasLocales.set(data.file.id, URL.createObjectURL(file));
    }
    return data;
  } catch (err) {
    const axErr = err as AxiosError<{
      code?: string;
      message?: string;
      expected?: DocType;
      detected?: string;
      expectedLabel?: string;
      detectedLabel?: string;
    }>;

    const data = axErr.response?.data;
    if (axErr.response?.status === 422 && data?.code === 'DOC_TYPE_MISMATCH') {
      throw new DocTypeMismatchError({
        message: data.message ?? 'El documento no coincide con el tipo solicitado.',
        expected: (data.expected ?? docType) as DocType,
        detected: data.detected ?? 'desconocido',
        expectedLabel: data.expectedLabel ?? String(docType),
        detectedLabel: data.detectedLabel ?? 'documento no reconocido',
      });
    }

    if (axErr.response?.status === 422 && data?.code === 'PLAN_VEHICLE_MISMATCH') {
      throw new PlanVehicleMismatchError(data.message ?? 'El carnet no corresponde al plan de la tarjeta.');
    }

    if (axErr.response?.status === 422 && data?.code === 'FACTURA_SIN_ITEM_LA_MUNDIAL') {
      throw new FacturaInvalidaError(data.message ?? 'La factura no incluye un producto de La Mundial.');
    }

    throw err;
  }
}

// ──────────────────────────────────────────────────────────────────────
//  Polizas — integracion La Mundial (cotizar + emitir)
// ──────────────────────────────────────────────────────────────────────

/**
 * Payload del endpoint /api/policies/emit. El backend recibe el `state`
 * COMPLETO del wizard (tomador, vehicle, asegurado, ...) y orquesta
 * cotizacion + emision contra La Mundial. Asi NO hay que duplicar
 * mapeos en el cliente.
 */
export interface EmitPolicyPayload {
  state: unknown;
  plan?: 'RCVBAS' | 'RUSPAT';
  frecuencia?: 'A' | 'S' | 'M' | 'T' | 'C';
}

export interface PolicyQuote {
  mprima: number;
  mprimaext: number;
  ptasa: number;
}

export interface EmittedPolicy {
  /** Alias compat con front antiguo. Igual a `cnpoliza`. */
  number: string;
  /** Numero oficial de poliza La Mundial (ej. "18-1-0000048127"). */
  cnpoliza: string;
  /** Numero de recibo La Mundial (ej. "18-100143232"). */
  cnrecibo: string;
  /** URL al PDF emitido por La Mundial. Vacia en modo legacy/mock. */
  urlpoliza: string;
  /** Numero de cuota (1 = primera cuota / pago anual). */
  ncuota?: number;
  /** Identificador interno de control (no es el numero de poliza). */
  internalPolicyId: string;
  /** ISO timestamp de emision. */
  emittedAt: string;
  /** Cotizacion usada para emitir (mprima en VES, mprimaext en USD, ptasa Bs/USD). */
  quote?: PolicyQuote;
  /** Metadata adicional (etiquetas de catalogo, fallback flags, etc.). */
  metadata?: Record<string, unknown>;
}

export interface EmitPolicyResponse {
  success: boolean;
  message?: string;
  policy: EmittedPolicy;
}

/**
 * Error tipado para fallos conocidos al emitir poliza.
 * `code` viene del backend y permite UX especifica (placa duplicada,
 * apikey invalida, SP desactualizado, etc.).
 */
export class PolicyEmitError extends Error {
  code: string;
  httpStatus?: number;
  details?: string[];
  internalPolicyId?: string;
  stage?: string;

  constructor(payload: {
    code: string;
    message: string;
    httpStatus?: number;
    details?: string[];
    internalPolicyId?: string;
    stage?: string;
  }) {
    super(payload.message);
    this.name = 'PolicyEmitError';
    this.code = payload.code;
    this.httpStatus = payload.httpStatus;
    this.details = payload.details;
    this.internalPolicyId = payload.internalPolicyId;
    this.stage = payload.stage;
  }
}

export async function emitPolicy(payload: EmitPolicyPayload): Promise<EmitPolicyResponse> {
  const cleanPayload = JSON.parse(JSON.stringify(payload));
  if (cleanPayload.state) {
    const s = cleanPayload.state;
    if (s.hasBeneficiary === false) delete s.beneficiario;
    if (s.differentPayer === false) delete s.pagador;
    if (s.hasDriver === false) delete s.conductor;
    // Si el asegurado es el mismo tomador, no enviamos el objeto asegurado vacío
    if (s.sameInsured === true && !s.titularFromCarnet) delete s.asegurado;
  }

  try {
    const response = await api.post<EmitPolicyResponse>('/policies/emit', cleanPayload);
    return response.data;
  } catch (err) {
    const axErr = err as AxiosError<{
      success?: boolean;
      code?: string;
      message?: string;
      details?: string[];
      internalPolicyId?: string;
      stage?: string;
    }>;
    const data = axErr.response?.data;
    if (data && (data.code || data.message)) {
      throw new PolicyEmitError({
        code: data.code ?? 'POLICY_ERROR',
        message: data.message ?? 'Error emitiendo la poliza.',
        httpStatus: axErr.response?.status,
        details: data.details,
        internalPolicyId: data.internalPolicyId,
        stage: data.stage,
      });
    }
    throw err;
  }
}

export interface QuotePolicyPayload {
  state: unknown;
  plan?: 'RCVBAS' | 'RUSPAT';
}

export interface QuotePolicyResponse {
  success: boolean;
  mprima: number;
  mprimaext: number;
  ptasa: number;
  metadata?: Record<string, unknown>;
}

export async function quotePolicy(payload: QuotePolicyPayload): Promise<QuotePolicyResponse> {
  const response = await api.post<QuotePolicyResponse>('/policies/quote', payload);
  return response.data;
}

// ──────────────────────────────────────────────────────────────────────────
//  Meritop — Verificación de Pago Móvil
// ──────────────────────────────────────────────────────────────────────────

export interface VerifyMobilePaymentPayload {
  /** Teléfono de origen: 04XXXXXXXXX */
  sourcePhoneNumber: string;
  /** Código de banco de 4 dígitos (ej. "0172" para Bancamiga) */
  bankCode: string;
  /** Monto en Bs (decimal) */
  amount: number;
  /** Fecha y hora del pago en ISO 8601 (ej. "2025-12-02T13:30:00") */
  paidOn: string;
}

export interface VerifyMobilePaymentResponse {
  success: boolean;
  isVerified: boolean;
  reference: string | null;
  verifiedAmount: number | null;
  verifiedOn: string | null;
  message: string;
  code: string;
}

export class MobilePaymentVerifyError extends Error {
  code: string;
  baCode?: string | null;
  baMessage?: string | null;
  httpStatus?: number;

  constructor(payload: {
    message: string;
    code: string;
    baCode?: string | null;
    baMessage?: string | null;
    httpStatus?: number;
  }) {
    super(payload.message);
    this.name = 'MobilePaymentVerifyError';
    this.code = payload.code;
    this.baCode = payload.baCode;
    this.baMessage = payload.baMessage;
    this.httpStatus = payload.httpStatus;
  }
}

export async function verifyMobilePayment(
  payload: VerifyMobilePaymentPayload
): Promise<VerifyMobilePaymentResponse> {
  try {
    const res = await api.post<VerifyMobilePaymentResponse>(
      '/payments/verify-mobile',
      payload
    );
    return res.data;
  } catch (err) {
    const axErr = err as AxiosError<{
      code?: string;
      message?: string;
      baCode?: string | null;
      baMessage?: string | null;
    }>;
    const data   = axErr.response?.data;
    const status = axErr.response?.status;
    throw new MobilePaymentVerifyError({
      message   : data?.message ?? axErr.message ?? 'Error verificando el pago.',
      code      : data?.code    ?? 'MERITOP_ERROR',
      baCode    : data?.baCode,
      baMessage : data?.baMessage,
      httpStatus: status,
    });
  }
}

// ── SyPago — Débito OTP ───────────────────────────────────────────────────

export interface SypagoOtpRequestPayload {
  documentType   : string;
  documentNumber : string;
  debtorBankCode : string;
  debtorPhone    : string;
  amount         : number;
}

export interface SypagoOtpConfirmPayload {
  documentType   : string;
  documentNumber : string;
  debtorBankCode : string;
  debtorPhone    : string;
  debtorName     : string;
  amount         : number;
  otp            : string;
  concept?       : string;
}

export interface SypagoOtpConfirmResponse {
  success          : boolean;
  transaction_id   : string;
  operation_secret : string;
  mock?            : boolean;
}

export interface SypagoTransactionStatus {
  success        : boolean;
  transaction_id : string;
  status         : string;
  mock?          : boolean;
  [key: string]  : unknown;
}

export class SypagoError extends Error {
  code       : string;
  sypagoCode?: string | null;
  httpStatus?: number;

  constructor(payload: { message: string; code: string; sypagoCode?: string | null; httpStatus?: number }) {
    super(payload.message);
    this.name       = 'SypagoError';
    this.code       = payload.code;
    this.sypagoCode = payload.sypagoCode;
    this.httpStatus = payload.httpStatus;
  }
}

function _throwSypago(err: unknown): never {
  const axErr = err as AxiosError<{ code?: string; message?: string; sypagoCode?: string | null }>;
  const data   = axErr.response?.data;
  const status = axErr.response?.status;
  throw new SypagoError({
    message   : data?.message ?? (axErr as Error).message ?? 'Error con SyPago.',
    code      : data?.code    ?? 'SYPAGO_ERROR',
    sypagoCode: data?.sypagoCode ?? null,
    httpStatus: status,
  });
}

/** Paso 1: solicita que el banco del cliente envíe una OTP */
export async function sypagoRequestOtp(
  payload: SypagoOtpRequestPayload
): Promise<{ success: boolean; message: string; mock?: boolean }> {
  try {
    const res = await api.post('/payments/otp/request', payload);
    return res.data;
  } catch (err) {
    _throwSypago(err);
  }
}

/** Paso 2: envía OTP + datos y ejecuta el débito */
export async function sypagoConfirmOtp(
  payload: SypagoOtpConfirmPayload
): Promise<SypagoOtpConfirmResponse> {
  try {
    const res = await api.post<SypagoOtpConfirmResponse>('/payments/otp/confirm', payload);
    return res.data;
  } catch (err) {
    _throwSypago(err);
  }
}

/** Consulta el estado de una transacción por ID */
export async function sypagoGetStatus(transactionId: string): Promise<SypagoTransactionStatus> {
  try {
    const res = await api.get<SypagoTransactionStatus>(`/payments/otp/status/${transactionId}`);
    return res.data;
  } catch (err) {
    _throwSypago(err);
  }
}

// ── Catálogo INMA ──────────────────────────────────────────────────────────

export interface InmaMarca   { cmarca: string; xmarca: string; }
export interface InmaModelo  { cmodelo: string; xmodelo: string; }
export interface InmaVersion {
  cversion: string;
  xversion: string;
  /** Uso tarifario INMA — se matchea con CategoriaUso.ccategoria_uso */
  ccategotr?: number | string;
  ctipo?: number | string;
  npasajero?: number;
  xtipo?: string;
}
export interface CategoriaUso { ccategoria_uso: number; xcategoria_uso: string; }

export interface ResolverResult {
  success: boolean;
  fallback?: boolean;
  cmarca?: string;
  xmarca?: string;
  cmodelo?: string;
  xmodelo?: string;
  versiones?: InmaVersion[];
  message?: string;
}

export const catalogoApi = {
  anios: () =>
    api.get<{ success: boolean; min: number; max: number }>('/catalogo/anios'),
  marcas: (fano: number) =>
    api.get<{ success: boolean; data: InmaMarca[] }>(`/catalogo/marcas?fano=${fano}`),
  modelos: (fano: number, cmarca: string) =>
    api.get<{ success: boolean; data: InmaModelo[] }>(`/catalogo/modelos?fano=${fano}&cmarca=${cmarca}`),
  versiones: (fano: number, cmarca: string, cmodelo: string) =>
    api.get<{ success: boolean; data: InmaVersion[] }>(`/catalogo/versiones?fano=${fano}&cmarca=${cmarca}&cmodelo=${cmodelo}`),
  /** Categorías de uso aplicables a la versión (depende de la versión seleccionada). */
  categoriasUso: (fano: number, cmarca: string, cmodelo: string, cversion: string) =>
    api.get<{ success: boolean; data: CategoriaUso[] }>(
      `/catalogo/categorias-uso?fano=${fano}&cmarca=${cmarca}&cmodelo=${cmodelo}&cversion=${cversion}`,
    ),
  /** Resuelve texto libre (de OCR) → cmarca + cmodelo + versiones en una sola llamada */
  resolver: (fano: number, marca: string, modelo: string) =>
    api.get<ResolverResult>(`/catalogo/resolver?fano=${fano}&marca=${encodeURIComponent(marca)}&modelo=${encodeURIComponent(modelo)}`),
};

// ──────────────────────────────────────────────────────────────────────
//  Catálogos de La Mundial — Estados, Ciudades y Listas (valrep)
// ──────────────────────────────────────────────────────────────────────

export interface CatalogItem {
  code: number | string;
  label: string;
}

/** Caché en módulo — persiste durante la sesión, evita re-fetches */
const _valrepCache: Record<string, CatalogItem[]> = {};

async function _fetchValrep(path: string): Promise<CatalogItem[]> {
  if (_valrepCache[path]) return _valrepCache[path];
  const { data } = await api.get<{ ok: boolean; items: CatalogItem[] }>(path);
  const items = data?.items ?? [];
  _valrepCache[path] = items;
  return items;
}

/** Lista de estados venezolanos con código La Mundial */
export function getEstados(): Promise<CatalogItem[]> {
  return _fetchValrep('/valrep/state');
}

/**
 * Ciudades del estado indicado (cestado = código numérico La Mundial).
 * Si no se pasa cestado, devuelve todas las ciudades del país.
 * Cada estado se cachea por separado.
 */
export function getCiudades(cestado?: number | null): Promise<CatalogItem[]> {
  const path = cestado ? `/valrep/city?cestado=${cestado}` : '/valrep/city';
  return _fetchValrep(path);
}

/**
 * Lista genérica de La Mundial.
 * @param domain  SEXO | EDOCIVIL | PARENTESCOS | FRECUENCIAS | MATIPCANAL
 */
export function getValrepList(domain: string): Promise<CatalogItem[]> {
  return _fetchValrep(`/valrep/list/${domain.toUpperCase()}`);
}

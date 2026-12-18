import { getEmbarcacionesStep1Docs, isEmbarcacionesSession } from '../../lib/embarcaciones';
import { useEffect, useRef, useState } from 'react';
import {
  Upload, CheckCircle2, AlertCircle, RotateCcw, Eye,
  IdCard, Car, FileText, Building2, Sparkles, ScanLine,
  MousePointerClick, Camera, Images, Handshake, Plus, X,
} from 'lucide-react';
import { useWizardStore } from '../../store/wizardStore';
import { uploadDocument, DocTypeMismatchError, PlanVehicleMismatchError, FacturaInvalidaError } from '../../lib/api';
import { validateBill } from '../activacion-tarjeta/api';
import { appendFacturaIfNeeded } from '../activacion-tarjeta/docs';
import {
  normalizeNfactura,
  resolveTipoPlacaForTarjetaFlow,
  shouldUseTarjetaPublicApi,
} from '../activacion-tarjeta/flow';
import { persistTarjetaMetadataCanal } from '../activacion-tarjeta/metadata';
import {
  resolveTarjetaPlanVehicleKind,
  validateCertificadoForTarjetaPlan,
} from '../activacion-tarjeta/plan-vehicle';
import { getProductConfig } from '../../lib/product';
import { aceptaRifEnCedula, labelConRif, rifSoloNaturalEnSlot } from '../../lib/rif-en-cedula';
import { isViajeroPersonas, resolvePersonasProductLabel } from '../../lib/personas-product-label';
import { matchCatalog } from '../../lib/matchCatalog';
import { useCatalogs } from '../../hooks/useCatalogs';
import {
  branchHasVehicle,
  resolveBuilderDocuments,
} from '../../lib/builder-catalog';
import {
  adjustDocsForBinacionalCarnet,
  isBinacionalCarnet,
  isExtranjeroCarnet,
  resolveTipoPlacaFromCert,
} from '../../lib/ocr-binacional';
import { extractTomadorFromCertificado } from '../../lib/carnet-propietario';
import { resolveOcrPersonRoles } from '../../lib/ocr-person-roles';
import {
  MAX_PAGINAS_COMPRA_VENTA,
  agregarCompraVentaOpcional,
  compradorDesdeCompraVenta,
  cruzarCompraVentaConCertificado,
  mismaIdentificacionComprador,
  textoAvisosCruce,
} from '../../lib/compra-venta';
import { useOcrOpcional } from '../../hooks/useOcrOpcional';
import { isCedulaOcrSlot } from '../../lib/ocr-engine-doc';
import { applyFuneralOcrCedulas } from '../../lib/funeral-ocr-apply';
import {
  formatDocumentoLabel,
  inferTipoDocFromRaw,
  normalizeIdentificacionDigits,
  normalizeIdentificacionDoc,
  sanitizeOcrString,
  validateCedulaOcr,
  isDocOcrDataValid,
  isValidNauticalOcr,
} from '../../lib/identificacion';
import { toast } from '../../store/toastStore';
import { Badge } from '../../components/ui/Badge';
import { CircularProgress } from '../../components/ui/CircularProgress';
import { AnimatedCounter } from '../../components/ui/AnimatedCounter';
import { DocumentPreviewModal } from '../../components/DocumentPreviewModal';
import type { DocType, DocumentFile } from '../../types';

interface DocConfig {
  type: DocType;
  label: string;
  description: string;
  Icon: React.ElementType;
  optional?: boolean;
  accent: string;
}

function MobileUploadActions({
  onCamera,
  onGallery,
  variant = 'idle',
}: {
  onCamera: () => void;
  onGallery: () => void;
  variant?: 'idle' | 'error';
}) {
  const btnBase =
    'min-h-[48px] w-full inline-flex items-center justify-center gap-2 px-4 py-3 rounded-xl text-sm font-bold touch-manipulation select-none active:scale-[0.98] transition-transform';

  return (
    <div
      className="sm:hidden px-4 pb-4 pt-2 border-t border-slate-100/80 bg-white/60"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="grid grid-cols-1 min-[380px]:grid-cols-2 gap-2.5 w-full">
        <button
          data-upload-btn
          type="button"
          onClick={onCamera}
          className={`${btnBase} bg-indigo-600 text-white shadow-[0_8px_20px_rgba(15,26,90,0.28)]`}
        >
          <Camera size={18} strokeWidth={2.2} />
          Tomar foto
        </button>
        <button
          data-upload-btn
          type="button"
          onClick={onGallery}
          className={`${btnBase} bg-white border-2 border-indigo-200 text-indigo-800 shadow-sm`}
        >
          <Images size={18} strokeWidth={2.2} />
          Elegir archivo
        </button>
      </div>
      <p className={`text-center text-[0.65rem] mt-2 leading-relaxed ${variant === 'error' ? 'text-rose-600' : 'text-slate-500'}`}>
        {variant === 'error'
          ? 'Selecciona otra imagen o PDF e inténtalo de nuevo.'
          : 'JPG · PNG · PDF · HEIC'}
      </p>
    </div>
  );
}

/** Inputs ocultos pero activables en iOS / WebView (display:none a veces rompe el picker). */
function HiddenFileInputs({
  inputRef,
  cameraRef,
  onPick,
  multiple = false,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>;
  cameraRef: React.RefObject<HTMLInputElement | null>;
  onPick: (files: File[]) => void;
  /** Permite elegir varias fotos a la vez (documento de varias páginas). */
  multiple?: boolean;
}) {
  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    if (files.length) onPick(files);
    e.target.value = '';
  };

  const hiddenInputClass =
    'absolute left-0 top-0 h-px w-px overflow-hidden opacity-0 -z-10';

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept="image/*,image/heic,image/heif,.pdf"
        multiple={multiple}
        className={hiddenInputClass}
        tabIndex={-1}
        aria-hidden
        onChange={handleChange}
      />
      <input
        ref={cameraRef}
        type="file"
        accept="image/*"
        capture="environment"
        className={hiddenInputClass}
        tabIndex={-1}
        aria-hidden
        onChange={handleChange}
      />
    </>
  );
}

const DOCS: DocConfig[] = [
  {
    type: 'cedula',
    label: 'Cédula del tomador',
    description: 'Quien paga la póliza',
    Icon: IdCard,
    accent: 'from-indigo-500 to-violet-500',
  },
  {
    type: 'cedula_titular',
    label: 'Cédula del titular',
    description: 'Persona asegurada',
    Icon: IdCard,
    accent: 'from-violet-500 to-fuchsia-500',
  },
  {
    type: 'cedula_beneficiario',
    label: 'Cédula del beneficiario',
    description: 'Opcional · quien recibe el beneficio',
    Icon: IdCard,
    accent: 'from-fuchsia-500 to-rose-500',
  },
  {
    type: 'licencia',
    label: 'Licencia de conducir',
    description: 'Conductor principal',
    Icon: Car,
    accent: 'from-violet-500 to-fuchsia-500',
  },
  {
    type: 'certificado',
    label: 'Carnet de circulación y/o título de propiedad',
    description: 'Documento vehicular INTT · carnet o título',
    Icon: FileText,
    accent: 'from-blue-500 to-indigo-500',
  },
  {
    type: 'embarcacion',
    label: 'Documento de Embarcación',
    description: 'Licencia o Patente de Navegación',
    Icon: FileText,
    accent: 'from-blue-500 to-indigo-500',
  },
  {
    type: 'renave',
    label: 'RENAVE / Documento de Propiedad',
    description: 'Certificado de Rematriculación o Registro Naval',
    Icon: FileText,
    accent: 'from-blue-500 to-indigo-500',
  },
  {
    type: 'navegabilidad',
    label: 'Certificado de Navegabilidad',
    description: 'Opcional',
    Icon: FileText,
    accent: 'from-blue-500 to-indigo-500',
  },
  {
    type: 'compra_venta',
    label: 'Documento de compra-venta',
    description: 'Opcional · si el certificado sigue a nombre del propietario anterior',
    Icon: Handshake,
    optional: true,
    accent: 'from-amber-500 to-orange-500',
  },
  {
    type: 'acta_constitutiva',
    label: 'Acta Constitutiva y Estatutos',
    description: 'Con sus modificaciones · PDF o imagen',
    Icon: FileText,
    accent: 'from-indigo-500 to-blue-500',
  },
  {
    type: 'cedula_rep_legal',
    label: 'C.I. del Representante Legal',
    description: 'Cédula vigente del representante',
    Icon: IdCard,
    accent: 'from-violet-500 to-indigo-500',
  },
  {
    type: 'pasaporte',
    label: 'Pasaporte',
    description: 'Alternativa a cédula (DDS)',
    Icon: IdCard,
    optional: true,
    accent: 'from-emerald-500 to-teal-500',
  },
  {
    type: 'rif',
    label: 'RIF',
    description: 'Opcional · empresas',
    Icon: Building2,
    optional: true,
    accent: 'from-slate-400 to-slate-500',
  },
  {
    type: 'factura',
    label: 'Factura fiscal',
    description: 'Ticket de farmacia · número FACTURA',
    Icon: FileText,
    accent: 'from-sky-500 to-blue-600',
  },
];

/** Orden visual: obligatorios del vehículo primero, factura tarjeta, opcionales al final. */
const DOC_DISPLAY_ORDER: DocType[] = [
  'cedula',
  'acta_constitutiva',
  'cedula_rep_legal',
  'embarcacion',
  'renave',
  'navegabilidad',
  'cedula_titular',
  'cedula_beneficiario',
  'licencia',
  'certificado',
  'compra_venta',
  'factura',
  'pasaporte',
  'rif',
];

const EMBARCACIONES_DOC_ORDER: DocType[] = [
  'cedula',
  'rif',
  'acta_constitutiva',
  'cedula_rep_legal',
  'embarcacion',
  'renave',
  'navegabilidad',
];

function sortDocConfigs(docs: DocConfig[], orderList: DocType[] = DOC_DISPLAY_ORDER): DocConfig[] {
  const order = new Map(orderList.map((type, index) => [type, index]));
  return [...docs].sort(
    (a, b) => (order.get(a.type) ?? 99) - (order.get(b.type) ?? 99),
  );
}

/** Grilla: documentos en fila según cantidad (4 en desktop, 5 si hay RIF). */
function resolveOcrDocGridClass(count: number): string {
  if (count <= 0) return '';
  if (count === 1) return 'grid grid-cols-1 gap-4 max-w-sm mx-auto';
  if (count === 2) return 'grid grid-cols-1 sm:grid-cols-2 gap-3 max-w-2xl mx-auto';
  if (count === 3) return 'grid grid-cols-1 sm:grid-cols-3 gap-3 max-w-5xl mx-auto';
  if (count === 4) return 'grid grid-cols-2 lg:grid-cols-4 gap-3 max-w-6xl mx-auto';
  return 'grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-3 max-w-[88rem] mx-auto';
}

function UploadDocCard({
  config,
  onOpenPreview,
  dense = false,
  hint,
}: {
  config: DocConfig;
  onOpenPreview: (file: DocumentFile, title: string) => void;
  dense?: boolean;
  /** Nota adicional bajo la descripción del documento. */
  hint?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  // Documento de compra-venta (iTop R-095526): varias fotos se juntan y se envían como un solo documento.
  const multiPagina = config.type === 'compra_venta';
  const [paginas, setPaginas] = useState<File[]>([]);

  const docState = useWizardStore((s) => s.documents[config.type]) || { status: config.optional ? 'idle' : 'idle', progress: 0 };
  const setDocState = useWizardStore((s) => s.setDocState);
  const setVehicle = useWizardStore((s) => s.setVehicle);
  const setTomador = useWizardStore((s) => s.setTomador);
  const setCarnetBinacionalMode = useWizardStore((s) => s.setCarnetBinacionalMode);

  const statusVariant = {
    idle: config.optional ? 'optional' : 'pending',
    uploading: 'uploading',
    processing: 'processing',
    done: 'done',
    error: 'error',
  } as const;

  const currentStatus = docState.status as keyof typeof statusVariant;

  const statusLabel = {
    idle: config.optional ? 'OPCIONAL' : 'PENDIENTE',
    uploading: 'SUBIENDO',
    processing: 'ANALIZANDO',
    done: 'PROCESADO',
    error: 'ERROR',
  };

  const isLoading = currentStatus === 'uploading' || currentStatus === 'processing';
  const isDone = currentStatus === 'done';
  const isClickable = currentStatus === 'idle' || currentStatus === 'error';
  const Icon = config.Icon;

  function handleCardClick(e: React.MouseEvent) {
    // En móvil los botones de cámara/galería manejan el click directamente.
    // Solo activar el input genérico si el click viene del área de la tarjeta
    // (no de uno de los botones), y si NO es un dispositivo táctil (desktop).
    if (!isClickable) return;
    const isTouchDevice = window.matchMedia('(hover: none)').matches;
    if (!isTouchDevice) {
      // Desktop: comportamiento original — abre el selector de archivos
      const target = e.target as HTMLElement;
      if (!target.closest('[data-upload-btn]')) {
        inputRef.current?.click();
      }
    }
  }

  function handleCardKey(e: React.KeyboardEvent) {
    if (!isClickable) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      inputRef.current?.click();
    }
  }

  /**
   * Prepara la imagen para OCR antes de subirla:
   * - Redimensiona al máximo 1600 px (suficiente para que Gemini lea texto)
   * - Convierte todo a JPEG calidad 82 % → documentos quedan ~200-500 KB
   * - HEIC/HEIF (iOS galería), PNG, WebP, Android JPEG → todos → JPEG
   * - PDFs pasan sin cambios
   *
   * Gemini OCR no necesita fotos de alta fidelidad; necesita texto legible.
   */
  async function prepareFile(raw: File): Promise<File> {
    if (raw.type === 'application/pdf') return raw;

    return new Promise((resolve) => {
      const MAX_PX  = 2560;   // el documento suele ocupar solo parte de la foto: el server lo recorta
      const QUALITY = 0.82;   // 82 % → texto nítido, tamaño mínimo

      const url = URL.createObjectURL(raw);
      const img = new Image();

      img.onload = () => {
        URL.revokeObjectURL(url);

        let { width, height } = img;

        // Solo escala si supera el máximo; nunca ampliar
        if (width > MAX_PX || height > MAX_PX) {
          if (width >= height) {
            height = Math.round((height * MAX_PX) / width);
            width  = MAX_PX;
          } else {
            width  = Math.round((width * MAX_PX) / height);
            height = MAX_PX;
          }
        }

        const canvas = document.createElement('canvas');
        canvas.width  = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) { resolve(raw); return; }

        // Fondo blanco para documentos con transparencia (PNG con fondo vacío)
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);

        canvas.toBlob(
          (blob) => {
            if (!blob) { resolve(raw); return; }
            const name = raw.name.replace(/\.[^.]+$/, '.jpg');
            resolve(new File([blob], name, { type: 'image/jpeg' }));
          },
          'image/jpeg',
          QUALITY,
        );
      };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(raw); };
      img.src = url;
    });
  }

  /** Archivos elegidos, fotografiados o arrastrados. En el compra-venta las fotos se acumulan como páginas. */
  function recibirArchivos(files: File[]) {
    if (!files.length) return;
    if (!multiPagina) {
      handleFile(files[0]);
      return;
    }
    const pdf = files.find((f) => f.type === 'application/pdf');
    if (pdf) {
      // Un PDF ya trae todas sus páginas.
      setPaginas([]);
      handleFile(pdf);
      return;
    }
    const todas = [...paginas, ...files];
    if (todas.length > MAX_PAGINAS_COMPRA_VENTA) {
      toast.warning('Demasiadas páginas', `Se tomarán las primeras ${MAX_PAGINAS_COMPRA_VENTA}.`, 5000);
    }
    setPaginas(todas.slice(0, MAX_PAGINAS_COMPRA_VENTA));
  }

  function analizarPaginas() {
    if (!paginas.length) return;
    const lote = paginas;
    setPaginas([]);
    handleFile(lote);
  }

  async function handleFile(raw: File | File[]) {
    setDocState(config.type, { status: 'uploading', progress: 0, error: undefined });
    const preparados = await Promise.all((Array.isArray(raw) ? raw : [raw]).map((f) => prepareFile(f)));
    const file = preparados.length === 1 ? preparados[0] : preparados;

    try {
      const wiz = useWizardStore.getState();
      const cedulaTitular = String(
        wiz.tomador?.identificacion
        || wiz.documents.cedula?.ocr?.identificacion
        || (['embarcacion', 'renave', 'navegabilidad', 'acta_constitutiva', 'cedula_rep_legal', 'recibo_servicio', 'referencia_bancaria', 'declaracion_islr'].includes(config.type) && wiz.documents.cedula?.ocr?.rif)
        || wiz.documents.cedula_titular?.ocr?.identificacion
        || '',
      ).replace(/\D/g, '');
      const tarjeta = wiz.tarjeta;
      const result = await uploadDocument(file, config.type, (pct) => {
        setDocState(config.type, { progress: pct });
      }, {
        cedulaTitular: cedulaTitular || undefined,
        tarjetaCplan: tarjeta?.cplan,
        tarjetaCproducto: tarjeta?.cproducto,
        tarjetaNombreProducto: tarjeta?.nombreProducto,
        aceptaRif: config.type === 'cedula_rep_legal' ? false : aceptaRifEnCedula(),
        rifSoloNatural: rifSoloNaturalEnSlot(config.type),
      });

      setDocState(config.type, { status: 'processing', progress: 100 });
      await new Promise((r) => setTimeout(r, 800));

      // Gemini caído / sin lectura: el slot queda en error (rojo), no en verde.
      if (result.ocrFailed) {
        toast.error(
          `No pudimos leer "${config.label}"`,
          'El servicio de lectura no respondió. Inténtalo de nuevo.',
          7000
        );
        setDocState(config.type, {
          status: 'error',
          progress: 0,
          error: 'No se pudo leer el documento. Inténtalo de nuevo.',
        });
        return;
      }

      // Validar si la cédula/RIF devolvió datos nulos o vacíos
      if (isCedulaOcrSlot(config.type) || config.type === 'rif' || config.type === 'cedula_rep_legal') {
        const check = validateCedulaOcr(
          result.ocr as Record<string, unknown> | undefined,
          config.type === 'cedula_rep_legal' ? { minDigits: 6, allowJuridica: false } : undefined,
        );
        if (!check.valid) {
          toast.error(
            `No pudimos leer los datos de "${config.label}"`,
            'Los datos del documento (cédula o nombre) vinieron vacíos o nulos. Por favor sube una imagen más nítida o legible.',
            7000,
          );
          setDocState(config.type, {
            status: 'error',
            progress: 0,
            error: 'No se detectaron datos válidos (cédula o nombre no legibles). Sube una imagen más clara.',
          });
          return;
        }
      }

      if (config.type === 'certificado') {
        const certOcr = (result.ocr || {}) as Record<string, unknown>;
        const placa = sanitizeOcrString(certOcr.placa);
        if (!placa) {
          toast.error(
            `No pudimos leer la placa de "${config.label}"`,
            'No se detectó la placa del vehículo. Sube una imagen más clara.',
            7000,
          );
          setDocState(config.type, {
            status: 'error',
            progress: 0,
            error: 'No se detectó la placa del vehículo. Sube una imagen más clara.',
          });
          return;
        }
      }

      if (
        (config.type === 'embarcacion' || config.type === 'renave' || config.type === 'navegabilidad')
        && !isValidNauticalOcr(config.type, result.ocr as Record<string, unknown> | undefined)
      ) {
        toast.error(
          'No pudimos leer los datos de la embarcación',
          'Sube una imagen más nítida o legible del documento.',
          7000,
        );
        setDocState(config.type, {
          status: 'error',
          progress: 0,
          error: 'No se detectaron datos náuticos válidos. Sube una imagen más clara.',
        });
        return;
      }

      if (config.type === 'certificado' && tarjeta) {
        const planKind = resolveTarjetaPlanVehicleKind(tarjeta);
        if (planKind) {
          const check = validateCertificadoForTarjetaPlan(
            planKind,
            result.ocr as Record<string, unknown> | undefined,
          );
          if (check.ok === false) {
            toast.warning('Carnet no compatible con la tarjeta', check.message, 8000);
            setDocState(config.type, {
              status: 'error',
              progress: 0,
              error: check.message,
            });
            return;
          }
        }
      }

      if (config.type === 'compra_venta' && !compradorDesdeCompraVenta(result.ocr)) {
        const msg = 'No se detectó la cédula o RIF del comprador. Sube el documento completo y legible.';
        toast.error(`No pudimos leer "${config.label}"`, msg, 7000);
        setDocState(config.type, { status: 'error', progress: 0, error: msg });
        return;
      }

      if (config.type === 'factura') {
        const nfactura = normalizeNfactura(result.ocr?.nfactura);
        const xcodigo = useWizardStore.getState().tarjeta?.xcodigoUnico;
        if (!nfactura) {
          throw new Error('No se leyó el número de FACTURA. Sube una foto más nítida.');
        }
        if (!xcodigo) {
          throw new Error('Falta el código único de la tarjeta. Vuelve a validar el código.');
        }
        await validateBill(xcodigo, nfactura);
        const prev = useWizardStore.getState().tarjeta!;
        useWizardStore.getState().setTarjeta({ ...prev, nfactura });
        const meta = useWizardStore.getState().metadataCanal || {};
        // xfoto_factura: Emisión la archiva con la póliza aunque se haya subido antes que la cédula (_inbox).
        const metaWithFactura = { ...meta, nfactura, ...(result.file?.url ? { xfoto_factura: result.file.url } : {}) };
        useWizardStore.getState().setMetadataCanal(metaWithFactura);
        persistTarjetaMetadataCanal(metaWithFactura);
        toast.success('Factura validada', `Número ${nfactura}`, 4000);
      }

      setDocState(config.type, {
        status: 'done',
        progress: 100,
        file: result.file,
        ocr: result.ocr,
        hash: result.hash,
      });

      if (config.type === 'compra_venta' || config.type === 'certificado') {
        const docs = useWizardStore.getState().documents;
        const avisos = config.type === 'compra_venta'
          ? cruzarCompraVentaConCertificado(docs.certificado?.ocr, result.ocr)
          : cruzarCompraVentaConCertificado(result.ocr, docs.compra_venta?.ocr);
        if (avisos.length) {
          // Solo aviso: la emisión sigue normal (iTop R-095526).
          toast.warning(
            'Los datos del vehículo no coinciden',
            `${textoAvisosCruce(avisos)}. Revísalos; puedes continuar.`,
            10000,
          );
        } else if (config.type === 'compra_venta') {
          toast.success('Documento de compra-venta leído', 'El comprador se propone como asegurado.', 4000);
        }
        if (config.type === 'compra_venta') {
          // Recalcula tomador y asegurado con el comprador.
          useWizardStore.getState().setOcrDone(false);
        }
      }

      if ((isCedulaOcrSlot(config.type) || config.type === 'cedula_rep_legal') && result.ocr && typeof result.ocr === 'object') {
        const rawId = sanitizeOcrString(
          config.type === 'cedula_rep_legal'
            ? result.ocr.identificacion
            : (result.ocr.identificacion || result.ocr.rif),
        );
        const digits = normalizeIdentificacionDoc(rawId, sanitizeOcrString(result.ocr.tipoDoc));
        const rawTipo = sanitizeOcrString(result.ocr.tipoDoc);
        const tipoDoc =
          rawTipo
          || inferTipoDocFromRaw(result.ocr.rif || rawId)
          || (digits ? 'V' : undefined);
        const isPJ = ['J', 'G', 'C'].includes(String(tipoDoc).toUpperCase());
        const rawNombre = sanitizeOcrString(result.ocr.nombre);
        const rawRazon = sanitizeOcrString(result.ocr.razonSocial);
        const rawApellido = sanitizeOcrString(result.ocr.apellido);
        const nombre = rawNombre || (isPJ ? (rawRazon ?? undefined) : undefined);
        const apellido = isPJ ? undefined : rawApellido;
        setDocState(config.type, {
          ocr: {
            ...result.ocr,
            identificacion: digits || undefined,
            ...(tipoDoc ? { tipoDoc } : {}),
            ...(nombre ? { nombre } : {}),
            ...(apellido ? { apellido } : {}),
          },
        });
      }

      if (config.type === 'licencia' && result.ocr && typeof result.ocr === 'object') {
        const rawId = sanitizeOcrString(result.ocr.identificacion);
        const digits = normalizeIdentificacionDigits(rawId);
        const rawTipo = sanitizeOcrString(result.ocr.tipoDoc);
        const tipoDoc =
          rawTipo
          || inferTipoDocFromRaw(rawId)
          || (digits ? 'V' : undefined);
        setDocState(config.type, {
          ocr: {
            ...result.ocr,
            identificacion: digits || undefined,
            ...(tipoDoc ? { tipoDoc } : {}),
          },
        });
      }

      if (config.type === 'cedula' && (result.ocr?.tipoDoc || result.ocr?.rif)) {
        const tipo = String(result.ocr.tipoDoc || inferTipoDocFromRaw(result.ocr.rif) || 'V').trim().toUpperCase();
        const { setDiligencia } = useWizardStore.getState();
        const itipo = ['J', 'G', 'C'].includes(tipo) ? 'C' : 'S';
        setDiligencia({ itipoDiligencia: itipo, clasificadoEn: 'ocr' });
      }

      if (config.type === 'certificado') {
        const certOcr = result.ocr as Parameters<typeof isBinacionalCarnet>[0];
        const tarjetaFlow = shouldUseTarjetaPublicApi();
        const binacional =
          !tarjetaFlow && (Boolean(result.carnetBinacional) || isBinacionalCarnet(certOcr));
        const extranjero = !tarjetaFlow && isExtranjeroCarnet(certOcr);
        setCarnetBinacionalMode(binacional);
        if (tarjetaFlow) {
          setVehicle({ tipoPlaca: 'nacional', tipoCarnet: 'nacional' });
        } else if (binacional) {
          setVehicle({ tipoPlaca: 'binacional', tipoCarnet: 'binacional' });
        } else if (extranjero) {
          setVehicle({ tipoPlaca: 'extranjera' });
        } else {
          // ← CRÍTICO: fijar explícitamente 'nacional' para sobreescribir cualquier
          // valor previo almacenado en sesión Nexus (ej. 'extranjera' de un intento anterior).
          setVehicle({ tipoPlaca: 'nacional', tipoCarnet: certOcr?.tipoCarnet as 'nacional' | 'binacional' | undefined ?? 'nacional' });
        }

        const tomadorFromCert = extractTomadorFromCertificado(result.ocr);
        const cedulaId = useWizardStore.getState().documents.cedula?.ocr?.identificacion;
        // Con compra-venta el certificado es de quien vende: no se toma como tomador.
        const hayComprador = !!compradorDesdeCompraVenta(useWizardStore.getState().documents.compra_venta?.ocr);
        if (tomadorFromCert?.identificacion && !cedulaId && !hayComprador) {
          setTomador(tomadorFromCert);
        }
      }
    } catch (err: unknown) {
      if (err instanceof DocTypeMismatchError) {
        toast.warning(
          `Documento incorrecto en "${config.label}"`,
          `Detectamos: ${err.detectedLabel}. Esperabamos: ${err.expectedLabel}.`,
          7000
        );
        setDocState(config.type, {
          status: 'error',
          progress: 0,
          error: `Subiste un(a) ${err.detectedLabel}. Aqui va ${err.expectedLabel}.`,
        });
        return;
      }

      if (err instanceof PlanVehicleMismatchError) {
        toast.warning('Carnet no compatible con la tarjeta', err.message, 8000);
        setDocState(config.type, {
          status: 'error',
          progress: 0,
          error: err.message,
        });
        return;
      }

      if (err instanceof FacturaInvalidaError) {
        toast.warning('Factura no válida', err.message, 8000);
        setDocState(config.type, {
          status: 'error',
          progress: 0,
          error: err.message,
        });
        return;
      }

      const data = (err as { response?: { data?: { code?: string; message?: string } } })?.response?.data;
      const message =
        data?.code === 'OCR_PROVIDER_FAILED'
          ? 'No se pudo leer el documento. Inténtalo de nuevo.'
          : (data?.message ?? 'Error al procesar el documento.');
      toast.error(`No pudimos procesar "${config.label}"`, message, 6000);
      setDocState(config.type, { status: 'error', progress: 0, error: message });
    }
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragOver(false);
    recibirArchivos(Array.from(e.dataTransfer.files ?? []));
  }

  const openCamera = () => cameraRef.current?.click();
  const openGallery = () => inputRef.current?.click();

  function resetDoc() {
    setPaginas([]);
    setDocState(config.type, { status: 'idle', progress: 0, file: undefined, ocr: undefined });
    useWizardStore.getState().setOcrDone(false);
    if (config.type === 'certificado') setCarnetBinacionalMode(false);
    if (inputRef.current) inputRef.current.value = '';
  }

  const titularProductLabel = config.type === 'cedula_titular' ? resolvePersonasProductLabel() : '';

  return (
    <div
      role={isClickable ? 'button' : undefined}
      tabIndex={isClickable ? 0 : -1}
      aria-label={isClickable ? `Subir ${config.label}` : undefined}
      onClick={handleCardClick}
      onKeyDown={handleCardKey}
      className={`
        group relative rounded-2xl border-2 transition-all duration-300 overflow-hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/60 focus-visible:ring-offset-2 focus-visible:ring-offset-white
        ${dragOver ? 'dropzone-active' : ''}
        ${isDone
          ? 'border-emerald-200 bg-gradient-to-br from-emerald-50/70 via-white to-white cursor-default'
          : currentStatus === 'error'
          ? 'border-rose-300 bg-rose-50/30 sm:cursor-pointer sm:hover:border-rose-400 sm:hover:-translate-y-0.5'
          : isLoading
          ? 'border-indigo-200 bg-gradient-to-br from-indigo-50/50 via-white to-violet-50/30 cursor-wait'
          : 'border-slate-200 bg-white sm:hover:border-indigo-400 sm:hover:shadow-[0_18px_40px_-12px_rgba(15,26,90,0.22)] sm:hover:-translate-y-0.5 sm:cursor-pointer sm:active:scale-[0.99]'
        }
      `}
      onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
    >
      {!isDone && !isLoading && currentStatus !== 'error' && (
        <div className={`absolute -top-12 -right-12 w-24 h-24 rounded-full bg-gradient-to-br ${config.accent} opacity-[0.08] blur-2xl pointer-events-none`} />
      )}

      <HiddenFileInputs inputRef={inputRef} cameraRef={cameraRef} onPick={recibirArchivos} multiple={multiPagina} />

      <div className={`flex items-center justify-between ${dense ? 'p-3 pb-0' : 'p-4 pb-0'} relative`}>
        <div
          className={`
            rounded-xl grid place-items-center transition-all
            ${dense ? 'w-8 h-8' : 'w-9 h-9'}
            ${isDone
              ? 'bg-emerald-500 text-white shadow-[0_4px_14px_rgba(16,185,129,0.32)]'
              : isLoading
              ? `bg-gradient-to-br ${config.accent} text-white shadow-[0_4px_14px_rgba(15,26,90,0.32)]`
              : config.optional
              ? 'bg-slate-100 text-slate-500'
              : 'bg-indigo-100 text-indigo-600'
            }
          `}
        >
          <Icon size={dense ? 14 : 16} strokeWidth={2.2} />
        </div>
        <Badge variant={statusVariant[currentStatus]}>
          {statusLabel[currentStatus]}
        </Badge>
      </div>

      <div className={`relative ${dense ? 'px-3 pt-2 pb-1' : 'px-4 pt-3 pb-2'}`}>
        <h3 className={`font-display font-bold text-slate-900 leading-tight ${dense ? 'text-[0.82rem]' : 'text-sm'}`}>
          {config.label}
        </h3>
        <p className={`text-slate-500 mt-0.5 ${dense ? 'text-[0.72rem] leading-snug' : 'text-[0.78rem]'}`}>
          {titularProductLabel ? `${config.description} · ${titularProductLabel}` : config.description}
        </p>
        {hint && (
          <p className={`text-indigo-700 font-semibold mt-1 ${dense ? 'text-[0.68rem] leading-snug' : 'text-[0.72rem]'}`}>
            {hint}
          </p>
        )}
      </div>

      <div className={`
        rounded-xl bg-slate-50 border border-slate-100 flex items-center justify-center relative overflow-hidden
        ${dense ? 'mx-3 my-2 min-h-[112px] p-2.5' : 'mx-4 my-3 min-h-[150px] p-4'}
      `}>
        {/* Scan line effect when processing */}
        {currentStatus === 'processing' && (
          <div className="absolute inset-x-0 h-[2px] bg-gradient-to-r from-transparent via-indigo-500 to-transparent shadow-[0_0_12px_rgba(15,26,90,0.6)] pointer-events-none"
            style={{ animation: 'fillTrack 1.4s ease-in-out infinite alternate' }}
          />
        )}

        {multiPagina && paginas.length > 0 && (currentStatus === 'idle' || currentStatus === 'error') && (
          <div className="absolute inset-0 z-10 bg-slate-50 flex flex-col items-center justify-center gap-2 p-3 text-center" onClick={(e) => e.stopPropagation()}>
            <p className="text-xs font-bold text-slate-800">
              {paginas.length} {paginas.length === 1 ? 'página lista' : 'páginas listas'}
            </p>
            <p className="text-[0.65rem] text-slate-500 leading-snug">Agrega todas las páginas del documento y luego analízalo.</p>
            <div className="flex flex-wrap justify-center gap-1.5">
              {paginas.length < MAX_PAGINAS_COMPRA_VENTA && (
                <button
                  data-upload-btn
                  type="button"
                  onClick={() => (window.matchMedia('(hover: none)').matches ? cameraRef : inputRef).current?.click()}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white border border-indigo-200 text-indigo-800 text-[0.7rem] font-bold"
                >
                  <Plus size={12} /> Agregar página
                </button>
              )}
              <button
                data-upload-btn
                type="button"
                onClick={analizarPaginas}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-indigo-600 text-white text-[0.7rem] font-bold"
              >
                <ScanLine size={12} /> Analizar documento
              </button>
              <button
                data-upload-btn
                type="button"
                onClick={() => setPaginas([])}
                aria-label="Quitar páginas"
                className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-600 text-[0.7rem] font-bold"
              >
                <X size={12} /> Quitar
              </button>
            </div>
          </div>
        )}

        {currentStatus === 'idle' && (
          <div className="flex flex-col items-center gap-2.5 text-slate-500 transition-colors">
            {/* Ícono central — desktop y móvil */}
            <div className={`relative rounded-2xl bg-white border-2 border-dashed border-slate-300 grid place-items-center group-hover:border-indigo-400 group-hover:bg-indigo-50/60 transition-all pointer-events-none ${dense ? 'w-11 h-11' : 'w-14 h-14'}`}>
              <Upload size={dense ? 18 : 20} strokeWidth={2.2} className="group-hover:scale-110 transition-transform" />
              <span className="absolute -bottom-1 -right-1 w-5 h-5 rounded-full bg-indigo-500 text-white grid place-items-center opacity-0 group-hover:opacity-100 transition-all scale-75 group-hover:scale-100 shadow-[0_4px_12px_rgba(15,26,90,0.4)]">
                <span className="text-[0.6rem] font-black">+</span>
              </span>
            </div>

            {/* Desktop: texto de arrastre */}
            <span className={`hidden sm:inline-flex font-bold items-center gap-1.5 pointer-events-none group-hover:text-indigo-500 transition-colors ${dense ? 'text-[0.68rem]' : 'text-xs'}`}>
              <MousePointerClick size={11} className="opacity-70" />
              {dense ? 'Click o arrastra' : 'Click o arrastra aquí'}
            </span>

            <span className="sm:hidden text-xs font-semibold text-slate-600 text-center px-2 pointer-events-none">
              Usa los botones de abajo para subir
            </span>

            {!dense && (
              <span className="hidden sm:inline text-[0.62rem] text-slate-500 font-mono uppercase tracking-wider pointer-events-none">JPG · PNG · PDF</span>
            )}
          </div>
        )}

        {isLoading && (
          <div className="flex flex-col items-center gap-2.5 z-10 pointer-events-none">
            <CircularProgress progress={docState.progress ?? 0} size={dense ? 56 : 72} strokeWidth={5}>
              <div className="text-center">
                <p className="text-[1rem] font-black text-indigo-600 leading-none font-mono">
                  {Math.round(docState.progress ?? 0)}
                </p>
                <p className="text-[0.55rem] text-slate-500 font-bold mt-0.5 tracking-wider">%</p>
              </div>
            </CircularProgress>
            <div className="flex items-center gap-1.5 text-[0.7rem] font-semibold text-indigo-600">
              {currentStatus === 'processing' && <ScanLine size={11} className="animate-pulse-soft" />}
              {currentStatus === 'uploading' ? 'Subiendo...' : 'Analizando OCR...'}
            </div>
          </div>
        )}

        {isDone && (
          <div className="flex flex-col items-center gap-2 animate-spring-in pointer-events-none">
            <div className="relative">
              <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-emerald-400 to-teal-500 grid place-items-center shadow-[0_8px_22px_rgba(16,185,129,0.4)]">
                <CheckCircle2 size={26} className="text-white" strokeWidth={2.5} />
              </div>
              <Sparkles size={12} className="absolute -top-1 -right-1 text-amber-400 animate-pulse-soft" />
            </div>
            <p className="text-xs font-bold text-emerald-700">Verificado</p>
            {docState.file && (
              <p className="text-[0.62rem] text-slate-500 max-w-full truncate px-2 font-mono">
                {docState.file.name}
              </p>
            )}
          </div>
        )}

        {currentStatus === 'error' && (
          <div className="flex flex-col items-center gap-1.5">
            <div className="w-14 h-14 rounded-2xl bg-rose-100 grid place-items-center pointer-events-none">
              <AlertCircle size={24} className="text-rose-500" strokeWidth={2.2} />
            </div>
            <p className="text-xs font-bold text-rose-700 pointer-events-none">
              <span className="hidden sm:inline">Error · Click para reintentar</span>
              <span className="sm:hidden">Error · Vuelve a intentar</span>
            </p>
            <p className="text-[0.65rem] text-rose-500 max-w-full px-2 text-center pointer-events-none break-words leading-snug">{docState.error}</p>
          </div>
        )}
      </div>

      {(currentStatus === 'idle' || currentStatus === 'error') && !(multiPagina && paginas.length > 0) && (
        <MobileUploadActions
          variant={currentStatus === 'error' ? 'error' : 'idle'}
          onCamera={openCamera}
          onGallery={openGallery}
        />
      )}

      {isDone && (
        <div className={`flex flex-col gap-2 ${dense ? 'p-3 pt-1' : 'p-4 pt-2'}`}>
          <div className="flex gap-2">
          {docState.file?.url && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onOpenPreview(docState.file!, config.label); }}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold transition-colors"
            >
              <Eye size={12} />
              Ver
            </button>
          )}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              resetDoc();
            }}
            className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 text-xs font-bold transition-colors"
          >
            <RotateCcw size={12} />
            Cambiar
          </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Documentos demo: 100% client-side. NO pasan por Gemini para no consumir
 * cuota ni provocar `ocrFailed`. Cuando el usuario hace click en
 * "Cargar documentos demo" obtenemos los datos pre-extraidos de DEMO_OCR
 * y mostramos el SVG correspondiente en el preview.
 *
 * Los datos son coherentes entre si (mismo titular, mismo vehiculo) para
 * que el resto del wizard sea creible.
 */


import { useProductConfig } from '../../hooks/useProductConfig';
import {
  getOptionalDocs,
  getRequiredDocs,
  preClasificarDiligencia,
  isDiligenciaDocType,
  resolveRcvOcrEntryDocs,
  toDiligenciaDocTypes,
} from '../../lib/diligencia';

const EMPRESA_ID = Number(import.meta.env.VITE_EMPRESA_ID ?? 1);

export function OcrStep() {
  const {
    documents, ocrDone, setOcrDone, setTomador, setVehicle, tomador,
    metadataCanal, builderProduct, carnetBinacionalMode, diligencia, setDiligencia,
    titularFromCarnet, asegurado, hasDriver, conductor, tarjeta, sameInsured,
  } = useWizardStore();
  const catalogs = useCatalogs();
  const [preview, setPreview] = useState<{ file: DocumentFile; title: string } | null>(null);

  // Producto activo y configuración desde Nexus
  const product = getProductConfig();
  const { config } = useProductConfig(EMPRESA_ID, product.id, 'ocr');
  const embarcaciones = product.id === 'patrimoniales' && isEmbarcacionesSession(metadataCanal);
  const ocrOpcionalCanal = useOcrOpcional(product.id) && !embarcaciones;
  const hasVehicle = builderProduct
    ? branchHasVehicle(builderProduct.branch)
    : product.hasVehicle;

  // Documentos según catálogo Exélixi, Nexus o producto legacy (rcv/funerario).
  const itipoDiligencia = diligencia?.itipoDiligencia ?? preClasificarDiligencia(tomador.tipoDoc);
  let requiredDocs: DocType[];
  let optionalDocs: DocType[];

  if (product.id === 'rcv' && hasVehicle && !builderProduct) {
    ({ required: requiredDocs, optional: optionalDocs } = resolveRcvOcrEntryDocs(product.docs));
  } else {
    requiredDocs = getRequiredDocs(
      config as Record<string, unknown> | null,
      itipoDiligencia,
      toDiligenciaDocTypes(product.docs.required),
    );
    optionalDocs = getOptionalDocs(
      config as Record<string, unknown> | null,
      itipoDiligencia,
      toDiligenciaDocTypes(product.docs.optional),
    );
  }

  if (embarcaciones) {
    ({ required: requiredDocs, optional: optionalDocs } = getEmbarcacionesStep1Docs(documents.cedula));
  } else if (product.id === 'funerario' && !builderProduct) {
    // Viajero: un solo asegurado; obligatoria solo la cédula del tomador (titular opcional, sin beneficiario).
    requiredDocs = isViajeroPersonas() ? ['cedula'] : ['cedula', 'cedula_titular'];
    optionalDocs = isViajeroPersonas() ? ['cedula_titular'] : ['cedula_beneficiario'];
  } else if (builderProduct) {
    const slots = resolveBuilderDocuments(builderProduct);
    requiredDocs = slots.filter((d) => d.required).map((d) => d.ocrType);
    optionalDocs = slots.filter((d) => !d.required).map((d) => d.ocrType);
  } else if (product.id !== 'rcv' && config?.documentos && !config?.documentosPorDiligencia) {
    if (Array.isArray(config.documentos)) {
      const docsArr = config.documentos as { key: string; activo: boolean; obligatorio: boolean }[];
      requiredDocs = docsArr.filter(d => d.activo && d.obligatorio).map(d => d.key as DocType);
      optionalDocs = docsArr.filter(d => d.activo && !d.obligatorio).map(d => d.key as DocType);
    } else {
      const docs = config.documentos as Record<string, { activo: boolean; obligatorio: boolean }>;
      requiredDocs = Object.keys(docs).filter(k => docs[k].activo && docs[k].obligatorio) as DocType[];
      optionalDocs = Object.keys(docs).filter(k => docs[k].activo && !docs[k].obligatorio) as DocType[];
    }
  }

  const binacionalDocs = adjustDocsForBinacionalCarnet(
    requiredDocs, optionalDocs, documents, hasVehicle, carnetBinacionalMode,
  );
  const { requiredDocs: effectiveRequired, optionalDocs: optionalConFactura } =
    embarcaciones ? { requiredDocs, optionalDocs } : appendFacturaIfNeeded(binacionalDocs.requiredDocs, binacionalDocs.optionalDocs, tarjeta);
  // iTop R-095526: vehículo usado con el certificado a nombre de quien vende → documento de compra-venta opcional.
  const effectiveOptional = embarcaciones
    ? optionalConFactura
    : agregarCompraVentaOpcional(effectiveRequired, optionalConFactura, hasVehicle);

  useEffect(() => {
    if (product.id !== 'rcv') return;
    const hashes = Object.fromEntries(
      Object.entries(documents)
        .filter(([k, d]) => d?.hash && isDiligenciaDocType(k))
        .map(([k, d]) => [k, d!.hash!]),
    );
    setDiligencia({
      itipoDiligencia,
      documentosRequeridos: toDiligenciaDocTypes(effectiveRequired),
      documentHashes: hashes,
      clasificadoEn: 'ocr',
    });
  }, [product.id, itipoDiligencia, effectiveRequired.join(','), documents, setDiligencia]);

  // Patrimoniales: la cédula acepta RIF de empresa, así que no se muestra el RIF aparte.
  const rifEnCedula = aceptaRifEnCedula();
  const visibleDocs = sortDocConfigs(
    DOCS.filter(
      (d) => (effectiveRequired.includes(d.type) || effectiveOptional.includes(d.type))
        && !(rifEnCedula && d.type === 'rif' && !effectiveRequired.includes('rif')),
    ).map((d) => ({
      ...d,
      ...(rifEnCedula && isCedulaOcrSlot(d.type) ? { label: labelConRif(d.label) } : {}),
      ...(embarcaciones && d.type === 'rif' && effectiveRequired.includes('rif')
        ? { description: 'RIF vigente del tomador' }
        : {}),
      optional: effectiveOptional.includes(d.type),
    })),
    embarcaciones ? EMBARCACIONES_DOC_ORDER : DOC_DISPLAY_ORDER,
  );
  const docGridClass = resolveOcrDocGridClass(visibleDocs.length);
  const cardDense = visibleDocs.length >= 4;
  const tarjetaNeedsFactura = tarjeta?.bfactura === 1;
  const allRequiredDone =
    effectiveRequired.length > 0
    && effectiveRequired.every((d) => isDocOcrDataValid(d, documents[d]));

  useEffect(() => {
    if (allRequiredDone && !ocrDone) {
      if (product.id === 'funerario') {
        applyFuneralOcrCedulas();
      }
      const cedula = documents.cedula.ocr;
      if (cedula?.nombre || cedula?.razonSocial || cedula?.identificacion || cedula?.rif) {
        // El OCR de Gemini devuelve "Soltero(a)" / "Femenino" pero el catálogo
        // Valrep usa "SOLTERO" / "FEMENINO". matchCatalog hace el puente.
        const sexoOpts = catalogs.sexos.map(s => ({ value: String(s.label), label: s.label }));
        const ecOpts   = catalogs.estadosCivil.map(s => ({ value: String(s.label), label: s.label }));

        const rawId = cedula.identificacion || cedula.rif;
        const digits = normalizeIdentificacionDoc(rawId, cedula.tipoDoc);
        const tipoDoc = cedula.tipoDoc ?? inferTipoDocFromRaw(cedula.rif || rawId) ?? 'V';
        const isPJ = ['J', 'G', 'C'].includes(tipoDoc.toUpperCase());
        const nombre = cedula.nombre ?? (isPJ ? (cedula.razonSocial ?? '') : '');
        const apellido = isPJ ? '' : (cedula.apellido ?? '');

        setTomador({
          nombre,
          apellido,
          identificacion: digits,
          tipoDoc,
          fechaNac: cedula.fechaNacimiento ?? '',
          sexo: isPJ ? '' : matchCatalog(cedula.sexo, sexoOpts),
          estadoCivil: isPJ ? '' : matchCatalog(cedula.estadoCivil, ecOpts),
          // RIF jurídico: domicilio fiscal y estado del SENIAT precargan la dirección del tomador.
          ...(isPJ && cedula.direccionFiscal ? { direccion: cedula.direccionFiscal } : {}),
          ...(isPJ && cedula.estadoFiscal ? { estado: cedula.estadoFiscal } : {}),
        });
      }
      // El vehículo sólo aplica a productos con vehículo (RCV). Funerario no
      // lleva certificado de vehículo.
      const cert = hasVehicle ? documents.certificado.ocr : undefined;
      const compraVenta = hasVehicle ? documents.compra_venta?.ocr : undefined;
      if (cert) {
        if (!cedula?.identificacion && !cedula?.nombre) {
          // Sin cédula: el tomador propuesto es el comprador (compra-venta) o, si no hay, el dueño del certificado.
          const comprador = compradorDesdeCompraVenta(compraVenta);
          const tomadorFromCert = comprador
            ? { ...comprador, nombre: comprador.nombre ?? '', apellido: comprador.apellido ?? '', identificacion: comprador.identificacion ?? '' }
            : extractTomadorFromCertificado(cert);
          if (tomadorFromCert?.identificacion) setTomador(tomadorFromCert);
        }
        setVehicle({
          placa: cert.placa ?? '',
          marca: cert.marca ?? '',
          modelo: cert.modelo ?? cert.linea ?? '',
          año: cert.año ?? cert.anio ?? '',
          color: cert.color ?? '',
          serial: cert.serial ?? '',
          serialMotor: cert.serialMotor ?? '',
          cilindrada: cert.cilindrada ?? '',
          tipoCarnet: cert.tipoCarnet,
          tipoPlaca: resolveTipoPlacaForTarjetaFlow(resolveTipoPlacaFromCert(cert)),
        });

      }

      if (hasVehicle) {
        // ── Titular carnet + conductor habitual (licencia ≠ cédula y ≠ carnet) ──
        const personRoles = resolveOcrPersonRoles(cedula, cert, documents.licencia?.ocr, compraVenta);
        useWizardStore.getState().setSameInsured(personRoles.sameInsured);
        useWizardStore.getState().setTitularFromCarnet(personRoles.titularFromCarnet);
        if (personRoles.asegurado) {
          useWizardStore.getState().setAsegurado(personRoles.asegurado);
        }
        useWizardStore.getState().setHasDriver(personRoles.hasDriver);
        if (personRoles.hasDriver && personRoles.conductor) {
          useWizardStore.getState().setConductor(personRoles.conductor);
        }
      }

      setOcrDone(true);
    }
  }, [
    allRequiredDone,
    ocrDone,
    hasVehicle,
    documents.cedula.ocr,
    documents.certificado.ocr,
    documents.licencia.ocr,
    documents.compra_venta?.ocr,
    catalogs.sexos,
    catalogs.estadosCivil,
    setTomador,
    setVehicle,
    setOcrDone,
  ]);


  // Re-sincronización tardía: si los catálogos llegan DESPUÉS de aplicar el OCR
  // normaliza los valores del tomador contra las opciones reales del Valrep.
  // Solo actúa cuando el valor actual NO existe en las opciones (no reescribe selecciones manuales).
  useEffect(() => {
    if (catalogs.loading) return;
    const updates: { sexo?: string; estadoCivil?: string } = {};

    if (tomador.sexo && catalogs.sexos.length > 0) {
      const opts = catalogs.sexos.map(s => ({ value: String(s.label), label: s.label }));
      if (!opts.some(o => o.value === tomador.sexo)) {
        const matched = matchCatalog(tomador.sexo, opts);
        if (matched && matched !== tomador.sexo) updates.sexo = matched;
      }
    }

    if (tomador.estadoCivil && catalogs.estadosCivil.length > 0) {
      const opts = catalogs.estadosCivil.map(s => ({ value: String(s.label), label: s.label }));
      if (!opts.some(o => o.value === tomador.estadoCivil)) {
        const matched = matchCatalog(tomador.estadoCivil, opts);
        if (matched && matched !== tomador.estadoCivil) updates.estadoCivil = matched;
      }
    }

    if (updates.sexo || updates.estadoCivil) setTomador(updates);
  }, [catalogs.loading, catalogs.sexos, catalogs.estadosCivil, tomador.sexo, tomador.estadoCivil, setTomador]);

  // Producto de personas que se emite (solo visual; el flujo sigue siendo el de personas).
  const personasProductLabel = product.id === 'funerario' ? resolvePersonasProductLabel() : '';

  const completedCount = effectiveRequired.filter((d) => isDocOcrDataValid(d, documents[d])).length;
  const completionPct =
    effectiveRequired.length > 0
      ? (completedCount / effectiveRequired.length) * 100
      : 0;

  return (
    <div className="animate-fade-in">
      {ocrOpcionalCanal && (
        <div className="mb-5 rounded-2xl border border-indigo-200 bg-indigo-50/60 px-4 py-3 text-sm text-indigo-700">
          <span className="font-bold">Escaneo opcional para tu canal.</span>{' '}
          Puedes subir los documentos para precargar los datos, o continuar sin ellos y completarlos a mano en el formulario.
        </div>
      )}
      <div className="mb-7 grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="md:col-span-2 flex flex-col justify-center">
          <p className="text-slate-600 text-sm leading-relaxed">
            Carga tus documentos y los analizaremos con OCR para
            <span className="font-bold text-slate-800"> precargar la información</span> en el siguiente paso.
            Aceptamos JPG, PNG, SVG o PDF.
            {product.id === 'rcv' && (
              <span className="block mt-2 text-indigo-700 font-semibold text-xs">
                Documentos originales: cédula, licencia de conducir y carnet de circulación y/o título de propiedad
                {tarjetaNeedsFactura ? ', más factura fiscal de farmacia' : ''}
                {!tarjeta && (
                  <span className="block mt-1 font-normal text-slate-600">
                    Vehículo extranjero: basta con cargar la Licencia de Tránsito en el documento del vehículo.
                  </span>
                )}
              </span>
            )}
            {personasProductLabel && (
              <span className="block mt-2 text-indigo-700 font-semibold text-xs">
                Emitiendo: {personasProductLabel}
              </span>
            )}
          </p>
        </div>
        <div className="relative bg-gradient-to-br from-indigo-50 via-violet-50/60 to-white border border-indigo-100 rounded-2xl p-4 overflow-hidden">
          <div className="absolute -top-8 -right-8 w-24 h-24 rounded-full bg-violet-500/10 blur-2xl" />
          <div className="relative flex items-end gap-3">
            <span className="text-5xl font-display font-black gradient-text-indigo leading-none">
              <AnimatedCounter value={completedCount} />
            </span>
            <div className="pb-1">
              <p className="text-xs text-slate-500 font-semibold leading-tight">
                de <span className="font-mono text-slate-700">{effectiveRequired.length}</span> obligatorios
              </p>
              <p className="text-[0.65rem] text-slate-500 mt-0.5">documentos verificados</p>
            </div>
          </div>
          <div className="mt-3 h-1 rounded-full bg-indigo-100 overflow-hidden">
            <div
              className="h-full rounded-full bg-gradient-to-r from-indigo-500 to-violet-500 transition-all duration-500 ease-out"
              style={{ width: `${completionPct}%` }}
            />
          </div>
        </div>
      </div>

      {visibleDocs.length > 0 && (
        <div className={docGridClass}>
          {visibleDocs.map((doc) => (
            <UploadDocCard
              key={doc.type}
              config={doc}
              dense={cardDense}
              hint={
                doc.type === 'certificado' && product.id === 'rcv' && !tarjeta
                  ? 'Vehículo extranjero: con la Licencia de Tránsito basta para continuar.'
                  : undefined
              }
              onOpenPreview={(file, title) => setPreview({ file, title })}
            />
          ))}
        </div>
      )}

      {/* OCR success banner */}
      {allRequiredDone && (() => {
        // ── Datos tomador (cédula/licencia/RIF) ─────────────────────────────
        // Compra-venta (iTop R-095526): el comprador es el titular propuesto, no el dueño del certificado.
        const comprador = hasVehicle ? compradorDesdeCompraVenta(documents.compra_venta?.ocr) : null;
        const titularPorCompraVenta = !!comprador && sameInsured === false
          && mismaIdentificacionComprador(asegurado.identificacion, comprador.identificacion);
        const duenoCertificado = hasVehicle ? extractTomadorFromCertificado(documents.certificado?.ocr) : null;
        const certificadoDeOtro = !!comprador && !!duenoCertificado?.identificacion
          && !mismaIdentificacionComprador(duenoCertificado.identificacion, comprador.identificacion);
        const avisosCruce = hasVehicle
          ? cruzarCompraVentaConCertificado(documents.certificado?.ocr, documents.compra_venta?.ocr)
          : [];
        const fromCert = hasVehicle
          ? (comprador ?? extractTomadorFromCertificado(documents.certificado?.ocr))
          : null;
        const rawId = documents.cedula.ocr?.identificacion || documents.cedula.ocr?.rif || tomador.identificacion || fromCert?.identificacion;
        const identificacion = normalizeIdentificacionDoc(rawId, documents.cedula.ocr?.tipoDoc || tomador.tipoDoc);
        const tipoDoc =
          documents.cedula.ocr?.tipoDoc
          || tomador.tipoDoc
          || fromCert?.tipoDoc
          || inferTipoDocFromRaw(documents.cedula.ocr?.rif || rawId)
          || (identificacion ? 'V' : '');
        const isPJ = ['J', 'G', 'C'].includes(tipoDoc.toUpperCase());
        const nombre = documents.cedula.ocr?.nombre || (isPJ ? documents.cedula.ocr?.razonSocial : '') || tomador.nombre || fromCert?.nombre || '';
        const apellido = isPJ ? '' : (documents.cedula.ocr?.apellido || tomador.apellido || fromCert?.apellido || '');
        const documento = formatDocumentoLabel(identificacion, tipoDoc);
        const placa = documents.certificado?.ocr?.placa ?? '';

        // ── Datos propietario del carnet (si hay discrepancia) ───────────────
        const docCarnet = asegurado.identificacion
          ? formatDocumentoLabel(asegurado.identificacion, asegurado.tipoDoc ?? 'V')
          : '';

        const docConductor = conductor.identificacion
          ? formatDocumentoLabel(conductor.identificacion, conductor.tipoDoc ?? 'V')
          : '';
        const segundoTitular = titularFromCarnet || titularPorCompraVenta;
        const multiPersonas = segundoTitular || hasDriver;
        const personasCount = 1 + (segundoTitular ? 1 : 0) + (hasDriver ? 1 : 0);
        const bannerHint = titularPorCompraVenta
          ? 'Según el documento de compra-venta, el vehículo es de otra persona (el comprador). Se separan tomador y titular.'
          : segundoTitular && hasDriver
          ? 'Cédula/RIF, carnet y licencia son de personas distintas. Se separan tomador, titular y conductor habitual.'
          : segundoTitular
            ? 'El carnet del vehículo pertenece a una persona distinta. Se separan tomador y titular.'
            : hasDriver
              ? 'La licencia pertenece a otra persona. Se precargará como conductor habitual en el paso del vehículo.'
              : 'Hemos precargado la información en el siguiente paso. Podrás revisarla y editarla si es necesario.';

        // ── Chip genérico ────────────────────────────────────────────────────
        const Chip = ({
          label, value, color = 'white',
        }: { label: string; value?: string | null; color?: 'white' | 'amber' }) => {
          const cleanValue = sanitizeOcrString(value);
          return cleanValue ? (
            <div className={
              `rounded-xl p-3 border animate-fade-in ${
                color === 'amber'
                  ? 'bg-amber-400/20 border-amber-300/30'
                  : 'bg-white/12 backdrop-blur-sm border-white/15'
              }`
            }>
              <p className="text-[0.62rem] text-indigo-100/90 font-bold mb-1 uppercase tracking-wider">{label}</p>
              <p className="text-sm font-bold text-white truncate font-mono">{cleanValue}</p>
            </div>
          ) : null;
        };

        return (
          <div className="mt-6 relative rounded-2xl bg-gradient-to-br from-indigo-600 via-violet-600 to-fuchsia-600 text-white shadow-[0_24px_48px_rgba(15,26,90,0.28)] animate-spring-in overflow-hidden">
            {/* Decorative bg */}
            <div className="absolute top-0 right-0 w-64 h-64 rounded-full bg-white/10 blur-3xl pointer-events-none" />
            <div className="absolute bottom-0 left-0 w-48 h-48 rounded-full bg-fuchsia-300/15 blur-3xl pointer-events-none" />

            <div className="relative p-5">
              {/* Header */}
              <div className="flex items-start gap-3 mb-4">
                <div className="w-10 h-10 rounded-xl bg-white/15 backdrop-blur-md grid place-items-center flex-shrink-0 ring-1 ring-white/20">
                  <Sparkles size={18} className="text-white" />
                </div>
                <div className="flex-1">
                  <p className="font-display font-black text-base flex items-center gap-2">
                    Datos detectados automáticamente
                    <span className="text-[0.6rem] font-bold bg-white/20 backdrop-blur px-2 py-0.5 rounded-full tracking-wider">
                      OCR · IA
                    </span>
                  </p>
                  <p className="text-xs text-indigo-100 mt-0.5 leading-relaxed">
                    {bannerHint}
                  </p>
                </div>
                {multiPersonas && (
                  <span className="flex-shrink-0 text-[0.6rem] font-bold bg-amber-400/80 text-amber-950 px-2 py-1 rounded-full tracking-wider">
                    {personasCount} personas
                  </span>
                )}
              </div>

              {multiPersonas ? (
                <div className={`grid grid-cols-1 gap-3 ${hasDriver && segundoTitular ? 'sm:grid-cols-2 lg:grid-cols-3' : 'sm:grid-cols-2'}`}>
                  <div className="rounded-xl bg-white/10 border border-white/20 p-3">
                    <p className="text-[0.65rem] font-black uppercase tracking-widest text-indigo-200 mb-2.5 flex items-center gap-1.5">
                      <span className="w-1.5 h-1.5 rounded-full bg-indigo-300 inline-block" />
                      Tomador · Cédula / RIF
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      <Chip label={isPJ ? "Razón Social" : "Nombre"} value={nombre} />
                      {!isPJ && <Chip label="Apellido" value={apellido} />}
                      <Chip label="Documento" value={documento} />
                      {hasVehicle && !segundoTitular && !hasDriver && <Chip label="Placa" value={placa} />}
                    </div>
                  </div>
                  {segundoTitular && (
                    <div className="rounded-xl bg-amber-400/15 border border-amber-300/25 p-3">
                      <p className="text-[0.65rem] font-black uppercase tracking-widest text-amber-200 mb-2.5 flex items-center gap-1.5">
                        <span className="w-1.5 h-1.5 rounded-full bg-amber-300 inline-block" />
                        {titularPorCompraVenta ? 'Titular · Comprador (compra-venta)' : 'Titular · Propietario del carnet'}
                      </p>
                      <div className="grid grid-cols-2 gap-2">
                        <Chip label="Nombre" value={asegurado.nombre || '—'} color="amber" />
                        <Chip label="Apellido" value={asegurado.apellido || 'Completar'} color="amber" />
                        <Chip label="Documento" value={docCarnet || '—'} color="amber" />
                        {hasVehicle && <Chip label="Placa" value={placa} color="amber" />}
                      </div>
                    </div>
                  )}
                  {hasDriver && (
                    <div className="rounded-xl bg-violet-400/15 border border-violet-300/25 p-3">
                      <p className="text-[0.65rem] font-black uppercase tracking-widest text-violet-200 mb-2.5 flex items-center gap-1.5">
                        <span className="w-1.5 h-1.5 rounded-full bg-violet-300 inline-block" />
                        Conductor habitual · Licencia
                      </p>
                      <div className="grid grid-cols-2 gap-2">
                        <Chip label="Nombre" value={conductor.nombre || '—'} />
                        <Chip label="Apellido" value={conductor.apellido || 'Completar'} />
                        <Chip label="Documento" value={docConductor || '—'} />
                        <Chip label="Licencia" value={conductor.licencia || documents.licencia.ocr?.numeroLicencia} />
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                /* ── Una fila: flujo normal ── */
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {embarcaciones && <>
                    <Chip label="Embarcación" value={documents.embarcacion?.ocr?.nombreEmbarcacion || documents.renave?.ocr?.nombreEmbarcacion} />
                    <Chip label="Matrícula" value={documents.embarcacion?.ocr?.matricula || documents.renave?.ocr?.matricula} />
                  </>}
                  <Chip label="Nombre" value={nombre} />
                  <Chip label="Apellido" value={apellido} />
                  <Chip label="Documento" value={documento} />
                  {hasVehicle
                    ? <Chip label="Placa" value={placa} />
                    : <Chip label="Fecha nac." value={documents.cedula.ocr?.fechaNacimiento} />}
                </div>
              )}

              {certificadoDeOtro && !titularPorCompraVenta && (
                <p className="mt-3 text-[0.72rem] text-indigo-100 leading-relaxed">
                  El certificado sigue a nombre del propietario anterior; el documento de compra-venta confirma al comprador.
                </p>
              )}
              {avisosCruce.length > 0 && (
                <p className="mt-3 rounded-xl bg-amber-400/20 border border-amber-300/30 px-3 py-2 text-[0.72rem] font-semibold text-amber-50 leading-relaxed">
                  Revisa los datos del vehículo: {textoAvisosCruce(avisosCruce)}. Puedes continuar.
                </p>
              )}
            </div>
          </div>
        );
      })()}

      {/* Preview modal */}
      <DocumentPreviewModal
        open={!!preview}
        file={preview?.file ?? null}
        title={preview?.title}
        onClose={() => setPreview(null)}
      />
    </div>
  );
}

/**
 * Document service: validacion + dispatcher de OCR.
 *
 * El proveedor de OCR se elige por la variable de entorno OCR_PROVIDER:
 *   - "mock"   -> datos simulados (default, util para tests sin red).
 *   - "gemini" -> Google Gemini 2.5 Flash-Lite via @google/genai.
 *
 * Si el proveedor real falla, se hace fallback transparente al mock para
 * no romper el flujo del usuario, pero el error queda registrado.
 */

const { labels: nauticalLabels, normalizeNauticalFields, hasMinimumNauticalFields } = require('./nauticalDocuments');
const compraVenta = require('./compraVentaDocument');
const SUPPORT_DOC_LABELS = {
  acta_constitutiva: 'Acta Constitutiva y Estatutos Sociales',
  recibo_servicio: 'Recibo de Servicio Público',
  referencia_bancaria: 'Referencia Bancaria Vigente',
  declaracion_islr: 'Última Declaración de ISLR',
};

const VALID_DOC_TYPES = [
  'cedula',
  'licencia',
  'certificado',
  'certificado_medico',
  'rif',
  'pasaporte',
  'factura',
  'soporte',
  'compra_venta',
  'cedula_rep_legal',
  ...Object.keys(nauticalLabels),
  ...Object.keys(SUPPORT_DOC_LABELS),
];

const DOC_TYPE_LABELS = {
  ...nauticalLabels,
  ...SUPPORT_DOC_LABELS,
  cedula: 'Cedula de Identidad',
  cedula_rep_legal: 'Cédula de Identidad del Representante Legal',
  licencia: 'Licencia de Conducir',
  certificado: 'Carnet de circulación o título de propiedad',
  certificado_medico: 'Certificado Medico Vial',
  rif: 'Registro Unico de Informacion Fiscal (RIF)',
  pasaporte: 'Pasaporte',
  factura: 'Factura fiscal',
  soporte: 'Documento de soporte',
  compra_venta: compraVenta.LABEL,
  desconocido: 'documento no reconocido',
};

/**
 * Acepta documentos de identidad / RIF o documentos colombianos en slots cedula/licencia (RCV extranjero)
 * cuando Gemini devuelve desconocido pero extrajo campos utiles.
 */
function docTypeMatchesSlot(expected, detected, fields, aceptaRif = false) {
  if (Object.hasOwn(nauticalLabels, expected)) {
    if (detected && detected !== expected && detected !== 'desconocido') return false;
    return hasMinimumNauticalFields(expected, fields);
  }
  const isRepLegal = expected === 'cedula_rep_legal';
  const slot = isRepLegal ? 'cedula' : expected;
  const allowRif = isRepLegal ? false : aceptaRif;
  if (!detected || detected === expected || detected === slot) return true;
  // Cédula o RIF en el mismo slot solo en productos que lo aceptan (patrimoniales).
  if (allowRif && slot === 'cedula' && detected === 'rif') return true;
  // Pasaporte en el slot de cédula (personas y RCV): el MRZ da número, nombres, sexo y nacimiento.
  if (slot === 'cedula' && detected === 'pasaporte') return true;
  if (detected !== 'desconocido') return false;
  if (!fields || typeof fields !== 'object') return false;

  if (slot === 'cedula') {
    if (isRepLegal && ['J', 'G', 'C'].includes(String(fields.tipoDoc || '').toUpperCase())) return false;
    const rawId = isRepLegal ? (fields.identificacion ?? '') : (fields.identificacion ?? fields.rif ?? '');
    const digits = String(rawId).replace(/\D/g, '');
    const hasName = isRepLegal
      ? Boolean(fields.nombre || fields.apellido)
      : Boolean(fields.nombre || fields.apellido || fields.razonSocial);
    return digits.length >= 6 && hasName;
  }

  if (slot === 'licencia') {
    const num = String(fields.numeroLicencia ?? '').trim();
    return num.length >= 5;
  }

  // Certificado de Origen del INTT (vehículo nuevo, aún sin certificado de circulación) u otro
  // documento vehicular que Gemini no clasificó: vale si trae la identidad del vehículo (placa o
  // serial de carrocería) y su marca o modelo; luego se compara igual que el certificado.
  if (slot === 'certificado') {
    const placa = String(fields.placa ?? '').replace(/[^0-9A-Za-z]/g, '');
    const serial = String(fields.serial ?? fields.serialCarroceria ?? '').replace(/[^0-9A-Za-z]/g, '');
    const hasVehiculo = Boolean(fields.marca || fields.modelo);
    return (placa.length >= 5 || serial.length >= 10) && hasVehiculo;
  }

  // Documento de compra-venta (iTop R-095526) que Gemini no clasificó: vale si trae la identificación
  // del comprador y la placa o el serial del vehículo.
  if (expected === 'compra_venta') {
    return compraVenta.hasMinimumCompraVentaFields(fields);
  }

  return false;
}

/**
 * Validacion basica del archivo (tamano y mime).
 */
function validateDocument(file, _docType) {
  const minSizeBytes = 2048;

  if (file.size < minSizeBytes) {
    return {
      valid: false,
      message: 'El archivo parece estar vacio o corrupto. Sube un documento valido.',
    };
  }

  const allowedTypes = [
    'image/jpeg',
    'image/png',
    'image/jpg',
    'image/webp',
    'image/svg+xml',
    'application/pdf',
  ];

  if (!allowedTypes.includes(file.mimetype)) {
    return {
      valid: false,
      message: 'Formato de archivo no soportado. Solo JPG, PNG, WebP, SVG o PDF.',
    };
  }

  return { valid: true };
}

/**
 * Datos simulados consistentes para el modo mock o como fallback.
 */
function simulateOcr(docType) {
  if (Object.hasOwn(nauticalLabels, docType)) {
    return normalizeNauticalFields({
      documentoTipo: docType, nombreEmbarcacion: 'MAR AZUL', matricula: 'ARSK-PJ-0123',
      tipoEmbarcacion: 'Propulsión Mecánica', uso: 'BUQUE DE PASAJE', arqueoBruto: '2,50',
      arqueoNeto: '0,62', puertoBase: 'CIUDAD GUAYANA', fechaVencimiento: '31/12/2027',
      propietario: 'Maria Fernandez', identificacionPropietario: 'V-18456329',
    });
  }
  const mock = {
    cedula: {
      nombre: 'Maria',
      apellido: 'Fernandez',
      identificacion: '18456329',
      tipoDoc: 'V',
      fechaNacimiento: '1990-04-15',
      sexo: 'Femenino',
      estadoCivil: 'Soltero(a)',
    },
    licencia: {
      numeroLicencia: 'LIC-0234567',
      categoria: '5ta',
      vencimiento: '2027-06-30',
    },
    certificado: {
      placa: 'AE123KT',
      marca: 'Toyota',
      modelo: 'Corolla',
      anio: '2020',
      serial: 'VIN20TOYCO2020001',
      color: 'Plateado',
      tipoCarnet: 'nacional',
      tipoPlaca: 'nacional',
    },
    certificado_medico: {
      nombre: 'Maria',
      apellido: 'Fernandez',
      identificacion: '18456329',
      tipoDoc: 'V',
      grado: '5to',
      fechaVencimiento: '2027-06-30',
    },
    rif: {
      rif: 'J-40123456-7',
      razonSocial: null,
    },
    compra_venta: {
      nombreComprador: 'Pedro',
      apellidoComprador: 'Ficticio',
      identificacionComprador: '20111222',
      tipoDocComprador: 'V',
      propietarioAnterior: 'Ana Prueba',
      identificacionPropietarioAnterior: '9888777',
      tipoDocPropietarioAnterior: 'V',
      placa: 'AE123KT',
      marca: 'Toyota',
      modelo: 'Corolla',
      anio: '2020',
      serial: 'VIN20TOYCO2020001',
      color: 'Plateado',
    },
  };
  return mock[docType === 'cedula_rep_legal' ? 'cedula' : docType] || {};
}

/**
 * Dispatcher principal de OCR.
 *
 * @param {object} file       Objeto file de multer (con path, mimetype, size).
 * @param {string} docType    cedula | licencia | certificado | rif.
 * @returns {Promise<{provider:string, fields:object, meta?:object, error?:string}>}
 */
function readTarjetaPlanFromRequest(tarjetaHints) {
  if (!tarjetaHints || typeof tarjetaHints !== 'object') return null;
  const { resolveTarjetaPlanVehicleKind } = require('../lib/tarjetaPlanVehicle');
  return resolveTarjetaPlanVehicleKind({
    cplan: tarjetaHints.cplan,
    cproducto: tarjetaHints.cproducto,
    nombreProducto: tarjetaHints.nombreProducto,
  });
}

async function runOcr(file, docType, tarjetaHints, opts = {}) {
  const isRepLegal = docType === 'cedula_rep_legal';
  const aceptaRif = isRepLegal ? false : opts.aceptaRif === true;
  // rifSoloNatural: slot de titular/asegurado/beneficiario de personas → solo RIF V/E (persona natural).
  const rifSoloNatural = opts.rifSoloNatural === true;
  if (!VALID_DOC_TYPES.includes(docType)) {
    throw new Error(`Tipo de documento invalido: ${docType}`);
  }
  // Soporte: no hay extraccion ni validacion de tipo; el archivo queda guardado para revision humana.
  if (docType === 'soporte' || Object.hasOwn(SUPPORT_DOC_LABELS, docType)) {
    return { provider: 'none', fields: {} };
  }

  const provider = (process.env.OCR_PROVIDER || 'mock').toLowerCase();

  if (provider === 'gemini') {
    try {
      const gemini = require('./geminiProvider');
      const ocrDocType = isRepLegal ? 'cedula' : docType;
      const result = await gemini.extract(file.path, file.mimetype, ocrDocType, {
        aceptaRif,
        ...(opts.lecturaPath ? { lecturaPath: opts.lecturaPath } : {}),
        // Solo el monitor de expedientes la manda (pro primero); emisión usa la cadena por defecto.
        ...(Array.isArray(opts.modelChain) && opts.modelChain.length ? { modelChain: opts.modelChain } : {}),
      });

      const chainSummary = (result.meta.chainAttempts || [])
        .map(a => `${a.model}(${a.criticalOk ? 'ok' : a.error ? 'err' : 'partial'})`)
        .join(' -> ');
      console.log(
        `[OCR] gemini OK (${result.meta.elapsedMs} ms) docType=${docType} ` +
        `model=${result.meta.model}${chainSummary ? ` chain=[${chainSummary}]` : ''}`
      );

      // Validacion: el header del documento debe coincidir con el slot solicitado.
      const nautical = Object.hasOwn(nauticalLabels, docType);
      if (nautical) result.fields = normalizeNauticalFields(result.fields);
      const detected = result.fields && result.fields.documentoTipo;
      const tipoPJ = String(result.fields?.tipoDoc || '').toUpperCase();
      if (rifSoloNatural && ['J', 'G', 'C'].includes(tipoPJ)) {
        console.warn(`[OCR] RIF jurídico (${tipoPJ}) en slot de persona natural docType=${docType}`);
        return {
          provider: 'gemini',
          fields: null,
          meta: result.meta,
          mismatch: {
            expected: docType,
            detected: 'rif',
            expectedLabel: 'Cédula, pasaporte o RIF personal (V/E)',
            detectedLabel: 'RIF de empresa',
            message:
              'El titular, asegurado o beneficiario debe ser persona natural: ' +
              'sube su cédula, pasaporte o RIF personal (V/E). El RIF de empresa (J/G/C) solo va como tomador.',
          },
        };
      }
      if (detected && !docTypeMatchesSlot(docType, detected, result.fields, aceptaRif)) {
        const expectedLabel = DOC_TYPE_LABELS[docType] || docType;
        const detectedLabel = DOC_TYPE_LABELS[detected] || detected;
        console.warn(
          `[OCR] mismatch docType: expected=${docType} detected=${detected} model=${result.meta.model}`
        );
        return {
          provider: 'gemini',
          fields: null,
          meta: result.meta,
          mismatch: {
            expected: docType,
            detected,
            expectedLabel,
            detectedLabel,
            message:
              `El documento subido parece ser un(a) "${detectedLabel}", ` +
              `pero el sistema esperaba un(a) "${expectedLabel}". ` +
              'Por favor sube el archivo correcto en este espacio.',
          },
        };
      }

      const planKind = docType === 'certificado' ? readTarjetaPlanFromRequest(tarjetaHints) : null;
      if (planKind && result.fields) {
        const { validateCertificadoForTarjetaPlan } = require('../lib/tarjetaPlanVehicle');
        const planCheck = validateCertificadoForTarjetaPlan(planKind, result.fields);
        if (!planCheck.ok) {
          console.warn(
            `[OCR] plan vehicle mismatch: plan=${planKind} docType=${docType} ` +
            `cplan=${tarjetaHints?.cplan || ''}`,
          );
          return {
            provider: 'gemini',
            fields: null,
            meta: result.meta,
            planMismatch: {
              message: planCheck.message,
              planKind,
            },
          };
        }
      }

      if (docType === 'factura' && result.fields) {
        const { validateFacturaItemLaMundial } = require('../lib/facturaLaMundial');
        const facturaCheck = validateFacturaItemLaMundial(result.fields);
        if (!facturaCheck.ok) {
          console.warn(
            `[OCR] factura sin item La Mundial: nfactura=${result.fields.nfactura || ''} ` +
            `rif=${result.fields.rifComercio || ''} model=${result.meta.model}`,
          );
          return {
            provider: 'gemini',
            fields: null,
            meta: result.meta,
            facturaInvalida: { message: facturaCheck.message },
          };
        }
      }

      // Limpiamos el campo interno de validacion antes de devolver al frontend.
      if (!nautical && result.fields && 'documentoTipo' in result.fields) {
        delete result.fields.documentoTipo;
      }

      return {
        provider: 'gemini',
        detected,
        fields: result.fields,
        meta: result.meta,
      };
    } catch (err) {
      // Gemini falló (red, cuota, cadena agotada): no devolver mock.
      // La ruta responde 503 y el front deja el slot en error (rojo).
      console.error(`[OCR] gemini fallo. docType=${docType} error=${err.message}`);
      return {
        provider: 'gemini',
        fields: {},
        ocrFailed: true,
        error: err.message,
        // Modelos que se intentaron (auditoría del monitor de expedientes).
        ...(Array.isArray(err.chainAttempts) ? { meta: { chainAttempts: err.chainAttempts } } : {}),
      };
    }
  }

  // Default: mock con un pequeno delay para simular procesamiento.
  await new Promise((resolve) => setTimeout(resolve, 300 + Math.random() * 700));
  return {
    provider: 'mock',
    fields: simulateOcr(docType),
  };
}

module.exports = {
  validateDocument,
  simulateOcr,
  docTypeMatchesSlot,
  runOcr,
  VALID_DOC_TYPES,
  DOC_TYPE_LABELS,
  SUPPORT_DOC_LABELS,
};


/**
 * Rutas del modulo OCR.
 *
 * Solo expone los endpoints relacionados con la lectura de documentos.
 * No tiene dependencias con otros modulos: el response es un contrato
 * estable que el frontend transforma en un mensaje de bus si se desea.
 */
const express = require('express');
const fs      = require('fs/promises');
const crypto  = require('crypto');
const multer  = require('multer');
const path    = require('path');
const sharp   = require('sharp');
const { v4: uuidv4 } = require('uuid');
const { validateDocument, runOcr, VALID_DOC_TYPES } = require('../services/documentService');
const expedienteFs = require('../lib/expedienteFs');
const { recortarDocumento } = require('../services/documentCrop');
const { imagenesAPdf } = require('../lib/imagenesAPdf');

const { validarVencimientoCedula } = require('../lib/vencimientoCedula');
const router = express.Router();

function resolveEmpresaNombre(req) {
  const fromReq = req.empresa?.nombre;
  const fromBody = req.body?.empresaNombre;
  const fallback = process.env.EXPEDIENTE_EMPRESA_FALLBACK || '';
  return expedienteFs.sanitizeFolderName(
    fromReq || fromBody || fallback,
    req.empresa?.id ? `empresa-${req.empresa.id}` : 'empresa-sin-nombre',
  );
}

function cedulaFromOcrFields(fields) {
  if (!fields || typeof fields !== 'object') return '';
  return expedienteFs.sanitizeCedula(
    fields.identificacion ?? fields.cedula ?? fields.numeroDocumento ?? fields.rif,
  );
}

/** Extensión del archivo temporal según el MIME aceptado por fileFilter. */
const EXTENSION_POR_MIME = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'application/pdf': '.pdf',
};

// Temporal: multer deja el archivo en _tmp; luego placePending lo mueve al expediente.
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    const dir = path.join(expedienteFs.uploadRoot(), '_tmp');
    require('fs').mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  // Extensión según el MIME permitido (fileFilter), nunca la del nombre del cliente: un
  // «cedula.html» no puede quedar guardado (ni servido por /files) como HTML.
  filename: (_req, file, cb) => cb(null, `${uuidv4()}${EXTENSION_POR_MIME[file.mimetype] || '.bin'}`),
});

const fileFilter = (_req, file, cb) => {
  const allowed = [
    'image/jpeg', 'image/jpg', 'image/png', 'image/webp',
    'image/heic', 'image/heif',
    'application/pdf',
  ];
  if (allowed.includes(file.mimetype)) cb(null, true);
  else cb(new Error(`Tipo de archivo no permitido: ${file.mimetype}. Usa JPG, PNG, HEIC o PDF.`));
};

const upload = multer({
  storage, fileFilter,
  limits: { fileSize: parseInt(process.env.UPLOAD_MAX_SIZE_MB, 10) * 1024 * 1024 || 25 * 1024 * 1024 },
});

// ── Normalizacion de imagen para OCR optimo ─────────────────────────────
async function normalizeImage(filePath, mimetype) {
  const HEIC = ['image/heic', 'image/heif'];
  const IMG  = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', ...HEIC];
  if (!IMG.includes(mimetype)) return { filePath, mimetype };

  const out = filePath.replace(/(\.[^.]+)?$/, '_norm.webp');
  await sharp(await fs.readFile(filePath))
    .rotate()
    .resize(2000, 2000, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .normalise()
    .sharpen({ sigma: 0.6 })
    .webp({ quality: 80, effort: 6 })
    .toFile(out);

  if (filePath !== out) await fs.unlink(filePath).catch(() => {});
  return { filePath: out, mimetype: 'image/webp' };
}

async function discardUpload(...paths) {
  for (const p of paths) {
    if (!p) continue;
    try { await fs.unlink(p); } catch { /* ya no está */ }
  }
}

/** Páginas máximas del documento de compra-venta fotografiado (iTop R-095526). */
const MAX_PAGINAS_COMPRA_VENTA = 8;
/** Tipos que aceptan varias fotos en una misma subida (se unen en un PDF). */
const TIPOS_VARIAS_PAGINAS = new Set(['compra_venta']);

/**
 * Varias fotos del mismo documento → un solo PDF en _tmp (una página por foto, en el orden recibido).
 * Devuelve un objeto con la forma del `req.file` de multer para seguir el flujo normal.
 * @param {Array<{ path: string, mimetype: string, originalname?: string }>} files
 */
async function unirPaginasEnPdf(files) {
  const buf = await imagenesAPdf(files.map((f) => f.path));
  const out = path.join(expedienteFs.uploadRoot(), '_tmp', `${uuidv4()}.pdf`);
  await fs.writeFile(out, buf);
  await discardUpload(...files.map((f) => f.path));
  const base = String(files[0].originalname || 'documento').replace(/\.[^.]+$/, '');
  return { path: out, mimetype: 'application/pdf', size: buf.length, originalname: `${base}.pdf` };
}

/**
 * @openapi
 * /api/documents/upload:
 *   post:
 *     tags: [Documentos]
 *     summary: Sube y analiza un documento con OCR
 *     description: |
 *       Recibe un archivo de imagen o PDF, lo normaliza (escala, contraste, orientación)
 *       y extrae los campos mediante Google Gemini 2.5 Pro.
 *
 *       **Tipos de documento soportados:**
 *       - `cedula` — Cédula de identidad venezolana (V / E)
 *       - `licencia` — Licencia de conducir
 *       - `certificado` — Certificado de circulación del vehículo
 *       - `certificado_medico` — Certificado médico vial
 *       - `rif` — RIF (persona natural o jurídica)
 *       - `compra_venta` — Documento de compra-venta del vehículo (PDF o hasta 8 fotos, que se unen en un PDF)
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [file, docType]
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *                 description: Imagen (JPG, PNG, WEBP, HEIC) o PDF. Máx 25 MB.
 *               docType:
 *                 type: string
 *                 enum: [cedula, licencia, certificado, certificado_medico, rif, pasaporte, factura, soporte, compra_venta, embarcacion, renave, navegabilidad]
 *                 description: Tipo de documento que se está subiendo
 *               soloLeer:
 *                 type: boolean
 *                 default: false
 *                 description: true o 1 devuelve solo los campos leídos; el archivo se borra y no se guarda en el expediente (pendiente/). Para precargar formularios sin emitir una póliza.
 *               rechazarCedulaVencida:
 *                 type: boolean
 *                 default: false
 *                 description: Para cedula, true o 1 rechaza con 422 una cédula venezolana vencida o con vencimiento ilegible.
 *               validarCertificadoMedico:
 *                 type: boolean
 *                 default: false
 *                 description: Para certificado_medico, true o 1 activa la lectura OCR y la comprobación del tipo. Por defecto se archiva como certificado médico para revisión manual.
 *     responses:
 *       200:
 *         description: Documento procesado exitosamente
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:     { type: boolean, example: true }
 *                 message:     { type: string, example: 'Documento procesado exitosamente.' }
 *                 docType:     { type: string, example: 'cedula' }
 *                 file:
 *                   $ref: '#/components/schemas/DocumentFile'
 *                 ocr:
 *                   $ref: '#/components/schemas/OcrResult'
 *                 ocrProvider: { type: string, example: 'gemini' }
 *                 ocrFailed:   { type: boolean, description: 'true si el OCR no pudo leer el documento' }
 *       400:
 *         description: Parámetros faltantes o inválidos
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       413:
 *         description: Archivo demasiado grande (supera 25 MB)
 *       422:
 *         description: Archivo inválido, tipo o plan incompatible, o vencimiento de cédula rechazado.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:       { type: boolean, example: false }
 *                 code:          { type: string, example: 'DOC_TYPE_MISMATCH' }
 *                 message:       { type: string }
 *                 expected:      { type: string, example: 'cedula' }
 *                 detected:      { type: string, example: 'licencia' }
 *                 expectedLabel: { type: string, example: 'Cédula de identidad' }
 *                 detectedLabel: { type: string, example: 'Licencia de conducir' }
 *       503:
 *         description: Gemini no respondió (red, cuota o cadena agotada). El archivo no se guarda.
 *       500:
 *         description: Error interno del servidor
 */
// Varias fotos (campo `file` repetido) solo para el documento de compra-venta; el resto sigue con un archivo.
router.post('/documents/upload', upload.array('file', MAX_PAGINAS_COMPRA_VENTA), async (req, res) => {
  const recibidos = Array.isArray(req.files) ? req.files : [];
  let lecturaPath = null;
  try {
    if (!recibidos.length) return res.status(400).json({ success: false, message: 'No se recibio ningun archivo.' });

    const { docType } = req.body;
    if (!docType || !VALID_DOC_TYPES.includes(docType) || (recibidos.length > 1 && !TIPOS_VARIAS_PAGINAS.has(docType))) {
      await discardUpload(...recibidos.map((f) => f.path));
      if (!docType) return res.status(400).json({ success: false, message: 'El campo docType es requerido.' });
      if (!VALID_DOC_TYPES.includes(docType)) {
        return res.status(400).json({ success: false, message: `Tipo invalido: ${docType}` });
      }
      return res.status(400).json({ success: false, message: 'Sube un solo archivo para este documento.' });
    }
    if (recibidos.length > 1) {
      // Un PDF ya trae sus páginas: no se mezcla con fotos.
      if (recibidos.some((f) => f.mimetype === 'application/pdf')) {
        await discardUpload(...recibidos.map((f) => f.path));
        return res.status(400).json({
          success: false,
          message: 'Para varias páginas sube solo fotos, o un único PDF con todo el documento.',
        });
      }
      req.file = await unirPaginasEnPdf(recibidos);
    } else {
      req.file = recibidos[0];
    }

    // Antes de normalizeImage, que reduce la foto y borra el original.
    lecturaPath = await recortarDocumento(req.file.path, req.file.mimetype, docType);

    const normalized = await normalizeImage(req.file.path, req.file.mimetype);
    const file = { ...req.file, path: normalized.filePath, mimetype: normalized.mimetype };

    const validation = validateDocument(file, docType);
    if (!validation.valid) return res.status(422).json({ success: false, message: validation.message });

    const tarjetaHints = {
      cplan: req.body?.tarjetaCplan,
      cproducto: req.body?.tarjetaCproducto,
      nombreProducto: req.body?.tarjetaNombreProducto,
    };

    // aceptaRif=1: el producto acepta RIF de empresa en el slot de cédula (patrimoniales).
    const aceptaRif = String(req.body?.aceptaRif ?? '') === '1';
    // rifSoloNatural=1: slot de persona natural (titular/beneficiario de personas): rechaza RIF J/G/C.
    const rifSoloNatural = String(req.body?.rifSoloNatural ?? '') === '1';
    // soloLeer=1: solo se lee; el archivo se borra y no entra al expediente (ver más abajo).
    const soloLeer = ['1', 'true'].includes(String(req.body?.soloLeer ?? ''));
    const rechazarCedulaVencida = ['1', 'true'].includes(req.body.rechazarCedulaVencida);
    const validarCertificadoMedico = ['1', 'true'].includes(req.body.validarCertificadoMedico);
    const tipoLectura = docType === 'certificado_medico' && !validarCertificadoMedico ? 'soporte' : docType;
    const ocrResult = await runOcr(file, tipoLectura, tarjetaHints, { aceptaRif, rifSoloNatural, lecturaPath });

    let fileHash = null;
    try {
      const buf = await fs.readFile(normalized.filePath);
      fileHash = crypto.createHash('sha256').update(buf).digest('hex');
    } catch {
      /* hash opcional */
    }

    if (ocrResult.mismatch) {
      await discardUpload(normalized.filePath, req.file.path);
      return res.status(422).json({
        success: false,
        code: 'DOC_TYPE_MISMATCH',
        message: ocrResult.mismatch.message,
        expected: ocrResult.mismatch.expected,
        detected: ocrResult.mismatch.detected,
        expectedLabel: ocrResult.mismatch.expectedLabel,
        detectedLabel: ocrResult.mismatch.detectedLabel,
        ocrProvider: ocrResult.provider,
        ...(ocrResult.meta ? { ocrMeta: ocrResult.meta } : {}),
      });
    }

    if (ocrResult.planMismatch) {
      await discardUpload(normalized.filePath, req.file.path);
      return res.status(422).json({
        success: false,
        code: 'PLAN_VEHICLE_MISMATCH',
        message: ocrResult.planMismatch.message,
        planKind: ocrResult.planMismatch.planKind,
        ocrProvider: ocrResult.provider,
        ...(ocrResult.meta ? { ocrMeta: ocrResult.meta } : {}),
      });
    }

    if (ocrResult.facturaInvalida) {
      await discardUpload(normalized.filePath, req.file.path);
      return res.status(422).json({
        success: false,
        code: 'FACTURA_SIN_ITEM_LA_MUNDIAL',
        message: ocrResult.facturaInvalida.message,
        ocrProvider: ocrResult.provider,
        ...(ocrResult.meta ? { ocrMeta: ocrResult.meta } : {}),
      });
    }

    if (ocrResult.ocrFailed) {
      await discardUpload(normalized.filePath, req.file.path);
      return res.status(503).json({
        success: false,
        code: 'OCR_PROVIDER_FAILED',
        message: 'No pudimos leer el documento. Revisa la conexión e inténtalo de nuevo.',
        ocrFailed: true,
        ocrProvider: ocrResult.provider,
        ...(ocrResult.error ? { ocrError: ocrResult.error } : {}),
        ...(ocrResult.meta ? { ocrMeta: ocrResult.meta } : {}),
      });
    }

    // soloLeer=1: devuelve lo leído y nada más. Lo usa quien precarga un formulario sin emitir póliza (p. ej. la ficha del
    // reasegurador en Reaseguro): el archivo se borra y no se guarda en pendiente/ ni se mezcla con los expedientes de pólizas.
    // Va después de los rechazos por tipo, plan y fallo de lectura: ninguno de ellos devuelve un éxito con datos vacíos.
    if (soloLeer) {
      await discardUpload(normalized.filePath, req.file.path);
      return res.status(200).json({
        success: true,
        message: 'Documento leído (no se guardó).',
        docType,
        soloLeer: true,
        ocr: ocrResult.fields,
        ocrProvider: ocrResult.provider,
        ...(ocrResult.meta ? { ocrMeta: ocrResult.meta } : {}),
      });
    }

    if (docType === 'cedula' && rechazarCedulaVencida) {
      const error = validarVencimientoCedula(ocrResult);
      if (error) {
        await discardUpload(normalized.filePath, req.file.path);
        return res.status(422).json({ success: false, ...error, ocrProvider: ocrResult.provider });
      }
    }

    const empresaNombre = resolveEmpresaNombre(req);
    const cedula = expedienteFs.sanitizeCedula(req.body?.cedulaTitular)
      || cedulaFromOcrFields(ocrResult.fields);
    const placed = await expedienteFs.placePending(normalized.filePath, {
      empresaNombre,
      cedula,
      docType,
    });
    const carnetBinacional =
      docType === 'certificado'
      && ocrResult.fields?.tipoCarnet === 'binacional'
      && ocrResult.fields?.tipoPlaca === 'binacional';
    const firmada = require('../lib/filesFirma').urlFirmadaDeAbs(placed.absPath);
    const viewUrl = firmada ? firmada.url : null;
    return res.status(200).json({
      success: true,
      message: 'Documento procesado exitosamente.',
      docType,
      file: {
        id: uuidv4(),
        name: req.file.originalname,
        size: req.file.size,
        mimeType: normalized.mimetype,
        url: placed.url,
      },
      ...(viewUrl ? { viewUrl } : {}),
      ocr: ocrResult.fields,
      ocrProvider: ocrResult.provider,
      ...(fileHash ? { hash: fileHash, metadata: { docType, hash: fileHash, uploadedAt: new Date().toISOString() } } : {}),
      ...(carnetBinacional ? { carnetBinacional: true } : {}),
      ...(ocrResult.meta ? { ocrMeta: ocrResult.meta } : {}),
    });
  } catch (err) {
    console.error('[modulo-ocr/upload] error:', err);
    // Varias fotos del compra-venta: si falló la unión (foto ilegible), no dejar las páginas en _tmp.
    if (recibidos.length > 1) await discardUpload(...recibidos.map((f) => f.path));
    return res.status(500).json({ success: false, message: err.message || 'Error interno.' });
  } finally {
    if (lecturaPath) await discardUpload(lecturaPath);
  }
});

// Multer error handler
router.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ success: false, message: 'Archivo supera el limite permitido.' });
    }
    return res.status(400).json({ success: false, message: err.message });
  }
  return res.status(400).json({ success: false, message: err.message });
});

module.exports = router;
/**
 * Misma subida (tipo de archivo, MIME, tamaño) y normalización de imagen que /documents/upload,
 * reutilizadas por POST /api/internal/expedientes/documento (routes/expedienteDocumento.js).
 */
module.exports.uploadPipeline = { upload, normalizeImage, discardUpload };

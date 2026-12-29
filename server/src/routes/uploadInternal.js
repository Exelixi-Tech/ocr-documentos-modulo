/**
 * Carga interna servidor-a-servidor de documentos de soporte (sin OCR ni nexusAuth).
 * Control de acceso: unicamente la clave compartida x-expediente-key (EXPEDIENTE_INTERNAL_KEY, comparada con
 * timingSafeEqual; sin la variable responde 503). No se valida el origen: la clave debe ser identica en OCR y
 * Emision/Nexus y mantenerse secreta. Reutiliza uploadPipeline, validateDocument y expedienteFs.
 */
const crypto = require('crypto');
const express = require('express');
const fs = require('fs/promises');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const expedienteFs = require('../lib/expedienteFs');
const { validateDocument, SUPPORT_DOC_LABELS } = require('../services/documentService');
const { resolveEmpresaNombre } = require('./expedienteInternal');
const { uploadPipeline } = require('./ocr');

const router = express.Router();

function sha256(v) {
  return crypto.createHash('sha256').update(String(v)).digest();
}

/** x-expediente-key obligatorio; sin EXPEDIENTE_INTERNAL_KEY el endpoint queda apagado (503). */
function requireInternalKey(req, res, next) {
  const key = String(process.env.EXPEDIENTE_INTERNAL_KEY || '').trim();
  if (!key) {
    return res.status(503).json({
      success: false,
      code: 'EXPEDIENTE_INTERNAL_UNAVAILABLE',
      message: 'Carga interna deshabilitada (falta EXPEDIENTE_INTERNAL_KEY).',
    });
  }
  const got = String(req.headers['x-expediente-key'] || '');
  if (!got || !crypto.timingSafeEqual(sha256(got), sha256(key))) {
    return res.status(403).json({
      success: false,
      code: 'EXPEDIENTE_FORBIDDEN',
      message: 'Carga interna rechazada: x-expediente-key ausente o invalida.',
    });
  }
  return next();
}

function receiveFile(req, res, next) {
  uploadPipeline.upload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ success: false, message: 'Archivo supera el limite permitido.' });
      }
      return res.status(400).json({ success: false, message: err.message });
    }
    return res.status(400).json({ success: false, message: err.message });
  });
}

router.post('/', requireInternalKey, receiveFile, async (req, res) => {
  let normalizedPath = null;
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No se recibio ningun archivo.' });
    }

    const docType = String(req.body?.docType || '').trim();
    if (!docType || !Object.hasOwn(SUPPORT_DOC_LABELS, docType)) {
      await uploadPipeline.discardUpload(req.file.path);
      return res.status(400).json({
        success: false,
        message: docType ? `Tipo invalido: ${docType}` : 'El campo docType es requerido.',
      });
    }

    const normalized = await uploadPipeline.normalizeImage(req.file.path, req.file.mimetype);
    normalizedPath = normalized.filePath;
    const file = { ...req.file, path: normalized.filePath, mimetype: normalized.mimetype };

    const validation = validateDocument(file, docType);
    if (!validation.valid) {
      await uploadPipeline.discardUpload(normalized.filePath, req.file.path);
      return res.status(422).json({ success: false, message: validation.message });
    }

    const buf = await fs.readFile(normalized.filePath);
    const hash = crypto.createHash('sha256').update(buf).digest('hex');

    const empresaNombre = resolveEmpresaNombre(req, req.body || {});
    const cedula = expedienteFs.sanitizeCedula(req.body?.cedulaTitular);
    const placed = await expedienteFs.placePending(normalized.filePath, {
      empresaNombre,
      cedula,
      docType,
    });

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
      hash,
    });
  } catch (err) {
    await uploadPipeline.discardUpload(normalizedPath, req.file?.path);
    console.error('[modulo-ocr/upload-internal] error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Error interno.' });
  }
});

module.exports = router;

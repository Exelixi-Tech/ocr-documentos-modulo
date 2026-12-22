import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'vite';

test('documentos de embarcaciones desde metadatos, URL y SSO', async t => {
  const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true }, appType: 'custom' });
  t.after(() => vite.close());
  const { getDefaultRequiredDocs, areDocumentsComplete } = await vite.ssrLoadModule('/src/lib/wizard-navigation.ts');
  const { buildOcrHandoff } = await vite.ssrLoadModule('/src/lib/exelixi-handoff.ts');
  const { isValidNauticalOcr, isDocOcrDataValid } = await vite.ssrLoadModule('/src/lib/identificacion.ts');
  const required = ['cedula', 'embarcacion', 'renave'];
  const defaults = meta => getDefaultRequiredDocs('patrimoniales', meta);
  for (const meta of [{ cproducto: 'EMB' }, { cproducto: ' emb ' }, { xform: 'FormEmbarcaciones' }]) {
    assert.deepEqual(defaults(meta), required);
    assert.deepEqual(getDefaultRequiredDocs('rcv', meta), ['cedula', 'certificado']);
    assert.deepEqual(getDefaultRequiredDocs('funerario', meta), ['cedula', 'cedula_titular']);
  }
  assert.deepEqual(defaults({ cproducto: '89', cramo: 20 }), ['cedula']);
  const location = { search: '?xform=EMBARCACIONES' };
  globalThis.window = { location };
  t.after(() => { delete globalThis.window; });
  assert.deepEqual(defaults(), required);
  const payload = Buffer.from(JSON.stringify({ metadata: { xform: 'embarcaciones', cproducto: 'EMB' } })).toString('base64url');
  location.search = '?nexus_token=x.' + payload + '.x';
  assert.deepEqual(defaults(), required);
  assert.deepEqual(defaults({ cproducto: '89' }), ['cedula']);

  const documents = { cedula: { status: 'done' } };
  const snapshot = { step: 1, ocrDone: true, requiredDocTypes: required, documents };
  assert.equal(areDocumentsComplete(snapshot), false);
  for (const slot of ['embarcacion', 'renave']) {
    documents[slot] = { status: 'done', ocr: { documentoTipo: slot, matricula: 'ARSK-CA-0145' }, hash: slot + '-hash' };
  }
  assert.equal(areDocumentsComplete(snapshot), true);
  documents.navegabilidad = { status: 'done', ocr: { fechaVencimiento: '2027-10-07' }, hash: 'optional-hash' };
  const handoff = buildOcrHandoff('patrimoniales', documents);
  for (const slot of ['embarcacion', 'renave', 'navegabilidad']) {
    assert.deepEqual(handoff.ocrData[slot], documents[slot].ocr);
    assert.equal(handoff.documentHashes[slot], documents[slot].hash);
    for (const ocr of [undefined, null, {}, { documentoTipo: slot }, { matricula: 'N/A', nombreEmbarcacion: 'NULL' }]) {
      assert.equal(isValidNauticalOcr(slot, ocr), false);
      assert.equal(isDocOcrDataValid(slot, { status: 'done', ocr }), false);
    }
    for (const ocr of [{ matricula: 'ARSK-CA-0145' }, { nombreEmbarcacion: 'ANGEL FALLS' }]) {
      assert.equal(isValidNauticalOcr(slot, ocr), true);
      assert.equal(isDocOcrDataValid(slot, { status: 'done', ocr }), true);
      assert.equal(isDocOcrDataValid(slot, { status: 'error', ocr }), false);
    }
  }
  for (const field of ['fechaVencimiento', 'areaNavegacion', 'tipoEmbarcacion', 'arqueoBruto', 'arqueoNeto', 'puertoBase']) {
    const ocr = { [field]: field === 'fechaVencimiento' ? '2027-10-07' : 'dato legible' };
    assert.equal(isValidNauticalOcr('navegabilidad', ocr), true);
    assert.equal(isDocOcrDataValid('navegabilidad', { status: 'done', ocr }), true);
    assert.equal(isValidNauticalOcr('embarcacion', ocr), false);
    assert.equal(isValidNauticalOcr('renave', ocr), false);
  }
  documents.embarcacion.ocr = {};
  assert.equal(isDocOcrDataValid('embarcacion', documents.embarcacion), false);
  assert.equal(isValidNauticalOcr('cedula', { matricula: 'ARSK-CA-0145' }), false);

  const {
    getEmbarcacionesStep1Docs,
    EMBARCACIONES_REQUIRED_DOCS,
    EMBARCACIONES_OPTIONAL_DOCS,
    EMBARCACIONES_SUPPORT_DOCS,
  } = await vite.ssrLoadModule('/src/lib/embarcaciones.ts');

  assert.deepEqual(EMBARCACIONES_REQUIRED_DOCS, ['cedula', 'embarcacion', 'renave']);
  assert.deepEqual(EMBARCACIONES_OPTIONAL_DOCS, ['navegabilidad']);
  assert.deepEqual(EMBARCACIONES_SUPPORT_DOCS, [
    'acta_constitutiva',
    'recibo_servicio',
    'referencia_bancaria',
    'declaracion_islr',
  ]);

  // Estado inicial (sin cédula procesada)
  for (const doc of [undefined, null, { status: 'idle' }, { status: 'error' }, { status: 'processing' }]) {
    assert.deepEqual(getEmbarcacionesStep1Docs(doc), {
      required: ['cedula', 'embarcacion', 'renave'],
      optional: ['navegabilidad'],
    });
  }

  // Persona Natural (V, E, P, y done sin tipo PJ)
  for (const cedulaDoc of [
    { status: 'done', ocr: { tipoDoc: 'V', identificacion: '18456329' } },
    { status: 'done', ocr: { tipoDoc: 'E', identificacion: '81234567' } },
    { status: 'done', ocr: { tipoDoc: 'P', identificacion: 'EM2849387' } },
    { status: 'done', ocr: { rif: 'V-18456329-0' } },
    { status: 'done', ocr: {} },
    { status: 'done' },
  ]) {
    assert.deepEqual(getEmbarcacionesStep1Docs(cedulaDoc), {
      required: ['cedula', 'rif', 'embarcacion', 'renave'],
      optional: ['navegabilidad'],
    });
  }

  // Persona Jurídica (J, G, C vía tipoDoc o prefijo de rif/identificacion)
  for (const cedulaDoc of [
    { status: 'done', ocr: { tipoDoc: 'J', rif: 'J-40123456-7' } },
    { status: 'done', ocr: { tipoDoc: 'G', rif: 'G-20001234-5' } },
    { status: 'done', ocr: { tipoDoc: 'C', rif: 'C-30123456-0' } },
    { status: 'done', ocr: { rif: 'J-40123456-7' } },
    { status: 'done', ocr: { rif: 'G200012345' } },
    { status: 'done', ocr: { identificacion: 'C-30123456-0' } },
  ]) {
    assert.deepEqual(getEmbarcacionesStep1Docs(cedulaDoc), {
      required: ['cedula', 'acta_constitutiva', 'cedula_rep_legal', 'embarcacion', 'renave'],
      optional: ['navegabilidad'],
    });
  }

  // Validación de documentos de soporte y cédula del representante legal
  for (const supportDoc of EMBARCACIONES_SUPPORT_DOCS) {
    assert.equal(isDocOcrDataValid(supportDoc, { status: 'done', ocr: {}, file: { url: '/files/doc.pdf' } }), true);
    assert.equal(isDocOcrDataValid(supportDoc, { status: 'done', ocr: {} }), false);
    assert.equal(isDocOcrDataValid(supportDoc, { status: 'idle', file: { url: '/files/doc.pdf' } }), false);
  }
  assert.equal(
    isDocOcrDataValid('cedula_rep_legal', {
      status: 'done',
      ocr: { tipoDoc: 'V', identificacion: '18456329', nombre: 'Maria', apellido: 'Fernandez' },
    }),
    true,
  );
  assert.equal(
    isDocOcrDataValid('cedula_rep_legal', {
      status: 'done',
      ocr: { tipoDoc: 'V', identificacion: '12345', nombre: 'Maria' },
    }),
    false,
  );
  assert.equal(
    isDocOcrDataValid('cedula_rep_legal', {
      status: 'done',
      ocr: { tipoDoc: 'J', rif: 'J-40123456-7', identificacion: '401234567', razonSocial: 'EMPRESA CA' },
    }),
    false,
  );

  // Contador Paso 1 para PJ: los 5 obligatorios (incluyendo acta_constitutiva) completan 5 de 5
  const pjDocs = {
    cedula: { status: 'done', ocr: { tipoDoc: 'J', rif: 'J-40123456-7', razonSocial: 'EMPRESA CA' } },
    acta_constitutiva: { status: 'done', ocr: {}, file: { url: '/files/acta.pdf' } },
    cedula_rep_legal: { status: 'done', ocr: { tipoDoc: 'V', identificacion: '18456329', nombre: 'Maria', apellido: 'Fernandez' } },
    embarcacion: { status: 'done', ocr: { matricula: 'ARSK-CA-0145' } },
    renave: { status: 'done', ocr: { nombreEmbarcacion: 'ANGEL FALLS' } },
  };
  const { required: pjRequired } = getEmbarcacionesStep1Docs(pjDocs.cedula);
  assert.equal(pjRequired.length, 5);
  assert.equal(pjRequired.filter((d) => isDocOcrDataValid(d, pjDocs[d])).length, 5);
});

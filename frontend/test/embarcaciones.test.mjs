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
});

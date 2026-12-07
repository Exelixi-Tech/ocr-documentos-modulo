const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { extraerFirmaDeCedula } = require('../src/services/firmaCedulaExtractor');

async function crearPdf(contenidos, opciones = '') {
  const { PDFDocument } = await import('mupdf');
  const documento = new PDFDocument();
  try {
    for (const contenido of contenidos) {
      const pagina = documento.addPage([0, 0, 1000, 640], 0, {}, contenido);
      documento.insertPage(-1, pagina);
      pagina.destroy();
    }
    const salida = documento.saveToBuffer(opciones);
    try {
      return Buffer.from(salida.asUint8Array());
    } finally {
      salida.destroy();
    }
  } finally {
    documento.destroy();
  }
}

test('procesa cédulas en PDF con el respaldo geométrico', async (t) => {
  const clave = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  t.after(() => { if (clave !== undefined) process.env.GEMINI_API_KEY = clave; });
  const trazo = '4 w 60 320 m 90 360 108 340 145 353 c 170 325 l 208 350 l 230 330 l 278 345 l S';
  const pdf = await crearPdf(['', trazo]);
  const firma = await extraerFirmaDeCedula(pdf);
  assert.equal(firma.disponible, true, firma.motivo);
  assert.match(firma.imagen, /^data:image\/png;base64,/);
  const png = Buffer.from(firma.imagen.split(',')[1], 'base64');
  assert.equal(createHash('sha256').update(png).digest('hex'), firma.hashFirma);
  assert.deepEqual(await extraerFirmaDeCedula(pdf), firma);
  for (const entrada of [
    await crearPdf(['']),
    await crearPdf([trazo], 'encrypt=aes-256,user-password=prueba'),
    Buffer.from('%PDF-1.7\n'),
  ]) {
    const resultado = await extraerFirmaDeCedula(entrada);
    assert.equal(resultado.disponible, false);
    assert.equal(resultado.imagen, null);
    assert.ok(resultado.motivo);
  }
});

/**
 * iTop R-095526: documento de compra-venta de un vehículo usado (el certificado sigue a nombre de quien
 * vende). Se acepta en su propio espacio, se lee el comprador y el vehículo, varias fotos se unen en un
 * solo PDF y se guarda en pendiente/ sin pisar nada. Datos ficticios; sin llamadas reales a Gemini.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'compra-venta-'));
process.env.EXPEDIENTES_ROOT = ROOT;
delete process.env.EXPEDIENTE_EMPRESA_FALLBACK;
delete process.env.UPLOAD_MAX_SIZE_MB;

const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const express = require('express');

const { docTypeMatchesSlot, VALID_DOC_TYPES, DOC_TYPE_LABELS } = require('../src/services/documentService');
const {
  normalizeCompraVentaFields,
  hasMinimumCompraVentaFields,
  missingCompraVentaFields,
} = require('../src/services/compraVentaDocument');
const { imagenesAPdf } = require('../src/lib/imagenesAPdf');
const expedienteFs = require('../src/lib/expedienteFs');

const LECTURA = {
  nombreComprador: 'Pedro Luis',
  apellidoComprador: 'Ficticio Prueba',
  identificacionComprador: 'V-20.111.222',
  propietarioAnterior: 'Ana Ejemplo',
  identificacionPropietarioAnterior: 'V-9.888.777',
  placa: 'ab-123 cd',
  serial: '8xbba42e6er000001',
  serialMotor: '1zz-b000001',
  marca: 'TOYOTA',
  modelo: 'COROLLA',
  anio: '2014 / 2014',
  color: 'null',
};

test('compra_venta es un tipo válido con su etiqueta', () => {
  assert.ok(VALID_DOC_TYPES.includes('compra_venta'));
  assert.equal(DOC_TYPE_LABELS.compra_venta, 'Documento de compra-venta');
});

test('normaliza comprador (tipo + dígitos), quien vende y el vehículo', () => {
  const f = normalizeCompraVentaFields({ ...LECTURA });
  assert.equal(f.identificacionComprador, '20111222');
  assert.equal(f.tipoDocComprador, 'V');
  assert.equal(f.identificacionPropietarioAnterior, '9888777');
  assert.equal(f.tipoDocPropietarioAnterior, 'V');
  assert.equal(f.placa, 'AB123CD');
  assert.equal(f.serial, '8XBBA42E6ER000001');
  assert.equal(f.serialMotor, '1ZZB000001');
  assert.equal(f.anio, '2014');
  assert.equal(f.color, null);
  assert.ok(hasMinimumCompraVentaFields(f));
});

test('RIF del comprador: tipo J y G → J', () => {
  const f = normalizeCompraVentaFields({ identificacionComprador: 'G-20000123-4' });
  assert.equal(f.tipoDocComprador, 'J');
  assert.equal(f.identificacionComprador, '200001234');
});

test('persona natural leída con su RIF: se quita el dígito verificador y el relleno', () => {
  const a = normalizeCompraVentaFields({ identificacionComprador: 'V-20111222-5' });
  assert.equal(a.identificacionComprador, '20111222');
  assert.equal(a.tipoDocComprador, 'V');
  const b = normalizeCompraVentaFields({ identificacionComprador: '201112225', tipoDocComprador: 'E' });
  assert.equal(b.identificacionComprador, '20111222');
  const c = normalizeCompraVentaFields({ identificacionPropietarioAnterior: 'V-09888777-1' });
  assert.equal(c.identificacionPropietarioAnterior, '9888777');
  // Cédula de 8 dígitos y RIF de empresa (9 dígitos) no se tocan.
  assert.equal(normalizeCompraVentaFields({ identificacionComprador: 'V-20.111.222' }).identificacionComprador, '20111222');
  assert.equal(normalizeCompraVentaFields({ identificacionComprador: 'J-40123456-7' }).identificacionComprador, '401234567');
  // Sin letra no se adivina: 9 dígitos quedan igual (podría ser un RIF J).
  assert.equal(normalizeCompraVentaFields({ identificacionComprador: '401234567' }).identificacionComprador, '401234567');
});

test('campos críticos: comprador + placa o serial', () => {
  assert.deepEqual(missingCompraVentaFields({ identificacionComprador: '20111222', placa: 'AB123CD' }).missing, []);
  assert.deepEqual(missingCompraVentaFields({ identificacionComprador: '20111222', serial: '8XBBA42E6ER000001' }).missing, []);
  assert.deepEqual(missingCompraVentaFields({ placa: 'AB123CD' }).missing, ['identificacionComprador']);
  assert.deepEqual(missingCompraVentaFields({ identificacionComprador: '20111222' }).missing, ['placa']);
});

test('espacio compra_venta: acepta «desconocido» con comprador y vehículo; rechaza otros tipos', () => {
  const f = normalizeCompraVentaFields({ ...LECTURA });
  assert.equal(docTypeMatchesSlot('compra_venta', 'compra_venta', f), true);
  assert.equal(docTypeMatchesSlot('compra_venta', 'desconocido', f), true);
  assert.equal(docTypeMatchesSlot('compra_venta', 'desconocido', { identificacionComprador: '20111222' }), false);
  assert.equal(docTypeMatchesSlot('compra_venta', 'cedula', f), false);
  // El certificado sigue sin aceptar un compra-venta en su espacio.
  assert.equal(docTypeMatchesSlot('certificado', 'compra_venta', { placa: 'AB123CD', marca: 'TOYOTA' }), false);
});

/** Foto con ruido (una foto lisa pesa menos de 2 KB y el OCR la rechaza por vacía). */
async function foto(dir, nombre) {
  const p = path.join(dir, nombre);
  const img = sharp({ create: { width: 320, height: 420, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 40 } } });
  await img.jpeg().toFile(p);
  return p;
}

/** Revisa que la tabla xref apunte al inicio de cada objeto (PDF legible por cualquier visor). */
function revisarPdf(buf) {
  const txt = buf.toString('latin1');
  assert.ok(txt.startsWith('%PDF-1.4'));
  assert.ok(txt.trimEnd().endsWith('%%EOF'));
  const startxref = Number(txt.match(/startxref\n(\d+)\n%%EOF/)[1]);
  assert.equal(txt.slice(startxref, startxref + 4), 'xref');
  const filas = txt.slice(startxref).split('\n').slice(3).filter((l) => / 00000 n $/.test(l));
  filas.forEach((fila, i) => {
    const off = Number(fila.slice(0, 10));
    assert.equal(txt.slice(off, off + `${i + 1} 0 obj`.length), `${i + 1} 0 obj`);
  });
  return txt;
}

test('varias fotos se unen en un PDF con una página por foto', async () => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'fotos-'));
  const rutas = [
    await foto(dir, 'p1.jpg'),
    await foto(dir, 'p2.jpg'),
    await foto(dir, 'p3.jpg'),
  ];
  const txt = revisarPdf(await imagenesAPdf(rutas));
  // assert.ok (no assert.match): si falla, no se imprime el PDF binario completo.
  assert.ok(/\/Type \/Pages \/Kids \[3 0 R 6 0 R 9 0 R\] \/Count 3/.test(txt));
  assert.equal((txt.match(/\/Subtype \/Image/g) || []).length, 3);
  assert.equal((txt.match(/\/ColorSpace \/Device(RGB|Gray)/g) || []).length, 3);
});

// ── Ruta /documents/upload (proveedor simulado) ─────────────────────────────

test('ruta: 3 fotos del compra-venta → un PDF en pendiente/ sin pisar; otros tipos siguen con 1 archivo', async (t) => {
  process.env.OCR_PROVIDER = 'mock';
  const router = require('../src/routes/ocr');
  const app = express();
  app.use('/api', router);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/api/documents/upload`;

  const dir = fs.mkdtempSync(path.join(ROOT, 'subida-'));
  const paginas = [
    await foto(dir, 'a.jpg'),
    await foto(dir, 'b.jpg'),
    await foto(dir, 'c.jpg'),
  ];
  const enviar = async (docType, archivos) => {
    const fd = new FormData();
    for (const a of archivos) fd.append('file', new Blob([fs.readFileSync(a.ruta)], { type: a.tipo }), a.nombre);
    fd.append('docType', docType);
    fd.append('cedulaTitular', '20111222');
    fd.append('empresaNombre', 'Empresa Prueba');
    const res = await fetch(url, { method: 'POST', body: fd });
    return { status: res.status, body: await res.json() };
  };
  const jpgs = paginas.map((ruta, i) => ({ ruta, tipo: 'image/jpeg', nombre: `pagina-${i + 1}.jpg` }));

  const r1 = await enviar('compra_venta', jpgs);
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.equal(r1.body.docType, 'compra_venta');
  assert.equal(r1.body.file.mimeType, 'application/pdf');
  assert.equal(r1.body.file.name, 'pagina-1.pdf');
  assert.equal(r1.body.ocr.identificacionComprador, '20111222');
  assert.match(r1.body.hash, /^[0-9a-f]{64}$/);
  const pendiente = path.join(ROOT, 'Empresa Prueba', '20111222', 'pendiente');
  const pdf1 = path.join(pendiente, 'compra_venta.pdf');
  revisarPdf(fs.readFileSync(pdf1));
  assert.ok(/\/Count 3/.test(fs.readFileSync(pdf1, 'latin1')));

  // Segunda subida del mismo tomador: no pisa la primera.
  const r2 = await enviar('compra_venta', jpgs.slice(0, 2));
  assert.equal(r2.status, 200);
  const nombres = fs.readdirSync(pendiente).filter((n) => n.startsWith('compra_venta')).sort();
  assert.equal(nombres.length, 2);
  assert.ok(/\/Count 3/.test(fs.readFileSync(pdf1, 'latin1')));

  // Varias fotos en otro tipo: se rechaza y no deja temporales.
  const r3 = await enviar('certificado', jpgs.slice(0, 2));
  assert.equal(r3.status, 400);
  assert.match(r3.body.message, /un solo archivo/);

  // PDF mezclado con fotos: se rechaza.
  const pdfPath = path.join(dir, 'doc.pdf');
  fs.writeFileSync(pdfPath, fs.readFileSync(pdf1));
  const r4 = await enviar('compra_venta', [jpgs[0], { ruta: pdfPath, tipo: 'application/pdf', nombre: 'doc.pdf' }]);
  assert.equal(r4.status, 400);

  // Un solo archivo de otro tipo sigue igual que antes.
  const r5 = await enviar('certificado', jpgs.slice(0, 1));
  assert.equal(r5.status, 200);
  assert.equal(r5.body.ocr.placa, 'AE123KT');

  // Páginas que no son imágenes: falla la unión y las páginas no quedan en _tmp.
  const basura = path.join(dir, 'basura.jpg');
  fs.writeFileSync(basura, Buffer.alloc(4096, 7));
  const r6 = await enviar('compra_venta', [
    { ruta: basura, tipo: 'image/jpeg', nombre: 'x1.jpg' },
    { ruta: basura, tipo: 'image/jpeg', nombre: 'x2.jpg' },
  ]);
  assert.equal(r6.status, 500);

  const tmp = path.join(ROOT, '_tmp');
  assert.deepEqual(fs.existsSync(tmp) ? fs.readdirSync(tmp) : [], []);
});

test('el compra-venta archivado conserva su nombre en la carpeta de la póliza', async () => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'arch-'));
  const src = path.join(dir, 'x.pdf');
  fs.writeFileSync(src, '%PDF-1.4 prueba');
  const placed = await expedienteFs.placePending(src, { empresaNombre: 'Empresa Prueba', cedula: '30111222', docType: 'compra_venta' });
  const r = await expedienteFs.commitExpediente({
    empresaNombre: 'Empresa Prueba',
    cedula: '30111222',
    nomenclatura: '1-26-12-1100000001',
    files: [{ url: placed.url, docType: 'compra_venta' }],
  });
  assert.deepEqual(r.saved, ['compra_venta.pdf']);
});

test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

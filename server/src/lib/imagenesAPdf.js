/**
 * Une varias fotos en un solo PDF (una página por foto), sin dependencias nuevas: sharp convierte cada
 * foto a JPEG y el PDF las incrusta tal cual (filtro DCTDecode).
 *
 * Uso: documento de compra-venta fotografiado página por página (iTop R-095526). El resultado se trata
 * igual que un PDF subido: un archivo, un hash y un solo lugar en el expediente.
 */
const sharp = require('sharp');

/** Lado mayor de cada página en píxeles (igual que la normalización de fotos del OCR). */
const MAX_PX = 2000;
/** Píxeles por pulgada con que se dimensiona la página (solo afecta el tamaño impreso). */
const DPI = 150;

/**
 * @param {string} filePath  foto (JPG, PNG, WebP o HEIC)
 * @returns {Promise<{ data: Buffer, width: number, height: number, channels: number }>}
 */
async function fotoAJpeg(filePath) {
  const { data, info } = await sharp(filePath)
    .rotate()
    .resize(MAX_PX, MAX_PX, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .jpeg({ quality: 82 })
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

/**
 * Arma el PDF con las páginas ya convertidas a JPEG.
 * @param {Array<{ data: Buffer, width: number, height: number, channels: number }>} paginas
 * @returns {Buffer}
 */
function construirPdf(paginas) {
  const partes = [];
  const offsets = [];
  let largo = 0;
  const escribir = (chunk) => {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'latin1');
    partes.push(b);
    largo += b.length;
  };
  const objeto = (num, cuerpo) => {
    offsets[num] = largo;
    escribir(`${num} 0 obj\n`);
    for (const c of [].concat(cuerpo)) escribir(c);
    escribir('\nendobj\n');
  };

  // 1 = catálogo, 2 = árbol de páginas; cada página usa 3 objetos (página, imagen, contenido).
  const n = paginas.length;
  const paginaNum = (i) => 3 + i * 3;
  escribir('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  objeto(1, '<< /Type /Catalog /Pages 2 0 R >>');
  const kids = paginas.map((_, i) => `${paginaNum(i)} 0 R`).join(' ');
  objeto(2, `<< /Type /Pages /Kids [${kids}] /Count ${n} >>`);

  paginas.forEach((p, i) => {
    const num = paginaNum(i);
    const w = Number(((p.width * 72) / DPI).toFixed(2));
    const h = Number(((p.height * 72) / DPI).toFixed(2));
    objeto(
      num,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] ` +
      `/Resources << /XObject << /Im0 ${num + 1} 0 R >> >> /Contents ${num + 2} 0 R >>`,
    );
    const espacio = p.channels === 1 ? '/DeviceGray' : '/DeviceRGB';
    objeto(num + 1, [
      `<< /Type /XObject /Subtype /Image /Width ${p.width} /Height ${p.height} ` +
      `/ColorSpace ${espacio} /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.data.length} >>\nstream\n`,
      p.data,
      '\nendstream',
    ]);
    const contenido = `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`;
    objeto(num + 2, `<< /Length ${Buffer.byteLength(contenido, 'latin1')} >>\nstream\n${contenido}\nendstream`);
  });

  const total = 3 + n * 3;
  const inicioXref = largo;
  escribir(`xref\n0 ${total}\n0000000000 65535 f \n`);
  for (let i = 1; i < total; i++) escribir(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  escribir(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${inicioXref}\n%%EOF\n`);
  return Buffer.concat(partes);
}

/**
 * @param {string[]} rutas  fotos en el orden de las páginas
 * @returns {Promise<Buffer>} PDF con una página por foto
 */
async function imagenesAPdf(rutas) {
  if (!Array.isArray(rutas) || rutas.length === 0) throw new Error('No hay páginas para unir.');
  const paginas = [];
  for (const ruta of rutas) paginas.push(await fotoAJpeg(ruta));
  return construirPdf(paginas);
}

module.exports = { imagenesAPdf, construirPdf };

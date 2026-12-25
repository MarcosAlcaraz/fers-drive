import { describe, expect, it } from 'vitest';
import {
  PREVIEW_LIMITS,
  dimensionsAllowed,
  fitWithin,
  imageDimensions,
  maxSourceBytes,
  SVG_LIMITS,
  svgAllowed,
  thumbSourceOf,
} from './limits';
import { localSkipStore } from './thumbs';
import { highlight } from './highlight';

function png(w: number, h: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  b.set(new TextEncoder().encode('IHDR'), 12);
  const v = new DataView(b.buffer);
  v.setUint32(16, w);
  v.setUint32(20, h);
  return b;
}

function jpeg(w: number, h: number): Uint8Array {
  // SOI, APP0 de 16 bytes, SOF0 con alto y ancho.
  const app0 = [0xff, 0xe0, 0, 16, ...new Array<number>(14).fill(0)];
  const sof = [
    0xff,
    0xc0,
    0,
    17,
    8,
    h >> 8,
    h & 0xff,
    w >> 8,
    w & 0xff,
    3,
    ...new Array<number>(9).fill(0),
  ];
  return new Uint8Array([0xff, 0xd8, ...app0, ...sof]);
}

function gif(w: number, h: number): Uint8Array {
  const b = new Uint8Array(32); // cabecera + descriptor de pantalla y algo más
  b.set(new TextEncoder().encode('GIF89a'));
  const v = new DataView(b.buffer);
  v.setUint16(6, w, true);
  v.setUint16(8, h, true);
  return b;
}

describe('límites de decodificación (change 13)', () => {
  it('lee las dimensiones de la cabecera sin decodificar', () => {
    expect(imageDimensions(png(4000, 3000))).toEqual({ width: 4000, height: 3000 });
    expect(imageDimensions(jpeg(640, 480))).toEqual({ width: 640, height: 480 });
    expect(imageDimensions(gif(320, 200))).toEqual({ width: 320, height: 200 });
    expect(imageDimensions(new TextEncoder().encode('<html>no soy una imagen</html>'))).toBeNull();
    expect(imageDimensions(new Uint8Array([0xff, 0xd8, 0xff]))).toBeNull();
  });

  it('rechaza bombas de píxeles y lados absurdos', () => {
    expect(dimensionsAllowed({ width: 8000, height: 6000 })).toBe(true); // 48 MP
    expect(dimensionsAllowed({ width: 10000, height: 10000 })).toBe(false); // 100 MP
    expect(dimensionsAllowed({ width: PREVIEW_LIMITS.imageMaxEdge + 1, height: 10 })).toBe(false);
    expect(dimensionsAllowed({ width: 0, height: 10 })).toBe(false);
    expect(dimensionsAllowed(null)).toBe(false);
  });

  it('ajusta sin ampliar', () => {
    expect(fitWithin({ width: 4000, height: 2000 }, 1024)).toEqual({ width: 1024, height: 512 });
    expect(fitWithin({ width: 100, height: 50 }, 256)).toEqual({ width: 100, height: 50 });
  });

  it('elige el generador por extensión (o tipo MIME sin extensión)', () => {
    expect(thumbSourceOf('foto.JPG')).toBe('image');
    expect(thumbSourceOf('foto.heic')).toBe('image');
    expect(thumbSourceOf('logo.svg')).toBe('svg');
    expect(thumbSourceOf('clip.mp4')).toBe('video');
    expect(thumbSourceOf('doc.pdf')).toBe('pdf');
    expect(thumbSourceOf('main.ts')).toBe('text');
    expect(thumbSourceOf('pagina.html')).toBe('text');
    expect(thumbSourceOf('archivo.zip')).toBeNull();
    expect(thumbSourceOf('sin-extension', 'application/pdf')).toBe('pdf');
    expect(thumbSourceOf(null)).toBeNull();
    expect(maxSourceBytes('svg')).toBeLessThan(maxSourceBytes('image'));
  });

  it('SVG con DOCTYPE o entidades: no se rasteriza', () => {
    expect(svgAllowed('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>')).toBe(true);
    expect(svgAllowed('<!DOCTYPE svg [<!ENTITY a "x">]><svg>&a;</svg>')).toBe(false);
  });
});

function box(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(body, 8);
  return out;
}
function ispe(w: number, h: number): Uint8Array {
  const body = new Uint8Array(12);
  new DataView(body.buffer).setUint32(4, w);
  new DataView(body.buffer).setUint32(8, h);
  return box('ispe', body);
}
function heif(...parts: Uint8Array[]): Uint8Array {
  const ftyp = box('ftyp', new TextEncoder().encode('heic\0\0\0\0mif1heic'));
  const meta = box('meta', new Uint8Array(parts.flatMap((p) => [...p])));
  return new Uint8Array([...ftyp, ...meta]);
}

describe('B3: ICO con PNG y HEIF/AVIF', () => {
  it('ICO: una entrada PNG declara su tamaño real en el IHDR', () => {
    const ico = new Uint8Array(6 + 16 + 33);
    ico.set([0, 0, 1, 0, 1, 0]);
    ico.set([0, 0], 6); // 0 = «256»
    new DataView(ico.buffer).setUint32(6 + 12, 22, true);
    ico.set(png(40_000, 40_000), 22);
    const d = imageDimensions(ico);
    expect(d).toEqual({ width: 40_000, height: 40_000 });
    expect(dimensionsAllowed(d)).toBe(false);
    // Entrada BMP clásica: lo que diga el directorio.
    const bmp = new Uint8Array(64);
    bmp.set([0, 0, 1, 0, 1, 0, 32, 32]);
    new DataView(bmp.buffer).setUint32(6 + 12, 22, true);
    expect(imageDimensions(bmp)).toEqual({ width: 32, height: 32 });
    // PNG fuera de lo leído: no se sabe, se rechaza.
    const far = new Uint8Array(64);
    far.set([0, 0, 1, 0, 1, 0]);
    new DataView(far.buffer).setUint32(6 + 12, 10_000, true);
    expect(imageDimensions(far)).toBeNull();
  });

  it('HEIF: una sola ispe dentro de meta; varias o meta incompleta → rechazo', () => {
    expect(imageDimensions(heif(ispe(4032, 3024)))).toEqual({ width: 4032, height: 3024 });
    expect(imageDimensions(heif(ispe(512, 512), ispe(60_000, 60_000)))).toBeNull();
    const cut = heif(ispe(4032, 3024));
    expect(imageDimensions(cut.subarray(0, cut.length - 4))).toBeNull();
    expect(imageDimensions(heif(new Uint8Array(16)))).toBeNull();
  });
});

describe('B3: versiones que no se regeneran, entre sesiones', () => {
  it('se guardan acotadas en localStorage', () => {
    localStorage.clear();
    const a = localSkipStore(localStorage);
    a.add('v1');
    a.add('v2');
    const b = localSkipStore(localStorage);
    expect(b.has('v1')).toBe(true);
    b.delete('v1');
    expect(localSkipStore(localStorage).has('v1')).toBe(false);
    localStorage.setItem('fd.thumbs.skip', '{"x":1}');
    expect(localSkipStore(localStorage).has('v2')).toBe(false);
  });
});

describe('B4: SVG caros', () => {
  it('topes de <use>, filtros, patrones y elementos (también con prefijo)', () => {
    const wrap = (inner: string) => `<svg xmlns="http://www.w3.org/2000/svg">${inner}</svg>`;
    expect(svgAllowed(wrap('<use href="#a"/>'.repeat(SVG_LIMITS.use)))).toBe(true);
    expect(svgAllowed(wrap('<use href="#a"/>'.repeat(SVG_LIMITS.use + 1)))).toBe(false);
    expect(svgAllowed(wrap('<svg:use href="#a"/>'.repeat(SVG_LIMITS.use + 1)))).toBe(false);
    expect(
      svgAllowed(wrap('<feGaussianBlur stdDeviation="99"/>'.repeat(SVG_LIMITS.filter + 1))),
    ).toBe(false);
    expect(svgAllowed(wrap('<pattern id="p"/>'.repeat(SVG_LIMITS.paint + 1)))).toBe(false);
    expect(svgAllowed(wrap('<g/>'.repeat(SVG_LIMITS.elements + 1)))).toBe(false);
  });
});

describe('resaltado básico (texto, nunca HTML)', () => {
  it('trocea código en fragmentos con clase', () => {
    const toks = highlight('const x = "<b>hola</b>"; // nota\nreturn 42;', 'ts');
    expect(toks.map((t) => t.text).join('')).toBe('const x = "<b>hola</b>"; // nota\nreturn 42;');
    expect(toks).toContainEqual({ kind: 'keyword', text: 'const' });
    expect(toks).toContainEqual({ kind: 'string', text: '"<b>hola</b>"' });
    expect(toks).toContainEqual({ kind: 'comment', text: '// nota' });
    expect(toks).toContainEqual({ kind: 'number', text: '42' });
  });

  it('comentarios con # en Python y texto plano sin extensión de código', () => {
    expect(highlight('# hola\nx = 1', 'py')[0]).toEqual({ kind: 'comment', text: '# hola' });
    expect(highlight('const x', 'txt')).toEqual([{ kind: 'plain', text: 'const x' }]);
  });
});

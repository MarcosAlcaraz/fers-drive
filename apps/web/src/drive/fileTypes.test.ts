import { describe, expect, it } from 'vitest';
import {
  baseNameLength,
  estimatePlainSize,
  formatBytes,
  kindOf,
  mediaMimeOfName,
  normalizeForSearch,
  previewKindOf,
} from './fileTypes';

describe('fileTypes', () => {
  it('classifies by extension and mime', () => {
    expect(kindOf('folder', 'x.pdf')).toBe('folder');
    expect(kindOf('file', 'Foto.JPG')).toBe('image');
    expect(kindOf('file', 'clip.mkv')).toBe('video');
    expect(kindOf('file', 'tema.flac')).toBe('audio');
    expect(kindOf('file', 'a.pdf')).toBe('pdf');
    expect(kindOf('file', 'carta.docx')).toBe('document');
    expect(kindOf('file', 'cuentas.xlsx')).toBe('spreadsheet');
    expect(kindOf('file', 'charla.pptx')).toBe('presentation');
    expect(kindOf('file', 'copia.tar.gz')).toBe('archive');
    expect(kindOf('file', 'main.ts')).toBe('code');
    expect(kindOf('file', 'LEEME.md')).toBe('text');
    expect(kindOf('file', 'sin-extension')).toBe('generic');
    expect(kindOf('file', 'raro.xyz', 'image/png')).toBe('image');
    expect(kindOf('file', null)).toBe('generic');
  });

  it('only previews safe kinds', () => {
    expect(previewKindOf('dibujo.svg')).toBe('image');
    expect(previewKindOf('pagina.html')).toBe('text');
    expect(previewKindOf('tono.wav')).toBe('media');
    expect(previewKindOf('doc.pdf')).toBe('pdf');
    expect(previewKindOf(null)).toBe('none');
  });

  it('plays every known video extension, with a fixed type for files without one', () => {
    for (const ext of 'mp4 m4v webm mov mkv avi ogv wmv 3gp'.split(' ')) {
      expect(previewKindOf(`clip.${ext}`)).toBe('media');
      expect(mediaMimeOfName(`Clip.${ext.toUpperCase()}`)).toMatch(/^video\//);
    }
    expect(mediaMimeOfName('clip.mp4')).toBe('video/mp4');
    expect(mediaMimeOfName('tono.mp3')).toBe('audio/mpeg');
    expect(mediaMimeOfName('pagina.html')).toBeNull();
    expect(mediaMimeOfName(null)).toBeNull();
  });

  it('estimates the plain size from the encrypted size (one version, no padding)', () => {
    const plain = 3 * 2 ** 20 + 123;
    const cipher = 64 + plain + 4 * 28;
    expect(estimatePlainSize(cipher)).toBe(plain);
    expect(estimatePlainSize(64 + 10 + 28)).toBe(10);
    expect(estimatePlainSize(0)).toBe(0);
  });

  it('formats bytes per locale', () => {
    expect(formatBytes(512, 'es')).toBe('512 B');
    expect(formatBytes(1536, 'en')).toBe('1.5 KB');
    expect(formatBytes(1536, 'es')).toBe('1,5 KB');
    expect(formatBytes(5e9, 'en')).toBe('5 GB');
    expect(formatBytes(20_000_000_000, 'es')).toBe('20 GB');
  });

  it('selects the base name when renaming and searches without accents', () => {
    expect(baseNameLength('informe.final.pdf', false)).toBe('informe.final'.length);
    expect(baseNameLength('.env', false)).toBe(4);
    expect(baseNameLength('carpeta.v2', true)).toBe(10);
    expect(normalizeForSearch('Árbol Ñandú')).toBe('arbol nandu');
  });
});

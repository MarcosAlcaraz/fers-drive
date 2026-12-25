/**
 * Generación de miniaturas en navegadores reales (change 13): por tipo, límites y metadatos.
 * Corre en Chromium, Firefox y WebKit (FD_BROWSERS).
 */
import { describe, expect, it } from 'vitest';
import {
  DERIVATIVE_EDGE,
  DERIVATIVE_MAX_PLAIN,
  decryptDerivative,
  derivativeDimensions,
  encryptDerivative,
  generateKey,
  sniffDerivativeMime,
} from '@fers-drive/crypto';
import { generateDerivatives, verifyDerivativeImage } from './generate';
import { imageDimensions } from './limits';
import { RenderError, renderImageBlob, renderText, verifyDerivative } from './render';

async function canvasBlob(w: number, h: number, type: string): Promise<Blob> {
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#0b7a6e';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#ffcc00';
  ctx.fillRect(w / 4, h / 4, w / 2, h / 2);
  return c.convertToBlob({ type, quality: 0.9 });
}

async function decode(bytes: Uint8Array): Promise<ImageBitmap> {
  return createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>]));
}

/** Inserta un segmento APP1 (EXIF) con un texto canario tras el SOI de un JPEG. */
async function jpegWithExif(canary: string): Promise<Blob> {
  const jpeg = new Uint8Array(await (await canvasBlob(640, 480, 'image/jpeg')).arrayBuffer());
  // "Exif\0\0" + cabecera TIFF big-endian + IFD0 vacío + siguiente IFD 0, y el canario detrás.
  const tiff = [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0];
  const payload = new Uint8Array([
    ...new TextEncoder().encode('Exif\0\0'),
    ...tiff,
    ...new TextEncoder().encode(`GPS ${canary}`),
  ]);
  const seg = new Uint8Array(4 + payload.length);
  seg.set([0xff, 0xe1, ((payload.length + 2) >> 8) & 0xff, (payload.length + 2) & 0xff]);
  seg.set(payload, 4);
  // Tras el APP0 (JFIF) si lo hay: Firefox no decodifica un JFIF con APP1 delante.
  const at = jpeg[3] === 0xe0 ? 4 + ((jpeg[4]! << 8) | jpeg[5]!) : 2;
  return new Blob([jpeg.subarray(0, at), seg, jpeg.subarray(at)], { type: 'image/jpeg' });
}

/** PDF mínimo de una página con un rectángulo (sin fuentes), con xref calculada. */
function tinyPdf(): Uint8Array<ArrayBuffer> {
  const content = '0 0.5 0.4 rg 50 50 200 300 re f';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

const BLOB = '0190a1b2-c3d4-4e5f-8a9b-0000000000b1';

async function expectDerivatives(out: { thumb: Uint8Array; preview: Uint8Array }) {
  for (const kind of ['thumb', 'preview'] as const) {
    const bytes = out[kind];
    const mime = sniffDerivativeMime(bytes);
    expect(mime).not.toBeNull();
    expect(bytes.byteLength).toBeLessThanOrEqual(DERIVATIVE_MAX_PLAIN[kind]);
    // Lo que produce este navegador pasa la comprobación de cripto (formato y dimensiones).
    const d = derivativeDimensions(bytes, mime!);
    expect(d).not.toBeNull();
    expect(Math.max(d!.width, d!.height)).toBeLessThanOrEqual(DERIVATIVE_EDGE[kind]);
    const cvk = generateKey();
    const back = await decryptDerivative(
      cvk,
      BLOB,
      kind,
      await encryptDerivative(cvk, BLOB, kind, bytes),
    );
    expect(back.data).toEqual(bytes);
  }
}

describe('miniaturas generadas en el navegador (change 13)', () => {
  it('imagen PNG grande → 256 y 1024 px, WebP o JPEG', async () => {
    const out = await renderImageBlob(await canvasBlob(2400, 1600, 'image/png'));
    await expectDerivatives(out);
    const thumb = await decode(out.thumb);
    const preview = await decode(out.preview);
    expect(Math.max(thumb.width, thumb.height)).toBe(256);
    expect(Math.max(preview.width, preview.height)).toBe(1024);
    expect(preview.width / preview.height).toBeCloseTo(1.5, 1);
  });

  it('una imagen pequeña no se amplía', async () => {
    const out = await renderImageBlob(await canvasBlob(120, 80, 'image/png'));
    const preview = await decode(out.preview);
    expect([preview.width, preview.height]).toEqual([120, 80]);
  });

  it('quita EXIF y GPS: la salida se re-codifica en un canvas', async () => {
    const canary = 'CANARIO-GPS-40.4168N-3.7038W';
    const src = await jpegWithExif(canary);
    const raw = new TextDecoder('latin1').decode(new Uint8Array(await src.arrayBuffer()));
    expect(raw).toContain(canary);
    const out = await renderImageBlob(src);
    for (const bytes of [out.thumb, out.preview]) {
      const text = new TextDecoder('latin1').decode(bytes);
      expect(text).not.toContain(canary);
      expect(text).not.toContain('Exif');
    }
  });

  it('bomba de descompresión: dimensiones declaradas enormes se rechazan sin decodificar', async () => {
    // Cabecera PNG que declara 100 000 × 100 000 (10¹⁰ píxeles) y nada más.
    const png = new Uint8Array(64);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    png.set(new TextEncoder().encode('IHDR'), 12);
    new DataView(png.buffer).setUint32(16, 100_000);
    new DataView(png.buffer).setUint32(20, 100_000);
    expect(imageDimensions(png)).toEqual({ width: 100_000, height: 100_000 });
    await expect(renderImageBlob(new Blob([png]))).rejects.toMatchObject({ code: 'too_large' });
    // Formato desconocido (HTML disfrazado): ni se intenta.
    const html = new Blob(['<html><script>alert(1)</script></html>'.padEnd(200, ' ')]);
    await expect(renderImageBlob(html)).rejects.toBeInstanceOf(RenderError);
  });

  it('texto: primeras líneas como texto plano', async () => {
    const out = await renderText('# Título\nconst x = "<script>";\n'.repeat(30));
    await expectDerivatives(out);
    expect(out.height).toBeGreaterThan(out.width);
  });

  it('por el worker: imagen, texto, SVG (sin scripts) y PDF (pdf.js)', async () => {
    await expectDerivatives(
      await generateDerivatives({ kind: 'image', blob: await canvasBlob(800, 600, 'image/png') }),
    );
    await expectDerivatives(
      await generateDerivatives({ kind: 'text', blob: new Blob(['hola\nmundo\n']) }),
    );
    // Un SVG con script: se rasteriza en un <img>, donde los scripts no se ejecutan.
    (globalThis as { __svgRan?: boolean }).__svgRan = false;
    const svg = new Blob([
      '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100">' +
        '<rect width="200" height="100" fill="#0b7a6e"/>' +
        '<script>parent.__svgRan = true</script></svg>',
    ]);
    const fromSvg = await generateDerivatives({ kind: 'svg', blob: svg });
    await expectDerivatives(fromSvg);
    expect((globalThis as { __svgRan?: boolean }).__svgRan).toBe(false);
    // SVG con entidades (expansión exponencial): se rechaza.
    const bomb = new Blob([
      '<?xml version="1.0"?><!DOCTYPE l [<!ENTITY a "aaaa">]><svg xmlns="http://www.w3.org/2000/svg">&a;</svg>',
    ]);
    await expect(generateDerivatives({ kind: 'svg', blob: bomb })).rejects.toThrow();
    const fromPdf = await generateDerivatives({
      kind: 'pdf',
      blob: new Blob([tinyPdf() as Uint8Array<ArrayBuffer>]),
    });
    await expectDerivatives(fromPdf);
    expect(fromPdf.height).toBeGreaterThan(fromPdf.width);
  });

  it('M1: un derivado descifrado se decodifica y re-codifica en el worker; mayor que su lado, no', async () => {
    const out = await renderImageBlob(await canvasBlob(1600, 1000, 'image/png'));
    const mime = sniffDerivativeMime(out.thumb)!;
    const v = await verifyDerivativeImage(out.thumb.slice(), mime, 256);
    expect(['image/webp', 'image/jpeg']).toContain(v.mime);
    const bitmap = await decode(v.data);
    expect(Math.max(bitmap.width, bitmap.height)).toBe(256);
    // La vista previa (1024 px) no pasa como miniatura (256 px).
    await expect(verifyDerivativeImage(out.preview.slice(), mime, 256)).rejects.toThrow();
    // Ni bytes que no decodifican, ni otro formato.
    await expect(verifyDerivative(new Uint8Array(100), 'image/webp', 256)).rejects.toBeInstanceOf(
      RenderError,
    );
    await expect(verifyDerivative(out.thumb, 'image/svg+xml', 256)).rejects.toBeInstanceOf(
      RenderError,
    );
  });

  it('vídeo: un fotograma (si el navegador graba WebM)', async () => {
    if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported('video/webm')) {
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 240;
    const ctx = canvas.getContext('2d')!;
    const stream = canvas.captureStream(25);
    const rec = new MediaRecorder(stream, { mimeType: 'video/webm' });
    const parts: Blob[] = [];
    rec.ondataavailable = (e) => parts.push(e.data);
    const stopped = new Promise((r) => (rec.onstop = r));
    rec.start(100);
    for (let i = 0; i < 30; i++) {
      ctx.fillStyle = `hsl(${i * 12} 70% 50%)`;
      ctx.fillRect(0, 0, 320, 240);
      await new Promise((r) => setTimeout(r, 40));
    }
    rec.stop();
    await stopped;
    const video = new Blob(parts, { type: 'video/webm' });
    try {
      await expectDerivatives(await generateDerivatives({ kind: 'video', blob: video }));
    } catch (e) {
      // WebM grabado sin duración: algunos navegadores no buscan en él; basta con no colgarse.
      expect((e as Error).message).toMatch(/timeout|decode_failed/);
    }
  });
});

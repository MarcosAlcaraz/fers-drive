// @vitest-environment node
import { createEncryptStream, deriveContentKeys, randomBytes } from '@fers-drive/crypto';
import { describe, expect, it } from 'vitest';
import { safeName } from '../drive/store';
import { StreamRegistry } from './sw-stream';
import { keepBothName } from './uploader';

const ORIGIN = 'https://drive.example';
const VERSION = '0190a1b2-c3d4-7e5f-8a9b-000000000004';
const BLOB = '0190a1b2-c3d4-4e5f-8a9b-0000000000b1';
const ID = 'a'.repeat(32);
const C = 2 ** 20;
const same = (a: Uint8Array, b: Uint8Array) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

async function encrypted(plain: Uint8Array<ArrayBuffer>) {
  const keys = await deriveContentKeys(randomBytes(32), BLOB);
  const blob = new Uint8Array(
    await new Response(
      new Blob([plain]).stream().pipeThrough(createEncryptStream(keys)),
    ).arrayBuffer(),
  );
  return { keys, blob };
}

function registry(blob: Uint8Array, now = () => 0) {
  const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get('range')!)!;
    return new Response(blob.slice(Number(a), Number(b) + 1), { status: 206 });
  }) as typeof fetch;
  return new StreamRegistry({ fetch: fetchImpl, now });
}

const req = (path: string, range?: string) =>
  new Request(`${ORIGIN}${path}`, { headers: range ? { range } : {} });

describe('nombres', () => {
  it('«Conservar ambos» numera antes de la extensión', () => {
    expect(keepBothName('foto.jpg', new Set())).toBe('foto (1).jpg');
    expect(keepBothName('foto.jpg', new Set(['foto (1).jpg']))).toBe('foto (2).jpg');
    expect(keepBothName('LEEME', new Set())).toBe('LEEME (1)');
    expect(keepBothName('.env', new Set())).toBe('.env (1)');
  });

  it('nombres seguros para rutas de zip', () => {
    expect(safeName('a/b\\c')).toBe('a_b_c');
    expect(safeName('..')).toBe('_');
    expect(safeName('x\u0000y')).toBe('x_y');
    expect(safeName('normal.txt')).toBe('normal.txt');
  });
});

describe('Service Worker de streaming', () => {
  it('sirve rangos 206 en claro de un vídeo cifrado', async () => {
    const plain = randomBytes(2 * C + 333);
    const { keys, blob } = await encrypted(plain);
    const reg = registry(blob);
    expect(
      reg.message({
        type: 'fd-stream-media',
        id: ID,
        versionId: VERSION,
        blobId: BLOB,
        content: keys.content,
        commit: keys.commit,
        cipherSize: blob.byteLength,
        realSize: plain.byteLength,
        mime: 'video/mp4',
      }),
    ).toBe(true);
    const res = (await reg.respond(req(`/_stream/${ID}`, `bytes=${C - 10}-${C + 9}`), ORIGIN))!;
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe(`bytes ${C - 10}-${C + 9}/${plain.byteLength}`);
    expect(res.headers.get('content-type')).toBe('video/mp4');
    expect(res.headers.get('content-security-policy')).toContain('sandbox');
    expect(same(new Uint8Array(await res.arrayBuffer()), plain.slice(C - 10, C + 10))).toBe(true);
    const open = (await reg.respond(req(`/_stream/${ID}`, 'bytes=0-'), ORIGIN))!;
    expect(open.headers.get('content-length')).toBe(String(plain.byteLength));
    expect(same(new Uint8Array(await open.arrayBuffer()), plain)).toBe(true);
    const suffix = (await reg.respond(req(`/_stream/${ID}`, 'bytes=-5'), ORIGIN))!;
    expect(same(new Uint8Array(await suffix.arrayBuffer()), plain.slice(-5))).toBe(true);
    expect(
      (await reg.respond(req(`/_stream/${ID}`, `bytes=${plain.byteLength}-`), ORIGIN))!.status,
    ).toBe(416);
    // Cerrar olvida las claves.
    reg.message({ type: 'fd-stream-close', id: ID });
    expect((await reg.respond(req(`/_stream/${ID}`), ORIGIN))!.status).toBe(404);
  });

  it('rechaza tipos que no son audio/vídeo, otros orígenes y claves de otro blob', async () => {
    const plain = randomBytes(1000);
    const { keys, blob } = await encrypted(plain);
    const reg = registry(blob);
    const base = {
      type: 'fd-stream-media',
      id: ID,
      versionId: VERSION,
      blobId: BLOB,
      content: keys.content,
      commit: keys.commit,
      cipherSize: blob.byteLength,
      realSize: plain.byteLength,
    };
    expect(reg.message({ ...base, mime: 'text/html' })).toBe(false);
    expect(reg.message({ ...base, mime: 'video/mp4', content: 'raw-key' })).toBe(false);
    expect(reg.message({ ...base, mime: 'video/mp4', realSize: plain.byteLength + 1 })).toBe(false);
    expect(reg.message({ ...base, mime: 'video/mp4', id: '../x' })).toBe(false);
    expect(await reg.respond(new Request(`https://evil.example/_stream/${ID}`), ORIGIN)).toBeNull();
    // Claves de otro contenido: la cabecera no verifica y no sale nada en claro.
    const other = await deriveContentKeys(randomBytes(32), BLOB);
    expect(
      reg.message({ ...base, mime: 'audio/mpeg', content: other.content, commit: other.commit }),
    ).toBe(true);
    await expect(reg.respond(req(`/_stream/${ID}`, 'bytes=0-10'), ORIGIN)).rejects.toThrow();
  });

  it('descargas: una sola vez, como adjunto y caducan por inactividad', async () => {
    let now = 0;
    const reg = registry(new Uint8Array(0), () => now);
    const stream = new Blob([new Uint8Array([1, 2, 3])]).stream();
    expect(
      reg.message({ type: 'fd-stream-download', id: ID, name: 'año "1".txt', size: 3, stream }),
    ).toBe(true);
    const res = (await reg.respond(req(`/_stream/${ID}`), ORIGIN))!;
    expect(res.headers.get('content-disposition')).toContain(
      "filename*=UTF-8''a%C3%B1o%20%221%22.txt",
    );
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(same(new Uint8Array(await res.arrayBuffer()), new Uint8Array([1, 2, 3]))).toBe(true);
    expect((await reg.respond(req(`/_stream/${ID}`), ORIGIN))!.status).toBe(404);
    const id2 = 'b'.repeat(32);
    reg.message({
      type: 'fd-stream-download',
      id: id2,
      name: 'x',
      size: null,
      stream: new Blob([]).stream(),
    });
    now += 11 * 60_000;
    expect((await reg.respond(req(`/_stream/${id2}`), ORIGIN))!.status).toBe(404);
    expect(reg.size).toBe(0);
  });
});

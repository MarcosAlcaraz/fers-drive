// @vitest-environment node
import { createDecryptStream, deriveContentKeys, randomBytes } from '@fers-drive/crypto';
import { cipherSizeForPlain, chunkCountForPlain, chunkSpan } from '@fers-drive/shared';
import { describe, expect, it } from 'vitest';
import type { KeyHandle } from './protocol';
import { CryptoService } from './service';

const NODE = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const VERSION = '0190a1b2-c3d4-7e5f-8a9b-000000000004';
const BLOB = '0190a1b2-c3d4-4e5f-8a9b-0000000000b1';
const C = 2 ** 20;
const same = (a: Uint8Array, b: Uint8Array) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

/** `fetch` falso que sirve un blob con Range (como `GET /api/blobs/:id`). */
function blobServer(blob: Uint8Array, calls: string[] = []): typeof fetch {
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const range = new Headers(init?.headers).get('range')!;
    calls.push(range);
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    return new Response(blob.slice(Number(a), Number(b) + 1), { status: 206 });
  }) as typeof fetch;
}

async function setup(fetchImpl?: typeof fetch) {
  const service = new CryptoService(undefined, { fetch: fetchImpl });
  const { nk } = await service.ops.createNodeKey({});
  return { service, nk };
}

/** Cifra `file` por grupos en el orden dado (como hace la subida reanudable) y monta el blob. */
async function encryptInGroups(
  service: CryptoService,
  cvk: KeyHandle,
  header: Uint8Array,
  file: Blob,
  groups: [number, number][],
) {
  const total = chunkCountForPlain(file.size);
  const blob = new Uint8Array(cipherSizeForPlain(file.size));
  blob.set(header, 0);
  for (const [from, count] of groups) {
    const { data, sha256 } = await service.ops.encryptFileChunks({
      cvk,
      blobId: BLOB,
      file,
      from,
      count,
      totalChunks: total,
    });
    const span = chunkSpan(blob.byteLength, from, count);
    expect(data.byteLength).toBe(span.end - span.start);
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>),
    );
    expect(sha256).toBe(Buffer.from(digest).toString('hex'));
    blob.set(data, span.start);
  }
  return blob;
}

describe('subida y descarga en el worker', () => {
  it('cifra un File por grupos fuera de orden y el blob se descifra entero', async () => {
    const { service, nk } = await setup();
    const plain = randomBytes(3 * C + 777);
    const file = new File([plain], 'x.bin', { lastModified: 1234 });
    const prep = await service.ops.prepareVersion({
      nk,
      nodeId: NODE,
      versionId: VERSION,
      blobId: BLOB,
      epoch: 0,
      meta: { size: file.size, mtime: 1234, mime: 'application/octet-stream' },
      scope: 'own',
    });
    expect(prep.header.byteLength).toBe(64);
    expect(prep.wrappedCvk.byteLength).toBe(74);
    // Reanudación: los grupos llegan en cualquier orden (p. ej. tras recargar).
    const blob = await encryptInGroups(service, prep.cvk, prep.header, file, [
      [2, 2],
      [0, 1],
      [1, 1],
    ]);
    // Tras «recargar», la CVK se recupera de wrapped_cvk y enc_vmeta da tamaño y mtime.
    const opened = await service.ops.openVersion({
      nk,
      nodeId: NODE,
      versionId: VERSION,
      blobId: BLOB,
      epoch: 0,
      wrappedCvk: prep.wrappedCvk,
      encVmeta: prep.encVmeta,
    });
    expect(opened.meta).toEqual({ size: file.size, mtime: 1234, mime: 'application/octet-stream' });
    // Descifrado completo con las claves derivadas de la CVK: el contenido es el original.
    const { content, commit } = await service.ops.exportStreamKeys({
      cvk: opened.cvk,
      blobId: BLOB,
    });
    const keys = { blobId: new Uint8Array(16), chunkLog2: 20, content, commit };
    keys.blobId.set(Buffer.from(BLOB.replace(/-/g, ''), 'hex'));
    const out = await new Response(
      new Blob([blob]).stream().pipeThrough(createDecryptStream(keys)),
    ).arrayBuffer();
    expect(same(new Uint8Array(out), plain)).toBe(true);
    // Otra CVK (o el mismo contenido con otro blobId) no sirve.
    const other = await deriveContentKeys(randomBytes(32), BLOB);
    await expect(
      new Response(new Blob([blob]).stream().pipeThrough(createDecryptStream(other))).arrayBuffer(),
    ).rejects.toThrow();
  });

  it('rechaza un archivo que no corresponde a la subida (reelegido distinto)', async () => {
    const { service, nk } = await setup();
    const prep = await service.ops.prepareVersion({
      nk,
      nodeId: NODE,
      versionId: VERSION,
      blobId: BLOB,
      epoch: 0,
      meta: { size: 3 * C },
      scope: 'own',
    });
    await expect(
      service.ops.encryptFileChunks({
        cvk: prep.cvk,
        blobId: BLOB,
        file: new Blob([new Uint8Array(10)]),
        from: 0,
        count: 1,
        totalChunks: 3,
      }),
    ).rejects.toMatchObject({ code: 'file_mismatch' });
    await expect(
      service.ops.encryptFileChunks({
        cvk: prep.cvk,
        blobId: BLOB,
        file: new Blob([new Uint8Array(3 * C)]),
        from: 2,
        count: 2,
        totalChunks: 3,
      }),
    ).rejects.toMatchObject({ code: 'invalid_argument' });
  });

  it('cifra un grupo de un archivo remoto (base) igual que desde el archivo entero', async () => {
    const { service, nk } = await setup();
    const plain = randomBytes(3 * C + 99);
    const prep = await service.ops.prepareVersion({
      nk,
      nodeId: NODE,
      versionId: VERSION,
      blobId: BLOB,
      epoch: 0,
      meta: { size: plain.length },
      scope: 'own',
    });
    // Grupo 0–1 desde el archivo entero; grupo 2–3 solo con sus bytes (como un archivo remoto).
    const blob = new Uint8Array(cipherSizeForPlain(plain.length));
    blob.set(prep.header, 0);
    for (const [from, file, base] of [
      [0, new Blob([plain]), undefined],
      [2, new Blob([plain.slice(2 * C)]), { offset: 2 * C, size: plain.length }],
    ] as const) {
      const { data } = await service.ops.encryptFileChunks({
        cvk: prep.cvk,
        blobId: BLOB,
        file,
        ...(base ? { base } : {}),
        from,
        count: 2,
        totalChunks: 4,
      });
      blob.set(data, chunkSpan(blob.byteLength, from, 2).start);
    }
    const { content, commit } = await service.ops.exportStreamKeys({ cvk: prep.cvk, blobId: BLOB });
    const keys = { blobId: new Uint8Array(16), chunkLog2: 20, content, commit };
    keys.blobId.set(Buffer.from(BLOB.replace(/-/g, ''), 'hex'));
    const out = await new Response(
      new Blob([blob]).stream().pipeThrough(createDecryptStream(keys)),
    ).arrayBuffer();
    expect(same(new Uint8Array(out), plain)).toBe(true);
    // Un grupo más corto de lo anunciado (el archivo cambió) o en otra posición se rechaza.
    await expect(
      service.ops.encryptFileChunks({
        cvk: prep.cvk,
        blobId: BLOB,
        file: new Blob([plain.slice(2 * C, 3 * C)]),
        base: { offset: 2 * C, size: plain.length },
        from: 2,
        count: 2,
        totalChunks: 4,
      }),
    ).rejects.toMatchObject({ code: 'file_changed' });
    await expect(
      service.ops.encryptFileChunks({
        cvk: prep.cvk,
        blobId: BLOB,
        file: new Blob([plain.slice(C)]),
        base: { offset: C, size: plain.length },
        from: 2,
        count: 2,
        totalChunks: 4,
      }),
    ).rejects.toMatchObject({ code: 'file_changed' });
  });

  it('descarga por rangos verificando la cabecera, y falla si el servidor cambia el blob', async () => {
    const plain = randomBytes(2 * C + 5);
    const file = new Blob([plain]);
    const calls: string[] = [];
    let served: Uint8Array = new Uint8Array(0);
    const { service, nk } = await setup(blobServer(new Uint8Array(0), calls));
    // Servidor que sirve `served` (asignado tras cifrar).
    (service as unknown as { fetchImpl: typeof fetch }).fetchImpl = (input, init) =>
      blobServer(served, calls)(input, init);
    const prep = await service.ops.prepareVersion({
      nk,
      nodeId: NODE,
      versionId: VERSION,
      blobId: BLOB,
      epoch: 0,
      meta: { size: file.size },
      scope: 'own',
    });
    served = await encryptInGroups(service, prep.cvk, prep.header, file, [[0, 3]]);
    const { download, size } = await service.ops.openDownload({
      cvk: prep.cvk,
      versionId: VERSION,
      blobId: BLOB,
      cipherSize: served.byteLength,
      realSize: file.size,
    });
    expect(size).toBe(file.size);
    expect(calls[0]).toBe('bytes=0-63');
    const mid = await service.ops.readDownload({ download, start: C - 3, end: C + 3 });
    expect(same(mid.data, plain.slice(C - 3, C + 4))).toBe(true);
    const all = await service.ops.readDownload({ download, start: 0, end: file.size - 1 });
    expect(same(all.data, plain)).toBe(true);
    // Un byte cambiado en el disco: el trozo no se autentica.
    served[164] = served[164]! ^ 1;
    await expect(service.ops.readDownload({ download, start: 0, end: 10 })).rejects.toMatchObject({
      code: 'chunk_failed',
    });
    // Tamaño real que no cuadra: no se abre.
    await expect(
      service.ops.openDownload({
        cvk: prep.cvk,
        versionId: VERSION,
        blobId: BLOB,
        cipherSize: served.byteLength,
        realSize: file.size - 1,
      }),
    ).rejects.toMatchObject({ code: 'size_mismatch' });
    expect((await service.ops.closeDownload({ download })).closed).toBe(true);
  });
});

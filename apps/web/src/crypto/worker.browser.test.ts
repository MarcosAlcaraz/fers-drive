/**
 * Worker de cripto en un navegador real (Vitest browser mode): la cadena completa
 * contraseña → MK → NK → CVK se resuelve dentro del worker con los vectores generados en Node y
 * descifra blobs cifrados en Node (interoperabilidad Node ↔ navegador).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { fromHex, padme, toHex } from '@fers-drive/crypto';
import { createCryptoWorker } from './client';
import envelopes from '../../../../packages/crypto/test-vectors/envelopes.json' with { type: 'json' };
import kdf from '../../../../packages/crypto/test-vectors/kdf.json' with { type: 'json' };
import file from '../../../../packages/crypto/test-vectors/file.json' with { type: 'json' };
import { pattern } from '../../../../packages/crypto/test/helpers';

const client = createCryptoWorker();
afterAll(() => client.terminate());
const ids = envelopes.ids;

describe('worker de cripto en el navegador', () => {
  it('authKey coincide con el vector de Node', async () => {
    await client.call('init', {});
    const c = kdf.cases[0]!;
    const { authKey } = await client.call('derivePasswordKeys', {
      password: c.password,
      kdf: { memKiB: c.memKiB, iterations: c.iterations, salt: fromHex(c.saltHex) },
    });
    expect(toHex(authKey)).toBe(c.authKeyHex);
  });

  it('cadena completa y descifrado de blobs cifrados en Node', async () => {
    const ch = envelopes.chain;
    const e = envelopes.envelopes;
    const { kek } = await client.call('derivePasswordKeys', {
      password: ch.password,
      kdf: { memKiB: ch.memKiB, iterations: ch.iterations, salt: fromHex(ch.saltHex) },
    });
    const { mk } = await client.call('unwrapMasterKey', {
      kek,
      userId: ids.user,
      wrappedMk: fromHex(e.mkPw!),
    });
    const { nk: root } = await client.call('unwrapRootNodeKey', {
      mk,
      userId: ids.user,
      nodeId: ids.root,
      wrapped: fromHex(e.nkRoot!),
    });
    const { nk: folder } = await client.call('unwrapNodeKey', {
      parent: root,
      childId: ids.folder,
      parentId: ids.root,
      epoch: 0,
      wrapped: fromHex(e.nkFolder!),
    });
    const { nk: fileNk } = await client.call('unwrapNodeKey', {
      parent: folder,
      childId: ids.file,
      parentId: ids.folder,
      epoch: 3,
      wrapped: fromHex(e.nkFile!),
    });
    const { cvk } = await client.call('unwrapContentKey', {
      nk: fileNk,
      versionId: ids.version,
      nodeId: ids.file,
      epoch: 3,
      wrapped: fromHex(e.cvk!),
    });
    for (const c of file.cases.filter((x) => x.blobHex)) {
      const { blob } = await client.call('decryptBlob', {
        cvk,
        blobId: file.blobId,
        blob: new Blob([fromHex(c.blobHex!)]),
        plainSize: c.padding ? padme(c.plainSize) : c.plainSize,
        realSize: c.plainSize,
        chunkLog2: c.chunkLog2,
      });
      expect(toHex(new Uint8Array(await blob.arrayBuffer()))).toBe(
        toHex(pattern(c.plainSize, c.patternSalt)),
      );
    }
  });

  it('cifra 8 MiB en el worker y lo descifra', async () => {
    const { nk } = await client.call('createNodeKey', {});
    const { cvk } = await client.call('createContentKey', {
      nk,
      versionId: ids.version,
      nodeId: ids.file,
      epoch: 0,
      scope: 'own',
    });
    const plain = pattern(8 * 1024 * 1024 + 5, 9);
    const t0 = performance.now();
    const enc = await client.call('encryptBlob', {
      cvk,
      blobId: ids.blob,
      blob: new Blob([plain]),
    });
    const t1 = performance.now();
    const dec = await client.call('decryptBlob', {
      cvk,
      blobId: ids.blob,
      blob: enc.blob,
      plainSize: plain.byteLength,
    });
    const t2 = performance.now();
    console.info(
      `[worker] 8 MiB: cifrar ${(t1 - t0).toFixed(0)} ms, descifrar ${(t2 - t1).toFixed(0)} ms (${navigator.userAgent})`,
    );
    const back = new Uint8Array(await dec.blob.arrayBuffer());
    expect(back.byteLength).toBe(plain.byteLength);
    expect(toHex(back.subarray(0, 64))).toBe(toHex(plain.subarray(0, 64)));
    expect(toHex(back.subarray(-64))).toBe(toHex(plain.subarray(-64)));
  });

  it('subida: cifra un File por grupos en el worker y lo descifra con las claves exportadas', async () => {
    const { nk } = await client.call('createNodeKey', {});
    const plain = pattern(3 * 1024 * 1024 + 99, 4);
    const file = new File([plain], 'video.mp4', { type: 'video/mp4', lastModified: 42 });
    const prep = await client.call('prepareVersion', {
      nk,
      nodeId: ids.file,
      versionId: ids.version,
      blobId: ids.blob,
      epoch: 0,
      meta: { size: file.size, mtime: 42, mime: file.type },
      scope: 'own',
    });
    const parts: Uint8Array[] = [prep.header];
    // Dos grupos (como una subida reanudada): [1, 3) y luego [0, 1), montados en orden.
    const g2 = await client.call('encryptFileChunks', {
      cvk: prep.cvk,
      blobId: ids.blob,
      file,
      from: 1,
      count: 3,
      totalChunks: 4,
    });
    const g1 = await client.call('encryptFileChunks', {
      cvk: prep.cvk,
      blobId: ids.blob,
      file,
      from: 0,
      count: 1,
      totalChunks: 4,
    });
    parts.push(g1.data, g2.data);
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-256', g1.data as Uint8Array<ArrayBuffer>),
    );
    expect(g1.sha256).toBe(toHex(digest));
    // Las claves derivadas viajan como CryptoKey no extraíbles (como hacia el Service Worker).
    const keys = await client.call('exportStreamKeys', { cvk: prep.cvk, blobId: ids.blob });
    expect(keys.content.extractable).toBe(false);
    const dec = await client.call('decryptBlob', {
      cvk: prep.cvk,
      blobId: ids.blob,
      blob: new Blob(parts as Uint8Array<ArrayBuffer>[]),
      plainSize: plain.byteLength,
    });
    const back = new Uint8Array(await dec.blob.arrayBuffer());
    expect(back.byteLength).toBe(plain.byteLength);
    expect(toHex(back.subarray(1024 * 1024 - 32, 1024 * 1024 + 32))).toBe(
      toHex(plain.subarray(1024 * 1024 - 32, 1024 * 1024 + 32)),
    );
    expect(toHex(back.subarray(-64))).toBe(toHex(plain.subarray(-64)));
  });
});

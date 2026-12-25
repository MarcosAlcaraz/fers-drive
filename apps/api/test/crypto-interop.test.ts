/**
 * Interoperabilidad del servidor (Node) con @fers-drive/crypto: cifrar un archivo del disco como
 * hará la importación USB (17), descifrarlo y servir Range desde el blob; descifrar los vectores
 * generados; y cruzar Argon2id de libsodium con @node-rs/argon2 (p = 1).
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { createHash, randomBytes as nodeRandomBytes } from 'node:crypto';
import { type Algorithm, type Version, hashRaw } from '@node-rs/argon2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  KDF_V1,
  argon2id,
  cipherSize,
  createDecryptStream,
  createEncryptStream,
  decryptRange,
  deriveContentKeys,
  encryptNodeMeta,
  fromHex,
  generateIdentity,
  generateKey,
  openSealedNodeKeyForImport,
  planRange,
  sealNodeKeyForImport,
  toHex,
  decryptNodeMeta,
  verifyHeader,
} from '@fers-drive/crypto';
import fileVectors from '../../../packages/crypto/test-vectors/file.json' with { type: 'json' };
import kdfVectors from '../../../packages/crypto/test-vectors/kdf.json' with { type: 'json' };

const BLOB = '0190a1b2-c3d4-4e5f-8a9b-0000000000b1';
const NODE = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const IMPORT = '0190a1b2-c3d4-7e5f-8a9b-000000000009';
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fd-crypto-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const webReadable = (path: string) =>
  Readable.toWeb(
    createReadStream(path, { highWaterMark: 256 * 1024 }),
  ) as unknown as ReadableStream<Uint8Array>;
const webWritable = (path: string) =>
  Writable.toWeb(createWriteStream(path)) as WritableStream<Uint8Array>;

async function sha256File(path: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
}

describe('cifrado de archivos en Node (como la importación USB)', () => {
  it('cifra un archivo del disco, lo descifra y sirve rangos', async () => {
    const plainPath = join(dir, 'origen.bin');
    const blobPath = join(dir, 'blob.fdrv');
    const outPath = join(dir, 'salida.bin');
    const size = 5 * 1024 * 1024 + 12345;
    await writeFile(plainPath, nodeRandomBytes(size));
    const cvk = generateKey();
    const keys = await deriveContentKeys(cvk, BLOB);

    await webReadable(plainPath)
      .pipeThrough(createEncryptStream(keys))
      .pipeTo(webWritable(blobPath));
    const blob = await readFile(blobPath);
    expect(blob.byteLength).toBe(cipherSize(size));
    expect(blob.subarray(0, 4).toString('latin1')).toBe('FDRV');

    await webReadable(blobPath)
      .pipeThrough(createDecryptStream(keys, { expectedPlainSize: size }))
      .pipeTo(webWritable(outPath));
    expect(await sha256File(outPath)).toBe(await sha256File(plainPath));

    // Range como lo pedirá el cliente: el servidor solo lee bytes cifrados del disco.
    const plain = await readFile(plainPath);
    const fh = await open(blobPath, 'r');
    try {
      const head = Buffer.alloc(64);
      await fh.read(head, 0, 64, 0);
      const header = await verifyHeader(keys, head);
      for (const [a, b] of [
        [0, 0],
        [1048575, 1048576],
        [size - 10, size - 1],
        [2_000_000, 4_500_000],
      ] as const) {
        const plan = planRange(size, a, b);
        const buf = Buffer.alloc(plan.cipherEnd - plan.cipherStart + 1);
        await fh.read(buf, 0, buf.byteLength, plan.cipherStart);
        const out = await decryptRange(keys, header, size, plan, buf);
        expect(Buffer.from(out).equals(plain.subarray(a, b + 1))).toBe(true);
      }
    } finally {
      await fh.close();
    }
  });

  it('descifra los blobs de los vectores leídos del disco', async () => {
    const cvk = fromHex(fileVectors.cvkHex);
    for (const c of fileVectors.cases) {
      if (!c.blobHex) continue;
      const path = join(dir, `${c.name}.fdrv`);
      await writeFile(path, fromHex(c.blobHex));
      const keys = await deriveContentKeys(cvk, fileVectors.blobId, { chunkLog2: c.chunkLog2 });
      const chunks: Uint8Array[] = [];
      await webReadable(path)
        .pipeThrough(createDecryptStream(keys, { realSize: c.plainSize }))
        .pipeTo(new WritableStream({ write: (chunk) => void chunks.push(chunk) }));
      expect(chunks.reduce((n, x) => n + x.byteLength, 0)).toBe(c.plainSize);
    }
  });

  it('raíz de importación sellada para el admin y metadatos cifrados', async () => {
    const admin = await generateIdentity();
    const nk = generateKey();
    const sealed = await sealNodeKeyForImport(admin.encPublicKey, {
      nodeId: NODE,
      importId: IMPORT,
      nk,
    });
    const encMeta = await encryptNodeMeta(nk, NODE, { name: 'fotos 2024' });
    // El servidor solo persiste `sealed` y `encMeta`: ninguno contiene el nombre en claro.
    expect(Buffer.from(encMeta).includes(Buffer.from('fotos'))).toBe(false);
    const opened = await openSealedNodeKeyForImport(
      { publicKey: admin.encPublicKey, secretKey: admin.encSecretKey },
      sealed,
      { nodeId: NODE, importId: IMPORT },
    );
    expect((await decryptNodeMeta(opened, NODE, encMeta)).name).toBe('fotos 2024');
  });
});

describe('Argon2id cruzado: libsodium (cliente) ↔ @node-rs/argon2 (servidor)', () => {
  const nodeRs = (password: string | Uint8Array, salt: Uint8Array, memKiB: number, t: number) =>
    hashRaw(password, {
      algorithm: 2 as Algorithm, // Argon2id
      version: 1 as Version, // 0x13
      memoryCost: memKiB,
      timeCost: t,
      parallelism: 1,
      outputLen: 32,
      salt,
    });

  it('mismos vectores de kdf.json', async () => {
    for (const c of kdfVectors.cases) {
      const out = await nodeRs(
        Buffer.from(c.password.normalize('NFC'), 'utf8'),
        fromHex(c.saltHex),
        c.memKiB,
        c.iterations,
      );
      expect(out.toString('hex')).toBe(c.prkHex);
    }
  });

  it('entradas aleatorias', async () => {
    for (let i = 0; i < 3; i++) {
      const password = nodeRandomBytes(1 + i * 7).toString('base64');
      const salt = new Uint8Array(nodeRandomBytes(16));
      const mine = await argon2id(password, { ...KDF_V1, iterations: 3 + i, salt });
      const theirs = await nodeRs(password, salt, KDF_V1.memKiB, 3 + i);
      expect(toHex(mine)).toBe(theirs.toString('hex'));
    }
  });
});

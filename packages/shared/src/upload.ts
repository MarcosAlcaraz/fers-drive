import { z } from 'zod';
import { uuidSchema, wrappedKeySchema } from './auth.js';
import { b64Bytes } from './bytes.js';
import { encMetaSchema, syncNodeSchema } from './tree.js';

/**
 * Contratos y aritmética de las subidas por trozos (change 05, docs/criptografia.md §2.11, §3.2).
 * El servidor no descifra nada: solo comprueba tamaños, rangos y la forma de la cabecera.
 */

/** Cabecera del formato v1 (§3.2). */
export const FILE_HEADER_BYTES = 64;
/** nonce (12) + etiqueta GCM (16) por trozo. */
export const FILE_CHUNK_OVERHEAD = 28;
/** Trozos de 1 MiB (v1). El servidor solo acepta este tamaño. */
export const UPLOAD_CHUNK_LOG2 = 20;
export const UPLOAD_CHUNK_BYTES = 2 ** UPLOAD_CHUNK_LOG2;
/** Trozos por petición: 32 por defecto (≈ 32 MiB), 47 como máximo (< 50 MB, D-008). */
export const UPLOAD_CHUNKS_PER_REQUEST = 32;
export const UPLOAD_MAX_CHUNKS_PER_REQUEST = 47;
/** Cuerpo máximo de `PUT /api/uploads/:id/chunks`. */
export const UPLOAD_MAX_REQUEST_BYTES =
  UPLOAD_MAX_CHUNKS_PER_REQUEST * (UPLOAD_CHUNK_BYTES + FILE_CHUNK_OVERHEAD);

const SEGMENT = UPLOAD_CHUNK_BYTES + FILE_CHUNK_OVERHEAD;

/** n = max(1, ⌈P/C⌉). */
export function chunkCountForPlain(plainSize: number): number {
  if (!Number.isSafeInteger(plainSize) || plainSize < 0) throw new RangeError('invalid size');
  return Math.max(1, Math.ceil(plainSize / UPLOAD_CHUNK_BYTES));
}

/** S = 64 + P + 28·n. */
export function cipherSizeForPlain(plainSize: number): number {
  return FILE_HEADER_BYTES + plainSize + FILE_CHUNK_OVERHEAD * chunkCountForPlain(plainSize);
}

/**
 * Número de trozos de un blob de `cipherSize` bytes, o null si ese tamaño no corresponde a ningún
 * tamaño en claro (p. ej. un trozo final vacío con n > 1, o menos que cabecera + un trozo).
 */
export function chunkCountForCipher(cipherSize: number): number | null {
  if (!Number.isSafeInteger(cipherSize) || cipherSize < FILE_HEADER_BYTES + FILE_CHUNK_OVERHEAD) {
    return null;
  }
  const body = cipherSize - FILE_HEADER_BYTES;
  const n = Math.ceil(body / SEGMENT);
  const plain = body - FILE_CHUNK_OVERHEAD * n;
  if (plain < 0 || chunkCountForPlain(plain) !== n) return null;
  return n;
}

/** Desplazamiento del trozo i: 64 + i·(C + 28). */
export function chunkOffsetInBlob(index: number): number {
  return FILE_HEADER_BYTES + index * SEGMENT;
}

/** Bytes cifrados `[start, end)` de los trozos `[from, from + count)` de un blob de `cipherSize`. */
export function chunkSpan(
  cipherSize: number,
  from: number,
  count: number,
): { start: number; end: number } {
  const start = chunkOffsetInBlob(from);
  const end = Math.min(chunkOffsetInBlob(from + count), cipherSize);
  return { start, end };
}

/** Fusiona un rango `[a, b)` en una lista ordenada de rangos disjuntos. */
export function mergeRange(ranges: [number, number][], add: [number, number]): [number, number][] {
  const all = [...ranges, add].sort((x, y) => x[0] - y[0]);
  const out: [number, number][] = [];
  for (const [a, b] of all) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** Rangos de `[0, total)` que faltan. */
export function missingRanges(ranges: [number, number][], total: number): [number, number][] {
  const out: [number, number][] = [];
  let pos = 0;
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    if (a > pos) out.push([pos, Math.min(a, total)]);
    pos = Math.max(pos, b);
  }
  if (pos < total) out.push([pos, total]);
  return out.filter(([a, b]) => b > a);
}

export const ENC_VMETA_MAX_BYTES = 8192;
export const encVmetaSchema = b64Bytes({ min: 42, max: ENC_VMETA_MAX_BYTES });
export const fileHeaderSchema = b64Bytes({ min: FILE_HEADER_BYTES, max: FILE_HEADER_BYTES });
export const cipherSizeSchema = z
  .number()
  .int()
  .min(FILE_HEADER_BYTES + FILE_CHUNK_OVERHEAD)
  .max(Number.MAX_SAFE_INTEGER)
  .refine((s) => chunkCountForCipher(s) !== null, 'not a valid v1 cipher size');

/** Versión nueva: CVK envuelta por la NK del nodo, `enc_vmeta` y la cabecera de 64 B del blob. */
export const newVersionRequestSchema = z
  .object({
    id: uuidSchema,
    blobId: uuidSchema,
    wrappedCvk: wrappedKeySchema,
    encVmeta: encVmetaSchema,
    cipherSize: cipherSizeSchema,
    header: fileHeaderSchema,
    /** Epoch de la NK con la que se envolvió la CVK (change 10, `409 stale_key`). */
    keyEpoch: z.number().int().min(0).max(2_147_483_646).optional(),
  })
  .strict();

/** Archivo nuevo: nodo (id del cliente, padre, NK envuelta, enc_meta) + su primera versión. */
export const createFileRequestSchema = z
  .object({
    id: uuidSchema,
    parentId: uuidSchema,
    encMeta: encMetaSchema,
    wrappedKey: wrappedKeySchema,
    parentKeyEpoch: z.number().int().min(0).max(2_147_483_646).optional(),
    version: newVersionRequestSchema,
  })
  .strict();

/** Copiar un archivo (D-018): nodo nuevo, versión nueva, misma CVK re-envuelta y mismo blob. */
export const copyFileRequestSchema = z
  .object({
    id: uuidSchema,
    parentId: uuidSchema,
    encMeta: encMetaSchema,
    wrappedKey: wrappedKeySchema,
    versionId: uuidSchema,
    wrappedCvk: wrappedKeySchema,
    parentKeyEpoch: z.number().int().min(0).max(2_147_483_646).optional(),
    /** Versión del origen cuya CVK va en `wrappedCvk`; si ya no es la vigente, `409 version_changed`. */
    sourceVersionId: uuidSchema.optional(),
  })
  .strict();

export const chunkQuerySchema = z.object({
  from: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  count: z.coerce.number().int().min(1).max(UPLOAD_MAX_CHUNKS_PER_REQUEST),
});

export const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const uploadStateSchema = z.object({
  id: uuidSchema,
  kind: z.enum(['file', 'version']),
  nodeId: uuidSchema,
  versionId: uuidSchema,
  blobId: uuidSchema,
  wrappedCvk: z.string(),
  encVmeta: z.string(),
  keyEpoch: z.number().int(),
  cipherSize: z.number().int(),
  chunkLog2: z.number().int(),
  totalChunks: z.number().int(),
  received: z.array(z.tuple([z.number().int(), z.number().int()])),
  createdAt: z.string(),
  expiresAt: z.string(),
});
export type UploadState = z.infer<typeof uploadStateSchema>;

export const createFileResponseSchema = z.object({
  node: syncNodeSchema,
  upload: uploadStateSchema,
});
export type CreateFileResponse = z.infer<typeof createFileResponseSchema>;

export const completeUploadResponseSchema = z.object({ node: syncNodeSchema });
export type CompleteUploadResponse = z.infer<typeof completeUploadResponseSchema>;

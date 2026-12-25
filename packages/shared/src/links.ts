import { z } from 'zod';
import { derivativeListSchema } from './derivatives.js';
import {
  authKeySchema,
  kdfInputSchema,
  kdfWireSchema,
  turnstileSchema,
  uuidSchema,
  wrappedKeySchema,
} from './auth.js';
import { b64Bytes } from './bytes.js';
import { keyEpochSchema } from './share.js';
import { encMetaSchema } from './tree.js';
import { newVersionRequestSchema } from './upload.js';

/**
 * Enlaces públicos y solicitudes de archivos (change 11, docs/criptografia.md §2.8–2.9, D-026).
 * Todo el material lo genera el navegador del dueño; el servidor valida formas y límites. El
 * secreto del enlace y la `pk_req` viajan solo en el fragmento `#` de la URL.
 */

/** Copia del dueño de un enlace: sobre XChaCha de `linkSecret ‖ K_link` (64 B) = 106 B. */
export const LINK_OWNER_COPY_BYTES = 106;
/**
 * NK de un archivo subido por solicitud, sellada hacia `pk_req`: sobre `[1][2]` + sealed box (48 B)
 * de `"fd/v1/seal-req" ‖ 0 ‖ nodeId ‖ requestId ‖ NK` (79 B) = 129 B.
 */
export const SEALED_REQUEST_KEY_BYTES = 129;
export const ENC_TITLE_MAX_BYTES = 1024;

/** Tope de descargas configurable de un enlace y de archivos/bytes de una solicitud. */
export const LINK_MAX_DOWNLOADS = 1_000_000;
export const REQUEST_MAX_FILES = 1000;
export const REQUEST_MAX_BYTES = 100_000_000_000;
export const REQUEST_MIN_BYTES = 1_000_000;
/** Caducidad máxima de una solicitud (días). */
export const REQUEST_MAX_DAYS = 90;

const isoDate = z
  .string()
  .max(40)
  .refine((v) => !Number.isNaN(Date.parse(v)), 'invalid date');

// --- Enlaces (dueño) -----------------------------------------------------------------------------

/** Parámetros de Argon2id de la contraseña del enlace (suelo v1, como las cuentas). */
export const linkPasswordKdfSchema = kdfInputSchema;

/** Credenciales de un enlace: cambian al crearlo o al cambiar/quitar la contraseña. */
const linkCredentialsShape = {
  keyEpoch: keyEpochSchema,
  wrappedNk: wrappedKeySchema,
  ownerCopy: b64Bytes({ length: LINK_OWNER_COPY_BYTES }),
  /** linkAuth (32 B): el servidor guarda solo su SHA-256. */
  linkAuth: authKeySchema,
  password: linkPasswordKdfSchema.nullable(),
};

export const createLinkRequestSchema = z
  .object({
    id: uuidSchema,
    ...linkCredentialsShape,
    expiresAt: isoDate.nullable(),
    maxDownloads: z.number().int().min(1).max(LINK_MAX_DOWNLOADS).nullable(),
  })
  .strict();

export const updateLinkRequestSchema = z
  .object({
    expiresAt: isoDate.nullable().optional(),
    maxDownloads: z.number().int().min(1).max(LINK_MAX_DOWNLOADS).nullable().optional(),
    credentials: z.object(linkCredentialsShape).strict().optional(),
  })
  .strict()
  .refine(
    (v) => v.expiresAt !== undefined || v.maxDownloads !== undefined || v.credentials !== undefined,
    'nothing to change',
  );

export const ownerLinkSchema = z.object({
  id: uuidSchema,
  nodeId: uuidSchema,
  keyEpoch: z.number().int(),
  ownerCopy: z.string(),
  hasPassword: z.boolean(),
  expiresAt: z.string().nullable(),
  maxDownloads: z.number().int().nullable(),
  downloadCount: z.number().int(),
  createdAt: z.string(),
});
export type OwnerLink = z.infer<typeof ownerLinkSchema>;

// --- Enlaces (visitante sin sesión) --------------------------------------------------------------

/** `GET /api/public/links/:id`: lo mínimo para derivar linkAuth (sin nombres ni tipo de nodo). */
export const publicLinkInfoSchema = z.object({
  password: kdfWireSchema.nullable(),
});
export type PublicLinkInfo = z.infer<typeof publicLinkInfoSchema>;

export const linkSessionRequestSchema = z.object({ linkAuth: authKeySchema }).strict();

export const linkSessionResponseSchema = z.object({
  token: z.string(),
  expiresAt: z.string(),
  nodeId: uuidSchema,
  type: z.enum(['folder', 'file']),
  wrappedNk: z.string(),
});
export type LinkSessionResponse = z.infer<typeof linkSessionResponseSchema>;

export const publicVersionSchema = z.object({
  id: uuidSchema,
  blobId: uuidSchema,
  wrappedCvk: z.string(),
  encVmeta: z.string(),
  cipherSize: z.number().int(),
  createdAt: z.string(),
  /** Derivados cifrados de la versión (change 13). */
  derivatives: derivativeListSchema.optional(),
});
export type PublicVersion = z.infer<typeof publicVersionSchema>;

/** Nodo visible por un enlace (la raíz con `parentId` null; sin dueño ni papelera). */
export const publicLinkNodeSchema = z.object({
  id: uuidSchema,
  parentId: uuidSchema.nullable(),
  type: z.enum(['folder', 'file']),
  encMeta: z.string(),
  wrappedKey: z.string(),
  keyEpoch: z.number().int(),
  cipherBytes: z.number().int(),
  updatedAt: z.string(),
  current: publicVersionSchema.nullable(),
});
export type PublicLinkNode = z.infer<typeof publicLinkNodeSchema>;

export const publicLinkNodesQuerySchema = z.object({
  after: uuidSchema.optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(1000),
});
export const publicLinkNodesResponseSchema = z.object({
  nodes: z.array(publicLinkNodeSchema),
  hasMore: z.boolean(),
});
export type PublicLinkNodesResponse = z.infer<typeof publicLinkNodesResponseSchema>;

// --- Solicitudes (dueño) -------------------------------------------------------------------------

export const createFileRequestRequestSchema = z
  .object({
    id: uuidSchema,
    keyEpoch: keyEpochSchema,
    pkReq: b64Bytes({ length: 32 }),
    ownerKey: wrappedKeySchema,
    encTitle: b64Bytes({ min: 42, max: ENC_TITLE_MAX_BYTES }),
    /** reqAuth = HKDF(reqSecret, "fd/v1/req/auth") (32 B): el servidor guarda solo su SHA-256. */
    reqAuth: authKeySchema,
    askName: z.boolean(),
    expiresAt: isoDate,
    maxFiles: z.number().int().min(1).max(REQUEST_MAX_FILES),
    maxBytes: z.number().int().min(REQUEST_MIN_BYTES).max(REQUEST_MAX_BYTES),
  })
  .strict();

export const ownerFileRequestSchema = z.object({
  id: uuidSchema,
  folderId: uuidSchema,
  keyEpoch: z.number().int(),
  pkReq: z.string(),
  ownerKey: z.string(),
  encTitle: z.string(),
  askName: z.boolean(),
  expiresAt: z.string(),
  maxFiles: z.number().int(),
  maxBytes: z.number().int(),
  usedFiles: z.number().int(),
  usedBytes: z.number().int(),
  closedAt: z.string().nullable(),
  createdAt: z.string(),
  /** Archivos recibidos aún sellados hacia la solicitud (sin aceptar por el dueño). */
  pending: z.number().int(),
});
export type OwnerFileRequest = z.infer<typeof ownerFileRequestSchema>;

/**
 * `POST /api/nodes/:id/adopt`: aceptar un archivo de una solicitud como una rotación (§2.9): NK
 * nueva envuelta por la carpeta a la epoch siguiente, `enc_meta` re-cifrado y la CVK de cada versión
 * re-envuelta. `keyEpoch` es la epoch vigente del archivo; `versions` debe cubrir todas.
 */
export const adoptNodeRequestSchema = z
  .object({
    keyEpoch: keyEpochSchema,
    parentKeyEpoch: keyEpochSchema,
    wrappedKey: wrappedKeySchema,
    encMeta: encMetaSchema,
    versions: z
      .array(z.object({ id: uuidSchema, wrappedCvk: wrappedKeySchema }).strict())
      .min(1)
      .max(1),
  })
  .strict();

// --- Solicitudes (remitente sin cuenta) ----------------------------------------------------------

/** Sin cuota ni uso del dueño: solo los límites de la propia solicitud. */
export const publicRequestInfoSchema = z.object({
  encTitle: z.string(),
  askName: z.boolean(),
  expiresAt: z.string(),
  maxFiles: z.number().int(),
  maxBytes: z.number().int(),
});
export type PublicRequestInfo = z.infer<typeof publicRequestInfoSchema>;

/** El remitente prueba que tiene el fragmento con `reqAuth` (derivado de él). */
export const requestSessionRequestSchema = z
  .object({ reqAuth: authKeySchema, turnstile: turnstileSchema })
  .strict();
export const requestSessionResponseSchema = z.object({ token: z.string(), expiresAt: z.string() });
export type RequestSessionResponse = z.infer<typeof requestSessionResponseSchema>;

/** Archivo nuevo de un remitente: NK sellada hacia `pk_req` + primera versión. */
export const publicCreateFileSchema = z
  .object({
    id: uuidSchema,
    encMeta: encMetaSchema,
    wrappedKey: b64Bytes({ length: SEALED_REQUEST_KEY_BYTES }),
    version: newVersionRequestSchema,
  })
  .strict();

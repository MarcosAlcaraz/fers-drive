import { z } from 'zod';
import { usernameSchema, uuidSchema, wrappedKeySchema } from './auth.js';
import { b64Bytes } from './bytes.js';
import { encMetaSchema, syncNodeSchema } from './tree.js';

/**
 * Contratos de compartir con usuarios (change 10, docs/criptografia.md §2.7). Las claves selladas y
 * las firmas las genera el navegador del propietario; el servidor solo valida su forma.
 */

export const shareRoleSchema = z.enum(['reader', 'editor']);
export type ShareRole = z.infer<typeof shareRoleSchema>;

/** Epoch de clave de un nodo (u32 en el AAD; aquí acotado a int32 positivo). */
export const keyEpochSchema = z.number().int().min(0).max(2_147_483_646);

/**
 * NK sellada para el destinatario: sobre `[1][2]` + sealed box (48 B) de
 * `"fd/v1/seal-user" ‖ 0 ‖ nodeId(16) ‖ epoch(4) ‖ NK(32)` (68 B) = 118 B.
 */
export const SEALED_USER_KEY_BYTES = 118;
export const sealedUserKeySchema = b64Bytes({ length: SEALED_USER_KEY_BYTES });
export const signatureSchema = b64Bytes({ length: 64 });

/** Claves públicas de un usuario tal como las sirve el servidor (base64url). */
export const publicIdentitySchema = z.object({
  id: uuidSchema,
  username: z.string(),
  pkEnc: z.string(),
  pkSign: z.string(),
  pkSig: z.string(),
  keyVersion: z.number().int(),
});
export type PublicIdentity = z.infer<typeof publicIdentitySchema>;

/** `GET /api/users/lookup?username=`: búsqueda exacta (sin listados ni prefijos). */
export const userLookupQuerySchema = z.object({ username: usernameSchema });

/** `POST /api/nodes/:id/shares`: grant nuevo (id generado por el cliente). */
export const createShareRequestSchema = z
  .object({
    id: uuidSchema,
    granteeId: uuidSchema,
    role: shareRoleSchema,
    keyEpoch: keyEpochSchema,
    granteeKeyVersion: z.number().int().min(1),
    sealedKey: sealedUserKeySchema,
    signature: signatureSchema,
  })
  .strict();

/** `PATCH /api/shares/:id`: cambiar el rol (el rol va firmado: firma nueva sobre el mismo sobre). */
export const updateShareRequestSchema = z
  .object({ role: shareRoleSchema, keyEpoch: keyEpochSchema, signature: signatureSchema })
  .strict();

/** Grant visto por el propietario (`GET /api/nodes/:id/shares`). */
export const outgoingShareSchema = z.object({
  id: uuidSchema,
  nodeId: uuidSchema,
  role: shareRoleSchema,
  keyEpoch: z.number().int(),
  granteeKeyVersion: z.number().int(),
  sealedKey: z.string(),
  signature: z.string(),
  grantee: publicIdentitySchema,
  createdAt: z.string(),
});
export type OutgoingShare = z.infer<typeof outgoingShareSchema>;

export const nodeSharesResponseSchema = z.object({
  /** Grants sobre el propio nodo. */
  direct: z.array(outgoingShareSchema),
  /** Grants sobre carpetas superiores (acceso heredado). */
  inherited: z.array(outgoingShareSchema),
  /** ¿Hay una rotación de claves pendiente en este nodo? */
  rotationPending: z.boolean(),
});
export type NodeSharesResponse = z.infer<typeof nodeSharesResponseSchema>;

/** Grant recibido (`GET /api/shares/received`): todo lo necesario para abrirlo en el navegador. */
export const incomingShareSchema = z.object({
  id: uuidSchema,
  role: shareRoleSchema,
  keyEpoch: z.number().int(),
  sealedKey: z.string(),
  signature: z.string(),
  owner: publicIdentitySchema,
  node: syncNodeSchema,
  createdAt: z.string(),
});
export type IncomingShare = z.infer<typeof incomingShareSchema>;

export const SHARED_TREE_PAGE_MAX = 1000;
export const sharedTreeQuerySchema = z.object({
  after: uuidSchema.optional(),
  limit: z.coerce.number().int().min(1).max(SHARED_TREE_PAGE_MAX).default(1000),
});

/** Nodos visibles del subárbol de un grant recibido (sin la papelera), por páginas de id. */
export const sharedTreeResponseSchema = z.object({
  nodes: z.array(syncNodeSchema),
  hasMore: z.boolean(),
});
export type SharedTreeResponse = z.infer<typeof sharedTreeResponseSchema>;

// --- Rotación de claves ---------------------------------------------------------------------------

/** Límites de una rotación en una sola petición (el resto queda documentado como límite). */
export const ROTATION_MAX_NODES = 20_000;
export const ROTATION_MAX_VERSIONS = 100_000;

/** `GET /api/nodes/:id/rotation`: el subárbol completo (incluida la papelera) a re-envolver. */
export const rotationPlanSchema = z.object({
  rootId: uuidSchema,
  /** Padre del nodo raíz de la rotación (su NK no cambia). */
  parentId: uuidSchema,
  nodes: z.array(
    z.object({
      id: uuidSchema,
      parentId: uuidSchema,
      keyEpoch: z.number().int(),
      wrappedKey: z.string(),
      encMeta: z.string(),
      /** `sealed_request`: archivo de una solicitud sin aceptar (NK sellada hacia su pk_req). */
      wrapKind: z.enum(['master', 'parent', 'sealed_request', 'sealed_import']),
      wrapRef: uuidSchema.nullable(),
    }),
  ),
  versions: z.array(z.object({ id: uuidSchema, nodeId: uuidSchema, wrappedCvk: z.string() })),
  /** Enlaces del subárbol con la copia del dueño (change 11): solo se mantienen los que abre su MK. */
  links: z.array(
    z.object({
      id: uuidSchema,
      nodeId: uuidSchema,
      keyEpoch: z.number().int(),
      ownerCopy: z.string(),
    }),
  ),
  /** Solicitudes del subárbol con la sk_req envuelta para el dueño (change 11). */
  requests: z.array(
    z.object({
      id: uuidSchema,
      folderId: uuidSchema,
      keyEpoch: z.number().int(),
      pkReq: z.string(),
      ownerKey: z.string(),
    }),
  ),
  /**
   * Grants del subárbol con su sobre, firma y epoch actuales: el navegador del dueño verifica SU
   * firma antes de re-sellar (un grant que no firmó no se re-sella; change 10, A1).
   */
  shares: z.array(
    z.object({
      id: uuidSchema,
      nodeId: uuidSchema,
      role: shareRoleSchema,
      keyEpoch: z.number().int(),
      granteeKeyVersion: z.number().int(),
      sealedKey: z.string(),
      signature: z.string(),
      grantee: publicIdentitySchema,
    }),
  ),
});
export type RotationPlan = z.infer<typeof rotationPlanSchema>;

/**
 * `POST /api/nodes/:id/rotation`: el resultado, atómico. Cada nodo lleva el epoch y el padre que
 * esperaba el cliente; el servidor exige que el subárbol, sus versiones y sus grants coincidan
 * exactamente con lo enviado (si algo cambió entretanto: `409 rotation_stale`).
 */
export const rotationCommitSchema = z
  .object({
    nodes: z
      .array(
        z
          .object({
            id: uuidSchema,
            parentId: uuidSchema,
            keyEpoch: keyEpochSchema,
            wrappedKey: wrappedKeySchema,
            encMeta: encMetaSchema,
          })
          .strict(),
      )
      .max(ROTATION_MAX_NODES),
    versions: z
      .array(z.object({ id: uuidSchema, wrappedCvk: wrappedKeySchema }).strict())
      .max(ROTATION_MAX_VERSIONS),
    shares: z
      .array(
        z
          .object({ id: uuidSchema, sealedKey: sealedUserKeySchema, signature: signatureSchema })
          .strict(),
      )
      .max(ROTATION_MAX_NODES),
    /** Grants que no se re-sellan (no firmados por el dueño, de una epoch vieja o revocados). */
    dropShares: z.array(uuidSchema).max(ROTATION_MAX_NODES).default([]),
    /**
     * Cuarentena (M3): nodos que el dueño confirmó sacar del subárbol porque su NK o alguna de sus
     * versiones no abre. Pasan a la papelera, colgando de la raíz del dueño, con su NK antigua (y
     * su subárbol): no se rotan ni se borran. `wrappedKey` es esa NK antigua re-envuelta para la
     * raíz (solo si el cliente pudo abrirla; si no, se conserva el sobre ilegible).
     */
    quarantine: z
      .array(z.object({ id: uuidSchema, wrappedKey: wrappedKeySchema.optional() }).strict())
      .max(ROTATION_MAX_NODES)
      .default([]),
    /** Enlaces mantenidos: NK nueva envuelta con su K_link y copia del dueño a la epoch nueva. */
    links: z
      .array(
        z
          .object({
            id: uuidSchema,
            wrappedNk: wrappedKeySchema,
            ownerCopy: b64Bytes({ length: 106 }),
          })
          .strict(),
      )
      .max(ROTATION_MAX_NODES)
      .default([]),
    /** Enlaces que no se mantienen (no del dueño, epoch vieja o revocados): se borran. */
    dropLinks: z.array(uuidSchema).max(ROTATION_MAX_NODES).default([]),
    requests: z
      .array(z.object({ id: uuidSchema, ownerKey: wrappedKeySchema }).strict())
      .max(ROTATION_MAX_NODES)
      .default([]),
    dropRequests: z.array(uuidSchema).max(ROTATION_MAX_NODES).default([]),
  })
  .strict();

// --- Llavero de contactos (enc_prefs) --------------------------------------------------------------

export const PREFS_MAX_BYTES = 256 * 1024;
export const prefsResponseSchema = z.object({
  encPrefs: z.string().nullable(),
  version: z.number().int(),
});
export type PrefsResponse = z.infer<typeof prefsResponseSchema>;
export const putPrefsRequestSchema = z
  .object({
    encPrefs: b64Bytes({ min: 42, max: PREFS_MAX_BYTES }),
    expectedVersion: z.number().int().min(0),
  })
  .strict();

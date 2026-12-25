import { z } from 'zod';
import { authKeySchema, totpCodeSchema, uuidSchema, wrappedKeySchema } from './auth.js';
import { type SyncNode, encMetaSchema } from './tree.js';

/**
 * Importación del admin desde una ruta montada (change 17, D-031). El servidor solo lee fuentes
 * configuradas (`FD_IMPORT_ROOTS`); la web las nombra por su identificador y, dentro de cada una,
 * por rutas relativas que el servidor normaliza y confina. Las rutas viajan en el cuerpo (POST),
 * nunca en la URL, para que no acaben en los registros.
 */

/** Identificador de una fuente: el nombre de `FD_IMPORT_ROOTS` (`usb1=/import/usb1`). */
export const IMPORT_SOURCE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const importSourceSchema = z.string().regex(IMPORT_SOURCE_RE);

/** Longitud máxima de un componente (en caracteres) y de una ruta relativa. */
export const IMPORT_NAME_MAX = 255;
export const IMPORT_PATH_MAX = 4096;
/** Carpetas o archivos elegidos a la vez. */
export const IMPORT_SELECTION_MAX = 100;
/** Entradas que devuelve el explorador por carpeta (el resto solo se cuenta). */
export const IMPORT_BROWSE_MAX = 2000;
/** Nodos aceptados por petición (lote atómico). */
export const IMPORT_ACCEPT_BATCH = 100;

/**
 * ¿Es válido `name` como nombre de nodo importado? Sin separadores, sin `.`/`..`, sin caracteres
 * de control y con longitud acotada. (Los bytes que no son UTF-8 válido los descarta el servidor
 * antes de llegar aquí.)
 */
export function isValidImportName(name: string): boolean {
  if (name.length === 0 || name.length > IMPORT_NAME_MAX) return false;
  if (name === '.' || name === '..') return false;
  // eslint-disable-next-line no-control-regex
  if (/[/\u0000-\u001f\u007f]/.test(name)) return false;
  return name.trim().length > 0;
}

/** Ruta relativa a la raíz de la fuente: `''` (la raíz) o componentes válidos separados por `/`. */
export const importRelPathSchema = z
  .string()
  .max(IMPORT_PATH_MAX)
  .refine((p) => p === '' || p.split('/').every(isValidImportName), 'invalid path');

export const importUnlockRequestSchema = z
  .object({ authKey: authKeySchema, totpCode: totpCodeSchema })
  .strict();
export const importUnlockResponseSchema = z.object({ unlockedUntil: z.string() });

export const importSourceInfoSchema = z.object({
  name: z.string(),
  /** null = disponible; si no, el motivo (`missing`, `denied`, `overlap`, `not_directory`…). */
  problem: z.string().nullable(),
  /** La ruta admite escritura: se recomienda montarla como solo lectura. */
  writable: z.boolean(),
});
export type ImportSourceInfo = z.infer<typeof importSourceInfoSchema>;

export const importBrowseRequestSchema = z
  .object({ source: importSourceSchema, path: importRelPathSchema })
  .strict();

export const importEntrySchema = z.object({
  name: z.string(),
  /** `other`: enlace simbólico, dispositivo, FIFO, socket o nombre no válido (no se importa). */
  type: z.enum(['folder', 'file', 'other']),
  size: z.number().int().nullable(),
  mtime: z.string().nullable(),
  /** Motivo por el que no se importaría (`symlink`, `special`, `invalid_name`, `other_device`). */
  skip: z.string().nullable(),
});
export type ImportEntry = z.infer<typeof importEntrySchema>;

export const importBrowseResponseSchema = z.object({
  path: z.string(),
  entries: z.array(importEntrySchema),
  /** Totales de esta carpeta (solo el primer nivel). */
  totals: z.object({
    folders: z.number().int(),
    files: z.number().int(),
    bytes: z.number().int(),
    skipped: z.number().int(),
  }),
  /** Entradas que no se devuelven por pasar de `IMPORT_BROWSE_MAX`. */
  truncated: z.number().int(),
});
export type ImportBrowseResponse = z.infer<typeof importBrowseResponseSchema>;

export const importScanRequestSchema = z
  .object({
    source: importSourceSchema,
    paths: z.array(importRelPathSchema).min(1).max(IMPORT_SELECTION_MAX),
  })
  .strict();

export const importScanResponseSchema = z.object({
  folders: z.number().int(),
  files: z.number().int(),
  bytes: z.number().int(),
  /** Bytes cifrados que ocuparía (cabeceras y etiquetas incluidas). */
  cipherBytes: z.number().int(),
  skipped: z.number().int(),
  /** El recuento se cortó (demasiados nodos, demasiado profundo o tiempo agotado). */
  truncated: z.boolean(),
  /** Supera el máximo de nodos de una importación o del usuario. */
  tooMany: z.boolean(),
});
export type ImportScanResponse = z.infer<typeof importScanResponseSchema>;

export const createImportRequestSchema = z
  .object({
    /** Lo genera el navegador y lo anota en el llavero antes de pedirlo (D-031). */
    id: uuidSchema,
    /**
     * Id de la carpeta raíz de la importación, también elegido por el navegador y anotado en el
     * llavero: solo se abre o acepta lo que cuelga de ella (ancla estructural, D-031).
     */
    rootNodeId: uuidSchema,
    source: importSourceSchema,
    paths: z.array(importRelPathSchema).min(1).max(IMPORT_SELECTION_MAX),
    /** Carpeta propia y aceptada donde se crea la carpeta raíz de la importación. */
    destParentId: uuidSchema,
    /** Nombre de la carpeta raíz (p. ej. «Importado de USB – 2026-12-24»); no se guarda en claro. */
    rootName: z.string().refine(isValidImportName, 'invalid name'),
  })
  .strict();

export const IMPORT_STATUSES = [
  'running',
  'cancelling',
  'completed',
  'cancelled',
  'failed',
] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];

export const importJobSchema = z.object({
  id: z.string(),
  source: z.string(),
  status: z.enum(IMPORT_STATUSES),
  rootNodeId: z.string(),
  destParentId: z.string(),
  totalFiles: z.number().int(),
  totalBytes: z.number().int(),
  doneFiles: z.number().int(),
  doneBytes: z.number().int(),
  skipped: z.number().int(),
  failed: z.number().int(),
  /** Código del fallo general (`source_unavailable`, `insufficient_storage`, …). */
  errorCode: z.string().nullable(),
  /** Informe sellado hacia la `pk_enc` del admin (base64url), al terminar. */
  encReport: z.string().nullable(),
  /** Nodos de esta importación aún sin aceptar. */
  pendingNodes: z.number().int(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type ImportJob = z.infer<typeof importJobSchema>;

/**
 * `POST /api/admin/imports/:id/accept`: lote atómico de nodos aceptados, de arriba abajo (el padre
 * de cada uno ya aceptado o antes en el mismo lote). Igual que `adopt` del 11 por cada nodo.
 */
export const acceptImportRequestSchema = z
  .object({
    nodes: z
      .array(
        z
          .object({
            id: uuidSchema,
            keyEpoch: z.number().int().min(0).max(2_147_483_646),
            parentKeyEpoch: z.number().int().min(0).max(2_147_483_647),
            wrappedKey: wrappedKeySchema,
            encMeta: encMetaSchema,
            versions: z
              .array(z.object({ id: uuidSchema, wrappedCvk: wrappedKeySchema }).strict())
              .max(1),
          })
          .strict(),
      )
      .min(1)
      .max(IMPORT_ACCEPT_BATCH),
  })
  .strict();
/** Respuesta: los nodos aceptados tal como quedan (la web los comprueba campo a campo). */
export interface AcceptImportResponse {
  accepted: number;
  nodes: SyncNode[];
  /** CVK re-envueltas tal como quedan (base64url), por versión. */
  versions: { id: string; nodeId: string; wrappedCvk: string }[];
}

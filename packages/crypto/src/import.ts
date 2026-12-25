import { type Bytes, concatBytes, fromUtf8, memzero, utf8 } from './bytes.js';
import { contextAad, openSealed, sealToPublicKey } from './envelope.js';
import { CryptoError } from './errors.js';
import { openSealedNodeKeyForImport, sealNodeKeyForImport } from './identity.js';
import { type Id, idToBytes } from './ids.js';
import { generateKey, unwrapContentKey, wrapContentKey, wrapNodeKey } from './keys.js';
import {
  type NodeMeta,
  type VersionMeta,
  decryptNodeMeta,
  encryptNodeMeta,
  encryptVersionMeta,
  pad,
  unpad,
} from './metadata.js';

/**
 * Importación del admin desde una ruta montada (change 17, D-031, §2.10 de criptografia.md).
 *
 * - El servidor lee el claro (excepción aceptada: es el disco del propietario) y, por cada nodo,
 *   genera una NK nueva y, por cada archivo, una CVK nueva. La NK va sellada hacia la `pk_enc` del
 *   admin con `fd/v1/seal-import ‖ nodeId ‖ importId ‖ NK` (`wrap_kind = sealed_import`,
 *   `wrap_ref = importId`), cada nodo por separado: así la aceptación puede ir por lotes de arriba
 *   abajo sin que un nodo aceptado quede nunca envuelto por una NK que conoce el servidor.
 * - Aceptar (en el navegador del admin) es una rotación del nodo: NK nueva envuelta por la del
 *   padre (ya aceptado) a la epoch siguiente, `enc_meta` re-cifrado y las CVK re-envueltas. La CVK
 *   en sí no cambia (el servidor conoció el contenido; los datos nuevos usan CVK nuevas).
 * - El informe de errores (rutas de origen) va sellado hacia la `pk_enc` del admin con la etiqueta
 *   `fd/v1/import-report ‖ importId`: en la BD no queda ningún nombre en claro.
 */

export interface ImportNodeMaterial {
  wrappedKey: Bytes;
  encMeta: Bytes;
}

/** Material de un nodo importado (lo usa el servidor). El llamador borra `nk` al terminar. */
export async function sealImportNode(
  adminEncPk: Uint8Array,
  p: { nodeId: Id; importId: Id; nk: Uint8Array; meta: NodeMeta },
): Promise<ImportNodeMaterial> {
  return {
    wrappedKey: await sealNodeKeyForImport(adminEncPk, {
      nodeId: p.nodeId,
      importId: p.importId,
      nk: p.nk,
    }),
    encMeta: await encryptNodeMeta(p.nk, p.nodeId, p.meta),
  };
}

/** CVK envuelta por la NK (epoch 0) y `enc_vmeta` de la versión de un archivo importado. */
export async function wrapImportVersion(p: {
  nk: Uint8Array;
  cvk: Uint8Array;
  nodeId: Id;
  versionId: Id;
  blobId: Id;
  meta: VersionMeta;
}): Promise<{ wrappedCvk: Bytes; encVmeta: Bytes }> {
  return {
    wrappedCvk: await wrapContentKey(p.nk, p.cvk, {
      versionId: p.versionId,
      nodeId: p.nodeId,
      epoch: 0,
    }),
    encVmeta: await encryptVersionMeta(p.cvk, p.blobId, p.meta),
  };
}

export interface RekeyImportInput {
  /** sk_enc ‖ pk_enc del admin. */
  keys: { secretKey: Uint8Array; publicKey: Uint8Array };
  importId: Id;
  node: { id: Id; parentId: Id; keyEpoch: number; wrappedKey: Uint8Array; encMeta: Uint8Array };
  /** NK vigente del padre (aceptado). */
  parentNk: Uint8Array;
  /** Versiones del archivo (vacío en carpetas). */
  versions: { id: Id; wrappedCvk: Uint8Array }[];
}

export interface RekeyImportOutput {
  keyEpoch: number;
  wrappedKey: Bytes;
  encMeta: Bytes;
  versions: { id: Id; wrappedCvk: Bytes }[];
  /** NK nueva (el llamador la guarda o la borra). */
  nk: Bytes;
  meta: NodeMeta;
}

/** Abre la NK sellada de un nodo importado (comprueba nodeId e importId: separación de dominio). */
export function openImportNodeKey(
  keys: { secretKey: Uint8Array; publicKey: Uint8Array },
  sealed: Uint8Array,
  expected: { nodeId: Id; importId: Id },
): Promise<Bytes> {
  return openSealedNodeKeyForImport(keys, sealed, expected);
}

/**
 * Aceptar un nodo importado (§2.10): la NK sellada la eligió el servidor; conservarla le dejaría
 * leer lo que el admin escriba después. NK nueva, `enc_meta` re-cifrado y TODAS las CVK
 * re-envueltas a la epoch siguiente. Si algo no abre, lanza y el nodo queda sin aceptar.
 */
export async function rekeySealedImport(input: RekeyImportInput): Promise<RekeyImportOutput> {
  const oldNk = await openImportNodeKey(input.keys, input.node.wrappedKey, {
    nodeId: input.node.id,
    importId: input.importId,
  });
  try {
    return await rekeyWithOldKey(oldNk, input.node, input.parentNk, input.versions);
  } finally {
    memzero(oldNk);
  }
}

/**
 * Núcleo común de la aceptación con NK nueva (solicitudes del 11 e importaciones del 17): a partir
 * de la NK antigua (ya abierta), genera la nueva, re-cifra `enc_meta` y re-envuelve las CVK.
 */
export async function rekeyWithOldKey(
  oldNk: Uint8Array,
  node: { id: Id; parentId: Id; keyEpoch: number; encMeta: Uint8Array },
  parentNk: Uint8Array,
  inputVersions: { id: Id; wrappedCvk: Uint8Array }[],
): Promise<RekeyImportOutput> {
  if (node.keyEpoch >= 2_147_483_646) throw new CryptoError('invalid_argument', 'epoch agotado');
  const epoch = node.keyEpoch + 1;
  const nk = generateKey();
  const cvks: Bytes[] = [];
  try {
    const meta = await decryptNodeMeta(oldNk, node.id, node.encMeta);
    const versions: { id: Id; wrappedCvk: Bytes }[] = [];
    for (const v of inputVersions) {
      const cvk = await unwrapContentKey(oldNk, v.wrappedCvk, {
        versionId: v.id,
        nodeId: node.id,
        epoch: node.keyEpoch,
      });
      cvks.push(cvk);
      versions.push({
        id: v.id,
        wrappedCvk: await wrapContentKey(nk, cvk, { versionId: v.id, nodeId: node.id, epoch }),
      });
    }
    return {
      keyEpoch: epoch,
      wrappedKey: await wrapNodeKey(parentNk, nk, {
        childId: node.id,
        parentId: node.parentId,
        epoch,
      }),
      encMeta: await encryptNodeMeta(nk, node.id, meta),
      versions,
      nk,
      meta,
    };
  } catch (error) {
    memzero(nk);
    throw error;
  } finally {
    memzero(...cvks);
  }
}

// --- Informe sellado ----------------------------------------------------------------------------

export interface ImportReport {
  /** Errores por archivo o carpeta: ruta relativa a la fuente y código. */
  errors: { path: string; code: string }[];
  /** Errores que no caben en la lista (solo se cuentan). */
  truncated: number;
}

const reportPrefix = (importId: Id) => contextAad('fd/v1/import-report', idToBytes(importId));

/** Informe final sellado hacia la `pk_enc` del admin (lo hace el servidor). */
export async function sealImportReport(
  adminEncPk: Uint8Array,
  importId: Id,
  report: ImportReport,
): Promise<Bytes> {
  const raw = utf8(JSON.stringify(report));
  const padded = pad(raw);
  try {
    return await sealToPublicKey(adminEncPk, concatBytes(reportPrefix(importId), padded));
  } finally {
    memzero(raw, padded);
  }
}

export async function openImportReport(
  keys: { secretKey: Uint8Array; publicKey: Uint8Array },
  importId: Id,
  sealed: Uint8Array,
): Promise<ImportReport> {
  const pt = await openSealed(keys.publicKey, keys.secretKey, sealed);
  const prefix = reportPrefix(importId);
  try {
    if (pt.byteLength < prefix.byteLength || !prefix.every((byte, i) => pt[i] === byte)) {
      throw new CryptoError('context_mismatch', 'el informe no es de esta importación');
    }
    const value = JSON.parse(fromUtf8(unpad(pt.subarray(prefix.byteLength)))) as unknown;
    const errors = (value as { errors?: unknown }).errors;
    const truncated = (value as { truncated?: unknown }).truncated;
    if (!Array.isArray(errors) || !Number.isSafeInteger(truncated)) {
      throw new CryptoError('invalid_metadata', 'informe ilegible');
    }
    return {
      errors: errors
        .filter(
          (e): e is { path: string; code: string } =>
            typeof e?.path === 'string' &&
            typeof e?.code === 'string' &&
            e.path.length <= 4096 &&
            e.code.length <= 64,
        )
        .slice(0, 10_000),
      truncated: truncated as number,
    };
  } catch (error) {
    if (error instanceof CryptoError) throw error;
    throw new CryptoError('invalid_metadata', 'informe ilegible');
  } finally {
    memzero(pt);
  }
}

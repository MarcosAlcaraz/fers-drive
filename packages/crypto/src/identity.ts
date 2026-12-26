import { type Bytes, concatBytes, constantTimeEqual, memzero, u32be, u8, utf8 } from './bytes.js';
import { contextAad, openSealed, sealToPublicKey } from './envelope.js';
import { CryptoError } from './errors.js';
import { type Id, idToBytes } from './ids.js';
import { randomBytes } from './rng.js';
import { getSodium } from './sodium.js';

/**
 * Identidad del usuario: X25519 (`pk_enc`/`sk_enc`) para recibir NK selladas y Ed25519
 * (`pk_sign`/semilla) para firmar `pk_enc` y los grants. Los pares se generan a partir de semillas
 * de 32 bytes de `randomBytes` (permite vectores deterministas en pruebas).
 */
export interface Identity {
  encPublicKey: Bytes;
  encSecretKey: Bytes;
  signPublicKey: Bytes;
  /** Semilla Ed25519 de 32 bytes: es lo que se envuelve como sk_sign. */
  signSeed: Bytes;
}

export interface BoxKeyPair {
  publicKey: Bytes;
  secretKey: Bytes;
}

/** Par X25519 (también para `pk_req`/`sk_req` de solicitudes). */
export async function generateBoxKeyPair(): Promise<BoxKeyPair> {
  const sodium = await getSodium();
  const seed = randomBytes(32);
  const kp = sodium.crypto_box_seed_keypair(seed);
  memzero(seed);
  return { publicKey: kp.publicKey as Bytes, secretKey: kp.privateKey as Bytes };
}

export async function boxPublicKeyFromSecret(secretKey: Uint8Array): Promise<Bytes> {
  const sodium = await getSodium();
  return sodium.crypto_scalarmult_base(secretKey) as Bytes;
}

export async function signPublicKeyFromSeed(seed: Uint8Array): Promise<Bytes> {
  const sodium = await getSodium();
  const kp = sodium.crypto_sign_seed_keypair(seed);
  memzero(kp.privateKey);
  return kp.publicKey as Bytes;
}

export async function generateIdentity(): Promise<Identity> {
  const enc = await generateBoxKeyPair();
  const signSeed = randomBytes(32);
  return {
    encPublicKey: enc.publicKey,
    encSecretKey: enc.secretKey,
    signPublicKey: await signPublicKeyFromSeed(signSeed),
    signSeed,
  };
}

async function sign(signSeed: Uint8Array, message: Uint8Array): Promise<Bytes> {
  const sodium = await getSodium();
  const kp = sodium.crypto_sign_seed_keypair(signSeed);
  try {
    return sodium.crypto_sign_detached(message, kp.privateKey) as Bytes;
  } finally {
    memzero(kp.privateKey);
  }
}

async function verify(
  signPk: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  if (signPk.byteLength !== 32 || signature.byteLength !== 64) return false;
  const sodium = await getSodium();
  try {
    return sodium.crypto_sign_verify_detached(signature, message, signPk);
  } catch {
    return false;
  }
}

// --- Firma de pk_enc: Ed25519(sk_sign, "fd/v1/pk" ‖ 0 ‖ userId ‖ pk_enc) -------------------------

function pkMessage(userId: Id, encPk: Uint8Array): Bytes {
  if (encPk.byteLength !== 32) throw new TypeError('pk_enc de 32 bytes requerida');
  return concatBytes(utf8('fd/v1/pk\u0000'), idToBytes(userId), encPk);
}

export function signEncryptionKey(signSeed: Uint8Array, userId: Id, encPk: Uint8Array) {
  return sign(signSeed, pkMessage(userId, encPk));
}

export function verifyEncryptionKey(
  signPk: Uint8Array,
  userId: Id,
  encPk: Uint8Array,
  sig: Uint8Array,
) {
  return verify(signPk, pkMessage(userId, encPk), sig);
}

/** Huella para comparar fuera de banda: BLAKE2b-256(pk_sign ‖ pk_enc) en hex agrupado. */
export async function identityFingerprint(signPk: Uint8Array, encPk: Uint8Array): Promise<string> {
  const sodium = await getSodium();
  const h = sodium.crypto_generichash(32, concatBytes(utf8('fd/v1/fp\u0000'), signPk, encPk), null);
  return sodium.to_hex(h).toUpperCase().match(/.{4}/g)!.slice(0, 12).join(' ');
}

// --- Grants -----------------------------------------------------------------------------------

export type GrantRole = 'reader' | 'editor';
const ROLE: Record<GrantRole, number> = { reader: 1, editor: 2 };

export interface GrantContext {
  grantId: Id;
  nodeId: Id;
  granteeId: Id;
  role: GrantRole;
  epoch: number;
  /** Versión de las claves del destinatario para la que se selló (`identity_key_version`). */
  granteeKeyVersion: number;
  /**
   * `pk_enc` del destinatario para la que se selló: la firma cubre su BLAKE2b, así que al re-sellar
   * (rotación) el dueño detecta si el servidor cambió la clave del destinatario (change 10, A1).
   */
  granteePkEnc: Uint8Array;
  /** `sealed_key` tal como se guarda (sobre `[1][2][sealed]`). */
  sealed: Uint8Array;
}

async function grantMessage(g: GrantContext): Promise<Bytes> {
  const sodium = await getSodium();
  if (g.granteePkEnc.byteLength !== 32) throw new TypeError('pk_enc de 32 bytes requerida');
  return concatBytes(
    utf8('fd/v1/grant\u0000'),
    idToBytes(g.grantId),
    idToBytes(g.nodeId),
    idToBytes(g.granteeId),
    u8(ROLE[g.role]),
    u32be(g.epoch),
    u32be(g.granteeKeyVersion),
    sodium.crypto_generichash(32, g.granteePkEnc, null),
    sodium.crypto_generichash(32, g.sealed, null),
  );
}

export async function signGrant(signSeed: Uint8Array, grant: GrantContext): Promise<Bytes> {
  return sign(signSeed, await grantMessage(grant));
}

export async function verifyGrant(
  signPk: Uint8Array,
  grant: GrantContext,
  sig: Uint8Array,
): Promise<boolean> {
  return verify(signPk, await grantMessage(grant), sig);
}

// --- NK selladas ----------------------------------------------------------------------------
// Carga = `etiqueta ‖ 0x00 ‖ campos ‖ NK`, con etiqueta distinta por uso (separación de dominio):
//   compartir  `fd/v1/seal-user   ‖ nodeId ‖ u32 epoch ‖ NK`
//   solicitud  `fd/v1/seal-req    ‖ nodeId ‖ requestId ‖ NK`
//   USB        `fd/v1/seal-import ‖ nodeId ‖ importId ‖ NK`

type BoxKeys = { publicKey: Uint8Array; secretKey: Uint8Array };

const sealPrefix = {
  user: (nodeId: Id, epoch: number) =>
    contextAad('fd/v1/seal-user', idToBytes(nodeId), u32be(epoch)),
  req: (nodeId: Id, requestId: Id) =>
    contextAad('fd/v1/seal-req', idToBytes(nodeId), idToBytes(requestId)),
  import: (nodeId: Id, importId: Id) =>
    contextAad('fd/v1/seal-import', idToBytes(nodeId), idToBytes(importId)),
};

function sealWithPrefix(pk: Uint8Array, prefix: Uint8Array, nk: Uint8Array) {
  if (nk.byteLength !== 32) throw new TypeError('NK de 32 bytes requerida');
  return sealToPublicKey(pk, concatBytes(prefix, nk));
}

async function openWithPrefix(keys: BoxKeys, sealed: Uint8Array, prefix: Uint8Array) {
  return checkSealedPayload(await openSealed(keys.publicKey, keys.secretKey, sealed), prefix);
}

/** NK de un nodo compartido, sellada hacia `pk_enc` del destinatario. Va con `signGrant`. */
export function sealNodeKeyForUser(
  recipientEncPk: Uint8Array,
  p: { nodeId: Id; epoch: number; nk: Uint8Array },
) {
  return sealWithPrefix(recipientEncPk, sealPrefix.user(p.nodeId, p.epoch), p.nk);
}

/**
 * @internal Apertura SIN verificar la firma del grant. Usar `openGrant`; no se exporta desde
 * `@fers-drive/crypto`.
 */
export function openSealedNodeKeyForUserUnverified(
  keys: BoxKeys,
  sealed: Uint8Array,
  expected: { nodeId: Id; epoch: number },
): Promise<Bytes> {
  return openWithPrefix(keys, sealed, sealPrefix.user(expected.nodeId, expected.epoch));
}

/**
 * Abre un grant recibido: primero verifica la firma Ed25519 del que comparte (`grantorSignPk`, ya
 * comprobada contra el llavero) sobre todos los campos y el sobre, y después abre la NK
 * comprobando nodeId y epoch. Lanza `invalid_signature` o `context_mismatch`.
 */
export async function openGrant(
  keys: BoxKeys,
  grant: Omit<GrantContext, 'granteePkEnc'>,
  signature: Uint8Array,
  grantorSignPk: Uint8Array,
): Promise<Bytes> {
  // La firma debe cubrir MI pk_enc: un grant sellado para otra clave no se acepta.
  const full: GrantContext = { ...grant, granteePkEnc: keys.publicKey };
  if (!(await verifyGrant(grantorSignPk, full, signature))) {
    throw new CryptoError('invalid_signature', 'firma del grant inválida');
  }
  return openSealedNodeKeyForUserUnverified(keys, grant.sealed, grant);
}

export function sealNodeKeyForRequest(
  pkReq: Uint8Array,
  p: { nodeId: Id; requestId: Id; nk: Uint8Array },
) {
  return sealWithPrefix(pkReq, sealPrefix.req(p.nodeId, p.requestId), p.nk);
}

export function openSealedNodeKeyForRequest(
  keys: BoxKeys,
  sealed: Uint8Array,
  expected: { nodeId: Id; requestId: Id },
): Promise<Bytes> {
  return openWithPrefix(keys, sealed, sealPrefix.req(expected.nodeId, expected.requestId));
}

export function sealNodeKeyForImport(
  adminEncPk: Uint8Array,
  p: { nodeId: Id; importId: Id; nk: Uint8Array },
) {
  return sealWithPrefix(adminEncPk, sealPrefix.import(p.nodeId, p.importId), p.nk);
}

export function openSealedNodeKeyForImport(
  keys: BoxKeys,
  sealed: Uint8Array,
  expected: { nodeId: Id; importId: Id },
): Promise<Bytes> {
  return openWithPrefix(keys, sealed, sealPrefix.import(expected.nodeId, expected.importId));
}

/** @internal Comprueba el prefijo de contexto de una carga sellada y devuelve la clave de 32 bytes. */
export function checkSealedPayload(pt: Bytes, prefix: Uint8Array): Bytes {
  const ok =
    pt.byteLength === prefix.byteLength + 32 &&
    constantTimeEqual(pt.subarray(0, prefix.byteLength), prefix);
  if (!ok) {
    memzero(pt);
    throw new CryptoError(
      'context_mismatch',
      'la clave sellada no corresponde al contexto esperado',
    );
  }
  const nk = pt.slice(prefix.byteLength);
  memzero(pt);
  return nk;
}

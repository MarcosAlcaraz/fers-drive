import { type Bytes, concatBytes, memzero, utf8 } from './bytes.js';
import { contextAad, openSealed, sealToPublicKey } from './envelope.js';
import { type BoxKeyPair, checkSealedPayload } from './identity.js';
import { type Id, idToBytes } from './ids.js';
import { getSodium } from './sodium.js';

/**
 * Entrega única de la MK de la app Android al worker de la web, justo después de un inicio de sesión
 * nativo (docs/criptografia.md §2.2). Carga dentro de una sealed box hacia la clave efímera del worker:
 * `fd/v1/app-handoff ‖ 0 ‖ nonce(32) ‖ pk(32) ‖ BLAKE2b-256(origen) ‖ userId(16) ‖ MK(32)`.
 */
export interface HandoffContext {
  /** Nonce de 32 bytes que elige la app para este inicio de sesión. */
  nonce: Uint8Array;
  /** Origen del servidor (`https://host[:puerto]`). */
  origin: string;
  userId: Id;
}

async function handoffPrefix(ctx: HandoffContext, recipientPk: Uint8Array): Promise<Bytes> {
  if (ctx.nonce.byteLength !== 32) throw new TypeError('nonce de 32 bytes requerido');
  if (recipientPk.byteLength !== 32) throw new TypeError('clave pública de 32 bytes requerida');
  const sodium = await getSodium();
  return contextAad(
    'fd/v1/app-handoff',
    ctx.nonce,
    recipientPk,
    sodium.crypto_generichash(32, utf8(ctx.origin), null),
    idToBytes(ctx.userId),
  );
}

/** Lado de la app (en producción lo hace su versión Kotlin; aquí, para pruebas y vectores). */
export async function sealAppHandoff(
  recipientPk: Uint8Array,
  ctx: HandoffContext,
  mk: Uint8Array,
): Promise<Bytes> {
  if (mk.byteLength !== 32) throw new TypeError('MK de 32 bytes requerida');
  const plain = concatBytes(await handoffPrefix(ctx, recipientPk), mk);
  try {
    return await sealToPublicKey(recipientPk, plain);
  } finally {
    memzero(plain);
  }
}

/** Abre la caja y comprueba todo el contexto. Lanza `decrypt_failed` o `context_mismatch`. */
export async function openAppHandoff(
  keys: BoxKeyPair,
  sealed: Uint8Array,
  ctx: HandoffContext,
): Promise<Bytes> {
  const prefix = await handoffPrefix(ctx, keys.publicKey);
  return checkSealedPayload(await openSealed(keys.publicKey, keys.secretKey, sealed), prefix);
}

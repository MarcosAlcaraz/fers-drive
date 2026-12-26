/**
 * Flujos de cuenta en el hilo principal (docs/criptografia.md §2). Toda la criptografía ocurre en
 * el worker; aquí solo se mueven handles opacos, material envuelto o público y authKey/recAuth
 * (destinados al servidor). La contraseña y la clave de recuperación nunca salen del navegador.
 */
import {
  type KdfWire,
  type KeysResponse,
  type LinkInfo,
  type Me,
  fromBase64Url,
  toBase64Url,
} from '@fers-drive/shared';
import { ApiError, get, post } from '../api';
import type { AccountMaterial, KdfInput, KeyHandle } from '../crypto/protocol';
import { forgetLocalDataIfNotKept, setLocalDataKept } from '../drive/localVault';
import { getCrypto } from '../crypto/instance';
import { CryptoWorkerError } from '../crypto/rpc';

const b = toBase64Url;
export const KEY_VERSION = 1;

function kdfFromWire(kdf: KdfWire): KdfInput {
  return { memKiB: kdf.memKiB, iterations: kdf.iterations, salt: fromBase64Url(kdf.salt) };
}

function kdfToWire(kdf: KdfInput) {
  return {
    alg: 'argon2id13' as const,
    memKiB: kdf.memKiB,
    iterations: kdf.iterations,
    parallelism: 1 as const,
    salt: b(kdf.salt),
  };
}

async function release(handle: KeyHandle | undefined) {
  if (handle)
    await getCrypto()
      .call('releaseKey', { handle })
      .catch(() => undefined);
}

/** Deriva authKey con los parámetros guardados del usuario (reautenticación). La KEK se libera. */
async function authKeyFor(password: string, kdf: KdfWire): Promise<Uint8Array> {
  const { authKey, kek } = await getCrypto().call('derivePasswordKeys', {
    password,
    kdf: kdfFromWire(kdf),
  });
  await release(kek);
  return authKey;
}

/** Carga la identidad tras abrir la MK y guarda la sesión en el dispositivo. */
async function loadAndPersist(keys?: KeysResponse): Promise<void> {
  const crypto = getCrypto();
  const k = keys ?? (await get<KeysResponse>('/api/me/keys'));
  await crypto.call('loadIdentity', identityInput(k));
  await persistDevice();
}

function identityInput(k: KeysResponse) {
  return {
    keyVersion: k.identityKeyVersion,
    wrappedSkEnc: fromBase64Url(k.wrappedSkEnc),
    wrappedSkSign: fromBase64Url(k.wrappedSkSign),
    pkEnc: fromBase64Url(k.pkEnc),
    pkSign: fromBase64Url(k.pkSign),
    pkSig: fromBase64Url(k.pkSig),
  };
}

async function persistDevice(): Promise<void> {
  const { sessionSecret } = await post<{ sessionSecret: string }>('/api/session/unlock');
  await getCrypto().call('persistSession', { sessionSecret: fromBase64Url(sessionSecret) });
}

// --- Login (§2.2) --------------------------------------------------------------------------------

let pendingKek: KeyHandle | undefined;
let pendingRemember = false;

export async function login(input: {
  username: string;
  password: string;
  remember: boolean;
  turnstile?: string;
}): Promise<'full' | 'pending_totp'> {
  await release(pendingKek);
  pendingKek = undefined;
  const crypto = getCrypto();
  const { kdf } = await post<{ kdf: KdfWire }>(
    '/api/auth/prelogin',
    { username: input.username },
    { anonymous: true },
  );
  // El worker aplica el suelo de Argon2id: rechaza parámetros rebajados por el servidor.
  const { authKey, kek } = await crypto.call('derivePasswordKeys', {
    password: input.password,
    kdf: kdfFromWire(kdf),
  });
  try {
    const { stage } = await post<{ stage: 'full' | 'pending_totp' }>(
      '/api/auth/login',
      {
        username: input.username,
        authKey: b(authKey),
        remember: input.remember,
        turnstile: input.turnstile,
      },
      { anonymous: true },
    );
    if (stage === 'pending_totp') {
      pendingKek = kek;
      pendingRemember = input.remember;
      return stage;
    }
    await finishLogin(kek, input.remember);
    return 'full';
  } catch (error) {
    await release(kek);
    throw error;
  }
}

export async function submitTotp(code: string): Promise<void> {
  if (!pendingKek) throw new Error('no pending login');
  await post('/api/auth/totp', { code }, { anonymous: true });
  const kek = pendingKek;
  pendingKek = undefined;
  await finishLogin(kek, pendingRemember);
}

async function finishLogin(kek: KeyHandle, remember: boolean): Promise<void> {
  const keys = await get<KeysResponse>('/api/me/keys');
  // Datos locales cifrados (índice de búsqueda, Recientes): solo si se recuerda el dispositivo.
  setLocalDataKept(keys.userId, remember);
  await getCrypto().call('openAccount', {
    kek,
    kind: 'pw',
    userId: keys.userId,
    wrappedMk: fromBase64Url(keys.wrappedMkPw),
  });
  await loadAndPersist(keys);
}

/**
 * Tras un inicio de sesión en la app Android: la cookie ya está puesta y la app entrega la MK una
 * sola vez, sellada para el worker (`claim` pasa la clave pública y devuelve la caja). Si algo falla
 * no queda media sesión: se cierra en el servidor y se borra lo local.
 */
export async function acceptNativeLogin(input: {
  nonce: string;
  remember: boolean;
  claim: (pk: string) => Promise<string>;
  /** La app da la entrega por terminada; falla si ya la había anulado (tarde o cancelada). */
  confirm: () => Promise<void>;
  /** Último paso (cargar la cuenta en la interfaz); si falla, también se deshace todo. */
  done: () => Promise<void>;
}): Promise<void> {
  const crypto = getCrypto();
  try {
    // Antes de pedir las claves: si el servidor falla, no llegan a salir de la app.
    const keys = await get<KeysResponse>('/api/me/keys', { anonymous: true });
    const { pk } = await crypto.call('beginHandoff', {});
    const sealed = await input.claim(b(pk));
    await crypto.call('acceptHandoff', {
      sealed: fromBase64Url(sealed),
      nonce: fromBase64Url(input.nonce),
      userId: keys.userId,
      identity: identityInput(keys),
    });
    setLocalDataKept(keys.userId, input.remember);
    await persistDevice();
    // Sin esta confirmación la app cierra la sesión: aquí tampoco puede quedar abierta.
    await input.confirm();
    await input.done();
  } catch (error) {
    await logout().catch(() => undefined);
    throw error;
  }
}

/** Recarga: sesión viva (cookie) + registro del dispositivo → claves sin pedir la contraseña. */
export async function restore(): Promise<Me | null> {
  let me: Me;
  try {
    me = await get<Me>('/api/me', { anonymous: true });
  } catch (error) {
    // 401: sesión caducada o revocada → se borra el registro del dispositivo (§2.3).
    if (error instanceof ApiError && error.status === 401) await forgetLocal();
    else throw error;
    return null;
  }
  try {
    const { sessionSecret, userId } = await post<{ sessionSecret: string; userId: string }>(
      '/api/session/unlock',
    );
    await getCrypto().call('restoreSession', {
      sessionSecret: fromBase64Url(sessionSecret),
      userId,
    });
    return me;
  } catch (error) {
    // 401: la sesión ya no vale. Sin registro en este dispositivo, o ilegible: hay que volver a
    // entrar con la contraseña. Cualquier otro fallo (red, 5xx) no borra nada: se reintenta.
    if (error instanceof ApiError && error.status === 401) {
      await forgetLocal();
      return null;
    }
    if (error instanceof CryptoWorkerError && DEVICE_SESSION_ERRORS.has(error.code)) {
      await post('/api/auth/logout', {}, { anonymous: true }).catch(() => undefined);
      await forgetLocal();
      return null;
    }
    throw error;
  }
}

/** Errores del worker que indican que el registro del dispositivo no sirve para esta sesión. */
const DEVICE_SESSION_ERRORS = new Set([
  'no_device_session',
  'invalid_device_session',
  'decrypt_failed',
]);

export async function forgetLocal(): Promise<void> {
  const crypto = getCrypto();
  // Equipo compartido (sin «Recordar este dispositivo»): fuera también los datos locales cifrados.
  await forgetLocalDataIfNotKept();
  await release(pendingKek);
  pendingKek = undefined;
  await crypto.call('wipe', {}).catch(() => undefined);
  await crypto.call('forgetDevice', {}).catch(() => undefined);
}

export async function logout(all = false): Promise<void> {
  try {
    await post(all ? '/api/auth/logout-all' : '/api/auth/logout', {}, { anonymous: true });
  } finally {
    await forgetLocal();
  }
}

// --- Registro y configuración (§2.1) ------------------------------------------------------------

export interface PreparedAccount {
  authKey: Uint8Array;
  kekPw: KeyHandle;
  kdf: KdfInput;
  rk: KeyHandle;
  /** Clave de recuperación formateada para mostrarla (y descargarla) una sola vez. */
  recoveryKey: string;
}

/** Paso 3 (parte): Argon2id con salt nuevo y RK. Nada se envía todavía. */
export async function prepareAccount(password: string): Promise<PreparedAccount> {
  const crypto = getCrypto();
  const { authKey, kek, kdf } = await crypto.call('newPasswordKeys', { password });
  const { rk, display } = await crypto.call('newRecoveryKey', {});
  return { authKey, kekPw: kek, kdf, rk, recoveryKey: display };
}

export async function discardPrepared(prepared: PreparedAccount | null): Promise<void> {
  if (!prepared) return;
  await release(prepared.kekPw);
  await release(prepared.rk);
}

async function buildMaterial(
  prepared: PreparedAccount,
  userId: string,
  rootName: string,
  noticeVersion: number,
) {
  const crypto = getCrypto();
  const { recAuth, kek: kekRec } = await crypto.call('recoveryKeysFromHandle', { rk: prepared.rk });
  const rootNodeId = globalThis.crypto.randomUUID();
  const m: AccountMaterial = await crypto.call('createAccount', {
    kekPw: prepared.kekPw,
    kekRec,
    userId,
    keyVersion: KEY_VERSION,
    rootNodeId,
    rootName,
  });
  return {
    kdf: kdfToWire(prepared.kdf),
    authKey: b(prepared.authKey),
    recAuth: b(recAuth),
    wrappedMkPw: b(m.wrappedMkPw),
    wrappedMkRec: b(m.wrappedMkRec),
    pkEnc: b(m.pkEnc),
    pkSign: b(m.pkSign),
    pkSig: b(m.pkSig),
    wrappedSkEnc: b(m.wrappedSkEnc),
    wrappedSkSign: b(m.wrappedSkSign),
    root: { id: rootNodeId, encMeta: b(m.rootEncMeta), wrappedKey: b(m.rootWrappedKey) },
    noticeVersion,
  };
}

export type AccountPayload = Awaited<ReturnType<typeof buildMaterial>>;

/**
 * Genera la cuenta en el worker (MK, identidad, raíz) a partir de lo preparado. Consume las KEK y
 * la RK del worker; el resultado se puede reenviar si el envío falla (p. ej. código TOTP erróneo).
 */
export async function buildAccount(input: {
  link: LinkInfo;
  prepared: PreparedAccount;
  rootName: string;
}): Promise<{ userId: string; material: AccountPayload }> {
  const userId = input.link.kind === 'setup' ? input.link.userId! : globalThis.crypto.randomUUID();
  const material = await buildMaterial(
    input.prepared,
    userId,
    input.rootName,
    input.link.notice.version,
  );
  return { userId, material };
}

/** Paso 5: envía todo en una petición (registro por invitación o configuración). */
export async function submitAccount(input: {
  token: string;
  link: LinkInfo;
  username: string;
  userId: string;
  material: AccountPayload;
  totpCode?: string;
  turnstile?: string;
}): Promise<void> {
  if (input.link.kind === 'setup') {
    await post(
      '/api/auth/setup',
      {
        ...input.material,
        token: input.token,
        totpCode: input.totpCode,
        turnstile: input.turnstile,
      },
      { anonymous: true },
    );
  } else {
    await post(
      '/api/auth/register',
      {
        ...input.material,
        token: input.token,
        userId: input.userId,
        username: input.username,
        turnstile: input.turnstile,
      },
      { anonymous: true },
    );
  }
  await persistDevice();
}

// --- Recuperación (§2.5) ------------------------------------------------------------------------

export interface RecoveryStart {
  token: string;
  userId: string;
}

export async function startRecovery(input: {
  username: string;
  recoveryKey: string;
  totpCode?: string;
  turnstile?: string;
}): Promise<RecoveryStart> {
  const crypto = getCrypto();
  // Normaliza y comprueba el checksum antes de contactar con el servidor.
  const { recAuth, kek } = await crypto.call('deriveRecoveryKeys', {
    recoveryKey: input.recoveryKey,
  });
  try {
    const res = await post<{ token: string; userId: string; wrappedMkRec: string }>(
      '/api/auth/recover/start',
      {
        username: input.username,
        recAuth: b(recAuth),
        totpCode: input.totpCode,
        turnstile: input.turnstile,
      },
      { anonymous: true },
    );
    await crypto.call('openAccount', {
      kek,
      kind: 'rec',
      userId: res.userId,
      wrappedMk: fromBase64Url(res.wrappedMkRec),
    });
    return { token: res.token, userId: res.userId };
  } catch (error) {
    await release(kek);
    throw error;
  }
}

/** Contraseña nueva + RK nueva, ambas sobre la MK ya abierta con la clave de recuperación. */
export async function finishRecovery(input: {
  start: RecoveryStart;
  password: string;
  newRk: KeyHandle;
}): Promise<void> {
  const crypto = getCrypto();
  const pw = await crypto.call('newPasswordKeys', { password: input.password });
  const { wrappedMk: wrappedMkPw } = await crypto.call('rewrapMasterKey', {
    kek: pw.kek,
    kind: 'pw',
  });
  const rec = await crypto.call('recoveryKeysFromHandle', { rk: input.newRk });
  const { wrappedMk: wrappedMkRec } = await crypto.call('rewrapMasterKey', {
    kek: rec.kek,
    kind: 'rec',
  });
  await post(
    '/api/auth/recover/finish',
    {
      token: input.start.token,
      newAuthKey: b(pw.authKey),
      kdf: kdfToWire(pw.kdf),
      wrappedMkPw: b(wrappedMkPw),
      newRecovery: { recAuth: b(rec.recAuth), wrappedMkRec: b(wrappedMkRec) },
    },
    { anonymous: true },
  );
  await loadAndPersist();
}

export async function newRecoveryKey(): Promise<{ rk: KeyHandle; recoveryKey: string }> {
  const { rk, display } = await getCrypto().call('newRecoveryKey', {});
  return { rk, recoveryKey: display };
}

export { release as releaseKey };

// --- Ajustes (§2.4) -----------------------------------------------------------------------------

export async function changePassword(current: string, next: string): Promise<void> {
  const crypto = getCrypto();
  const keys = await get<KeysResponse>('/api/me/keys');
  const oldAuthKey = await authKeyFor(current, keys.kdf);
  const pw = await crypto.call('newPasswordKeys', { password: next });
  const { wrappedMk } = await crypto.call('rewrapMasterKey', { kek: pw.kek, kind: 'pw' });
  await post('/api/auth/password', {
    oldAuthKey: b(oldAuthKey),
    newAuthKey: b(pw.authKey),
    kdf: kdfToWire(pw.kdf),
    wrappedMkPw: b(wrappedMk),
  });
}

/** authKey de la contraseña actual, para operaciones que piden reautenticación. */
export async function reauthKey(password: string): Promise<string> {
  const keys = await get<KeysResponse>('/api/me/keys');
  return b(await authKeyFor(password, keys.kdf));
}

export async function rotateRecoveryKey(password: string, rk: KeyHandle): Promise<void> {
  const crypto = getCrypto();
  const authKey = await reauthKey(password);
  const rec = await crypto.call('recoveryKeysFromHandle', { rk });
  const { wrappedMk } = await crypto.call('rewrapMasterKey', { kek: rec.kek, kind: 'rec' });
  await post('/api/me/recovery-key', {
    authKey,
    recAuth: b(rec.recAuth),
    wrappedMkRec: b(wrappedMk),
  });
}

export async function rootName(): Promise<string | null> {
  const keys = await get<KeysResponse>('/api/me/keys');
  if (!keys.root) return null;
  const { name } = await getCrypto().call('openRoot', {
    nodeId: keys.root.id,
    wrappedKey: fromBase64Url(keys.root.wrappedKey),
    encMeta: fromBase64Url(keys.root.encMeta),
  });
  return name;
}

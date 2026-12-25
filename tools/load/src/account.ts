/**
 * Cuentas con el protocolo real del navegador (docs/criptografia.md §2): alta del admin con TOTP,
 * invitaciones, registro, login (prelogin → Argon2id en el cliente → authKey) y apertura de la MK,
 * de la raíz y de la identidad. La contraseña nunca sale de aquí.
 *
 * Argon2id (64 MiB) es síncrono en libsodium y bloquearía el bucle de eventos del generador de
 * carga mientras otros usuarios simulados miden latencias: cada proceso deriva una sola vez por
 * cuenta y reutiliza authKey y KEK en los siguientes logins. Para el servidor el coste es el mismo
 * (su propio Argon2 sobre authKey en cada login).
 */
import { randomUUID } from 'node:crypto';
import {
  derivePasswordKeys,
  deriveRecoveryKeys,
  encryptNodeMeta,
  generateIdentity,
  generateKey,
  generateRecoveryKey,
  newKdfParams,
  signEncryptionKey,
  unwrapMasterKey,
  unwrapRootNodeKey,
  unwrapSecretKey,
  wrapMasterKey,
  wrapRootNodeKey,
  wrapSecretKey,
} from '@fers-drive/crypto';
import { fromBase64Url, toBase64Url } from '@fers-drive/shared';
import { Secret, TOTP } from 'otpauth';
import { type Client, runCommand, sleep } from './http.js';
import { HttpFailure } from './stats.js';

const b = toBase64Url;

export interface UserCreds {
  username: string;
  password: string;
  id?: string;
  /** Solo el admin: secreto TOTP (base32). */
  totpSecret?: string;
}

export interface Session {
  creds: UserCreds;
  userId: string;
  mk: Uint8Array;
  rootId: string;
  rootNk: Uint8Array;
  encPk: Uint8Array;
  encSk: Uint8Array;
  signSeed: Uint8Array;
}

interface KdfWire {
  alg: 'argon2id13';
  memKiB: number;
  iterations: number;
  parallelism: 1;
  salt: string;
}

const derived = new Map<string, Promise<{ authKey: Uint8Array; kekPw: Uint8Array }>>();

function deriveOnce(creds: UserCreds, kdf: KdfWire) {
  const key = `${creds.username}\n${kdf.salt}`;
  let p = derived.get(key);
  if (!p) {
    p = derivePasswordKeys(creds.password, {
      alg: 'argon2id13',
      memKiB: kdf.memKiB,
      iterations: kdf.iterations,
      parallelism: 1,
      salt: fromBase64Url(kdf.salt),
    });
    derived.set(key, p);
  }
  return p;
}

/** TOTP de un paso no usado aún (el servidor rechaza repetir paso). */
const lastStep = new Map<string, number>();
export async function freshTotp(secret: string): Promise<string> {
  for (;;) {
    const step = Math.floor(Date.now() / 30_000);
    if (lastStep.get(secret) !== step) {
      lastStep.set(secret, step);
      return TOTP.generate({ secret: Secret.fromBase32(secret), timestamp: Date.now() });
    }
    await sleep(500);
  }
}

/** Material de cuenta como el del navegador (§2.1 paso 3). */
async function accountMaterial(userId: string, password: string, noticeVersion: number) {
  const kdf = newKdfParams();
  const { authKey, kekPw } = await derivePasswordKeys(password, kdf);
  const rk = generateRecoveryKey();
  const { recAuth, kekRec } = await deriveRecoveryKeys(rk);
  const mk = generateKey();
  const id = await generateIdentity();
  const rootId = randomUUID();
  const rootNk = generateKey();
  return {
    kdf: {
      alg: kdf.alg,
      memKiB: kdf.memKiB,
      iterations: kdf.iterations,
      parallelism: 1,
      salt: b(kdf.salt),
    },
    authKey: b(authKey),
    recAuth: b(recAuth),
    wrappedMkPw: b(await wrapMasterKey(kekPw, mk, { userId, kind: 'pw' })),
    wrappedMkRec: b(await wrapMasterKey(kekRec, mk, { userId, kind: 'rec' })),
    pkEnc: b(id.encPublicKey),
    pkSign: b(id.signPublicKey),
    pkSig: b(await signEncryptionKey(id.signSeed, userId, id.encPublicKey)),
    wrappedSkEnc: b(
      await wrapSecretKey(mk, id.encSecretKey, { userId, keyVersion: 1, type: 'enc' }),
    ),
    wrappedSkSign: b(await wrapSecretKey(mk, id.signSeed, { userId, keyVersion: 1, type: 'sign' })),
    root: {
      id: rootId,
      encMeta: b(await encryptNodeMeta(rootNk, rootId, { name: 'Mi unidad' })),
      wrappedKey: b(await wrapRootNodeKey(mk, rootNk, { userId, nodeId: rootId })),
    },
    noticeVersion,
  };
}

interface LinkInfo {
  kind: 'invite' | 'setup';
  userId?: string;
  notice: { version: number };
}

/**
 * Admin inicial: la CLI (`create-admin`) imprime el enlace de configuración; aquí se completa como
 * en el navegador, con el TOTP obligatorio. Devuelve las credenciales con el secreto TOTP.
 */
export async function bootstrapAdmin(
  client: Client,
  adminCli: string,
  username: string,
  password: string,
): Promise<UserCreds> {
  const out = runCommand(adminCli, ['create-admin', username]);
  const url = /https?:\/\/\S+\/setup#(\S+)/.exec(out);
  if (!url) throw new Error(`create-admin no imprimió un enlace: ${out.slice(0, 200)}`);
  const token = url[1]!;
  const info = (await client.post('/api/auth/link', { token })).json as unknown as LinkInfo;
  const { secret } = (await client.post('/api/auth/setup/totp', { token })).json as {
    secret: string;
  };
  const material = await accountMaterial(info.userId!, password, info.notice.version);
  await client.post('/api/auth/setup', {
    ...material,
    token,
    totpCode: await freshTotp(secret),
  });
  await client.post('/api/session/unlock');
  return { username, password, id: info.userId, totpSecret: secret };
}

/** Invitación creada por el admin (sesión completa con TOTP). Devuelve el token del `#`. */
export async function invite(admin: Client, quotaBytes?: number): Promise<string> {
  const res = await admin.post('/api/admin/invitations', {
    note: 'prueba de carga',
    ...(quotaBytes ? { quotaBytes } : {}),
  });
  return String(res.json!.url).split('#')[1]!;
}

export async function register(
  client: Client,
  token: string,
  username: string,
  password: string,
): Promise<UserCreds> {
  const info = (await client.post('/api/auth/link', { token })).json as unknown as LinkInfo;
  const userId = randomUUID();
  const material = await accountMaterial(userId, password, info.notice.version);
  await client.post('/api/auth/register', { ...material, token, userId, username });
  await client.post('/api/session/unlock');
  return { username, password, id: userId };
}

/** Login completo (§2.2) y apertura de la MK, la raíz y la identidad. */
export async function login(client: Client, creds: UserCreds, remember = true): Promise<Session> {
  client.clearSession();
  const pre = await client.post('/api/auth/prelogin', { username: creds.username });
  const kdf = pre.json!.kdf as KdfWire;
  const { authKey, kekPw } = await deriveOnce(creds, kdf);
  const res = await client.post('/api/auth/login', {
    username: creds.username,
    authKey: b(authKey),
    remember,
  });
  if (res.json!.stage === 'pending_totp') {
    if (!creds.totpSecret) throw new HttpFailure('login', 401, 'totp_required');
    await client.post('/api/auth/totp', { code: await freshTotp(creds.totpSecret) });
  }
  return openKeys(client, creds, kekPw);
}

async function openKeys(client: Client, creds: UserCreds, kekPw: Uint8Array): Promise<Session> {
  const keys = (await client.get('/api/me/keys')).json as {
    userId: string;
    wrappedMkPw: string;
    wrappedSkEnc: string;
    wrappedSkSign: string;
    pkEnc: string;
    identityKeyVersion: number;
    root: { id: string; wrappedKey: string };
  };
  const userId = keys.userId;
  const mk = await unwrapMasterKey(kekPw, fromBase64Url(keys.wrappedMkPw), { userId, kind: 'pw' });
  const rootNk = await unwrapRootNodeKey(mk, fromBase64Url(keys.root.wrappedKey), {
    userId,
    nodeId: keys.root.id,
  });
  const kv = keys.identityKeyVersion;
  const encSk = await unwrapSecretKey(mk, fromBase64Url(keys.wrappedSkEnc), {
    userId,
    keyVersion: kv,
    type: 'enc',
  });
  const signSeed = await unwrapSecretKey(mk, fromBase64Url(keys.wrappedSkSign), {
    userId,
    keyVersion: kv,
    type: 'sign',
  });
  await client.post('/api/session/unlock');
  creds.id = userId;
  return {
    creds,
    userId,
    mk,
    rootId: keys.root.id,
    rootNk,
    encPk: fromBase64Url(keys.pkEnc),
    encSk,
    signSeed,
  };
}

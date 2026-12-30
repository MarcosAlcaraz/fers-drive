import {
  KDF_LIMIT,
  decodeFragment,
  decodeRequestFragment,
  decryptRequestTitle,
  deriveLinkKeys,
  encodeFragment,
  encodeRequestFragment,
  encryptRequestTitle,
  generateRequestKeyPair,
  openSealedNodeKeyForRequest,
  rekeySealedFile,
  rekeySealedImport,
  openImportNodeKey,
  openImportReport,
  requestAuth,
  requestFragmentSecret,
  sealNodeKeyForRequest,
  unwrapLinkNodeKey,
  unwrapLinkOwnerCopy,
  unwrapRequestOwnerKey,
  wrapLinkNodeKey,
  wrapLinkOwnerCopy,
  wrapRequestOwnerKey,
  CryptoError,
  decryptPrefs,
  encryptLocal,
  encryptPrefs,
  openGrant,
  rotateSubtree,
  sealNodeKeyForUser,
  signGrant,
  verifyGrant,
  type BoxKeyPair,
  boxPublicKeyFromSecret,
  generateBoxKeyPair,
  openAppHandoff,
  concatBytes,
  constantTimeEqual,
  contextAad,
  decryptLocal,
  decryptNodeMeta,
  deriveRecoveryKeys,
  encryptNodeMeta,
  formatRecoveryKey,
  generateIdentity,
  generateRecoveryKey,
  idToBytes,
  identityFingerprint,
  newKdfParams,
  openEnvelope,
  parseRecoveryKey,
  sealEnvelope,
  signEncryptionKey,
  signPublicKeyFromSeed,
  unwrapSecretKey,
  verifyEncryptionKey,
  wrapNodeKey,
  wrapRootNodeKey,
  wrapSecretKey,
  createDecryptStream,
  createEncryptStream,
  deriveContentKeys,
  derivePasswordKeys,
  generateKey,
  initCrypto,
  memzero,
  randomBytes,
  toHex,
  unwrapContentKey,
  unwrapMasterKey,
  unwrapNodeKey,
  unwrapRootNodeKey,
  wrapContentKey,
  wrapMasterKey,
  type ContentKeys,
  type VerifiedHeader,
  HEADER_BYTES,
  chunkCount,
  chunkSize,
  createHeader,
  decryptRange,
  decryptVersionMeta,
  encryptChunk,
  encryptVersionMeta,
  planRange,
  plainSizeFromCipherSize,
  verifyHeader,
  decryptDerivative,
  derivativeMaxCipher,
  encryptDerivative,
} from '@fers-drive/crypto';
import { type DeviceStore, memoryDeviceStore } from './device-store';
import type {
  BlobSource,
  CryptoOps,
  KeyHandle,
  NkOrigin,
  LinkCredentials,
  OpName,
  VersionInfo,
} from './protocol';

/** Cuerpo de una respuesta de como mucho `max` bytes (si no, cancela y falla). */
async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const out = new Uint8Array(max);
  let got = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (got + value.byteLength > max) {
        throw new WorkerOpError('too_large', 'derivado demasiado grande');
      }
      out.set(value, got);
      got += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  return out.slice(0, got);
}

/** Trozos que se cifran a la vez al preparar una petición de subida. */
const ENCRYPT_PARALLELISM = 4;
/** Vida de la clave efímera de la entrega de la app. */
const HANDOFF_TTL_MS = 60_000;
/** Descargas abiertas a la vez por pestaña (cada una guarda claves derivadas). */
const MAX_DOWNLOADS = 64;

export interface CryptoServiceOptions {
  /** `fetch` para descargas (en pruebas, uno falso); por defecto el global (cookies same-origin). */
  fetch?: typeof fetch;
  /** Origen propio al que debe ir sellada la entrega de la app (por defecto, el del worker). */
  origin?: string;
  now?: () => number;
}

interface DownloadState {
  source?: BlobSource;
  versionId: string;
  keys: ContentKeys;
  header: VerifiedHeader;
  plainSize: number;
  realSize: number;
}

function cleanVersionInfo(meta: Record<string, unknown>): VersionInfo {
  const out: VersionInfo = { size: meta.size as number };
  if (Number.isSafeInteger(meta.mtime)) out.mtime = meta.mtime as number;
  if (typeof meta.mime === 'string' && meta.mime.length <= 255) out.mime = meta.mime;
  if (typeof meta.srcName === 'string' && meta.srcName.length <= 1024) out.srcName = meta.srcName;
  return out;
}

async function sha256Hex(data: Uint8Array<ArrayBuffer>): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
}

type KeyKind = 'kek' | 'mk' | 'nk' | 'cvk' | 'rk' | 'klink' | 'req';

/** Título de una solicitud (lo que cabe en `enc_title`). */
const REQUEST_TITLE_LIMIT = 200;

/** Cuenta desbloqueada: MK e identidad, solo en la memoria del worker. */
interface Account {
  userId: string;
  mk: Uint8Array;
  identity: { keyVersion: number; skEnc: Uint8Array; signSeed: Uint8Array } | null;
}

const DEVICE_LABEL = 'fd/v1/device';
const ACCOUNT_BYTES = 96;

/** Error con código estable que viaja al hilo principal. */
/** Reintentos de una lectura por `429` con `Retry-After` (≈ 1–5 min con esperas de 2–5 s). */
const MAX_LIMIT_RETRIES = 60;

export class WorkerOpError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'WorkerOpError';
  }
}

async function collectToBlob(
  stream: ReadableStream<Uint8Array>,
): Promise<{ blob: Blob; size: number }> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value as Uint8Array<ArrayBuffer>);
    size += value.byteLength;
  }
  return { blob: new Blob(parts, { type: 'application/octet-stream' }), size };
}

/**
 * Lógica del worker de cripto: guarda las claves en su memoria y opera por identificador.
 * Independiente del transporte (se prueba en Node y se sirve en el Web Worker).
 */
export class CryptoService {
  private readonly keys = new Map<
    string,
    { kind: KeyKind; bytes: Uint8Array; origin?: NkOrigin }
  >();
  private account: Account | null = null;
  private readonly contentKeys = new Map<string, Promise<ContentKeys>>();
  private readonly downloads = new Map<string, DownloadState>();
  private readonly fetchImpl: typeof fetch;
  private readonly origin: string;
  private readonly now: () => number;
  /** Par efímero para la entrega de la app: un solo uso. */
  private handoff: (BoxKeyPair & { expires: number }) | null = null;

  constructor(
    private readonly device: DeviceStore = memoryDeviceStore(),
    options: CryptoServiceOptions = {},
  ) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.origin = options.origin ?? (globalThis.location as Location | undefined)?.origin ?? '';
    this.now = options.now ?? (() => performance.now());
  }

  /** K_content/K_commit de una CVK del worker para un blob (en caché mientras viva la CVK). */
  private keysFor(cvk: KeyHandle, blobId: string): Promise<ContentKeys> {
    const cacheKey = `${cvk}:${blobId}`;
    let pending = this.contentKeys.get(cacheKey);
    if (!pending) {
      pending = deriveContentKeys(this.get(cvk, 'cvk'), blobId);
      pending.catch(() => this.contentKeys.delete(cacheKey));
      this.contentKeys.set(cacheKey, pending);
    }
    return pending;
  }

  private forgetDerived(handle: string): void {
    for (const key of this.contentKeys.keys()) {
      if (key.startsWith(`${handle}:`)) this.contentKeys.delete(key);
    }
  }

  private async fetchRange(
    versionId: string,
    start: number,
    end: number,
    source?: BlobSource,
  ): Promise<Uint8Array> {
    const headers: Record<string, string> = { range: `bytes=${start}-${end}` };
    let url = `/api/blobs/${encodeURIComponent(versionId)}`;
    if (source) {
      // Enlace público (change 11): sin cookies, con el token corto del visitante.
      url = `/api/public/links/${encodeURIComponent(source.linkId)}/blobs/${encodeURIComponent(versionId)}`;
      headers['x-fd-link-token'] = source.token;
    }
    const res = await this.fetchLimited(url, {
      headers,
      credentials: source ? 'omit' : 'same-origin',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
    if (res.status !== 206 && res.status !== 200) {
      throw new WorkerOpError(`http_${res.status}`, 'no se pudo leer el blob');
    }
    let data = new Uint8Array(await res.arrayBuffer());
    // Un 200 (servidor sin Range) trae el blob entero: se recorta.
    if (res.status === 200) data = data.slice(start, end + 1);
    if (data.byteLength !== end - start + 1) {
      throw new WorkerOpError('truncated', 'respuesta incompleta');
    }
    return data;
  }

  /**
   * GET que respeta los límites del servidor (change 14): un `429` con `Retry-After` (demasiadas
   * transferencias a la vez, servidor ocupado) se reintenta tras la espera indicada, hasta
   * `MAX_LIMIT_RETRIES` veces; el resto de respuestas se devuelven tal cual.
   */
  private async fetchLimited(url: string, init: RequestInit): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchImpl(url, init);
      const header = res.headers.get('retry-after');
      const wait = header === null ? Number.NaN : Number(header);
      if (res.status !== 429 || !Number.isFinite(wait) || attempt >= MAX_LIMIT_RETRIES) return res;
      await res.body?.cancel().catch(() => undefined);
      await new Promise((r) => setTimeout(r, Math.min(Math.max(wait, 1), 60) * 1000));
    }
  }

  /** Saca el par efímero de la entrega (o null); quien lo toma lo borra. */
  private takeHandoff() {
    const pair = this.handoff;
    this.handoff = null;
    return pair;
  }

  private clearAccount(): void {
    if (!this.account) return;
    memzero(this.account.mk, this.account.identity?.skEnc, this.account.identity?.signSeed);
    this.account = null;
  }

  private requireIdentity(): NonNullable<Account['identity']> {
    const identity = this.requireAccount().identity;
    if (!identity) throw new WorkerOpError('locked', 'identidad no cargada');
    return identity;
  }

  private requireAccount(): Account {
    if (!this.account) throw new WorkerOpError('locked', 'no hay una cuenta desbloqueada');
    return this.account;
  }

  /** Toma la clave de un handle y lo olvida (sin poner a cero: la usa quien la toma). */
  private take(handle: KeyHandle, kind: KeyKind): Uint8Array {
    const bytes = this.get(handle, kind);
    this.keys.delete(handle);
    return bytes;
  }

  private put(kind: KeyKind, bytes: Uint8Array, origin?: NkOrigin): KeyHandle {
    const handle = `${kind}_${toHex(randomBytes(12))}` as KeyHandle;
    this.keys.set(handle, origin ? { kind, bytes, origin } : { kind, bytes });
    return handle;
  }

  /** NK nueva en el worker con su origen (D-032). */
  private putNk(bytes: Uint8Array, origin: NkOrigin): KeyHandle {
    return this.put('nk', bytes, origin);
  }

  /** Origen de un handle de NK (`own` si no consta: claves generadas aquí). */
  private originOf(handle: KeyHandle): NkOrigin {
    this.get(handle, 'nk');
    return this.keys.get(handle)!.origin ?? 'own';
  }

  /** CVK con el origen de la NK de la que sale (D-032). */
  private putCvk(bytes: Uint8Array, nk: KeyHandle): KeyHandle {
    return this.put('cvk', bytes, this.originOf(nk));
  }

  /**
   * CVK para cifrar algo nuevo con ella (trozos de una subida) o re-envolverla bajo otra NK: nunca
   * una abierta con una NK sellada o de enlace (la eligió otro, quizá el servidor).
   */
  private cvkForWrite(handle: KeyHandle): Uint8Array {
    const bytes = this.get(handle, 'cvk');
    const origin = this.keys.get(handle)!.origin;
    if (origin === 'sealed' || origin === 'link') {
      throw new WorkerOpError('key_origin', 'esta clave de contenido no se usa para cifrar');
    }
    return bytes;
  }

  /**
   * NK para un uso (D-032): `write` (cifrar algo nuevo con ella) rechaza las selladas y las de
   * enlaces; `owner` (compartir, enlazar, rotar, aceptar) exige una propia. Con `scope`, el origen
   * debe ser exactamente ese: el hilo principal dice de qué árbol cree que es el nodo, y una NK de
   * otro árbol (p. ej. por una caché engañada por el servidor) no sirve.
   */
  private nkFor(handle: KeyHandle, use: 'write' | 'owner', scope?: NkOrigin): Uint8Array {
    const bytes = this.get(handle, 'nk');
    const origin = this.originOf(handle);
    if (origin === 'sealed' || origin === 'link') {
      throw new WorkerOpError('key_origin', 'esta clave no se usa para cifrar nada nuevo');
    }
    if (use === 'owner' && origin !== 'own') {
      throw new WorkerOpError('key_origin', 'solo con una clave propia');
    }
    if (scope !== undefined && origin !== scope) {
      throw new WorkerOpError('key_origin', 'la clave no es del árbol esperado');
    }
    return bytes;
  }

  /** Pone a cero y olvida una clave. */
  private drop(handle: KeyHandle): boolean {
    const entry = this.keys.get(handle);
    if (entry) memzero(entry.bytes);
    return this.keys.delete(handle);
  }

  private get(handle: KeyHandle, kind: KeyKind): Uint8Array {
    const entry = this.keys.get(handle);
    if (!entry || entry.kind !== kind)
      throw new WorkerOpError('unknown_key', `clave ${kind} desconocida`);
    return entry.bytes;
  }

  readonly ops: { [K in OpName]: (args: CryptoOps[K]['args']) => Promise<CryptoOps[K]['result']> } =
    {
      init: async () => {
        await initCrypto();
        return { ready: true };
      },
      derivePasswordKeys: async ({ password, kdf }) => {
        const params = {
          alg: 'argon2id13',
          parallelism: 1,
          memKiB: kdf.memKiB,
          iterations: kdf.iterations,
          salt: kdf.salt,
        } as const;
        const { authKey, kekPw } = await derivePasswordKeys(password, params);
        return { authKey, kek: this.put('kek', kekPw) };
      },
      createMasterKey: async ({ kek, userId }) => {
        try {
          const mk = generateKey();
          const wrappedMk = await wrapMasterKey(this.get(kek, 'kek'), mk, { userId, kind: 'pw' });
          return { mk: this.put('mk', mk), wrappedMk };
        } finally {
          this.drop(kek);
        }
      },
      unwrapMasterKey: async ({ kek, userId, wrappedMk }) => {
        try {
          const mk = await unwrapMasterKey(this.get(kek, 'kek'), wrappedMk, { userId, kind: 'pw' });
          return { mk: this.put('mk', mk) };
        } finally {
          this.drop(kek);
        }
      },
      unwrapRootNodeKey: async ({ mk, userId, nodeId, wrapped }) => {
        const nk = await unwrapRootNodeKey(this.get(mk, 'mk'), wrapped, { userId, nodeId });
        return { nk: this.putNk(nk, 'own') };
      },
      unwrapNodeKey: async ({ parent, childId, parentId, epoch, wrapped }) => {
        const nk = await unwrapNodeKey(this.get(parent, 'nk'), wrapped, {
          childId,
          parentId,
          epoch,
        });
        // El hijo hereda el origen del padre: lo que cuelga de una NK sellada o ajena también lo es.
        return { nk: this.putNk(nk, this.originOf(parent)) };
      },
      unwrapContentKey: async ({ nk, versionId, nodeId, epoch, wrapped }) => {
        const cvk = await unwrapContentKey(this.get(nk, 'nk'), wrapped, {
          versionId,
          nodeId,
          epoch,
        });
        return { cvk: this.putCvk(cvk, nk) };
      },
      createContentKey: async ({ nk, versionId, nodeId, epoch, scope }) => {
        const cvk = generateKey();
        const wrappedCvk = await wrapContentKey(this.nkFor(nk, 'write', scope), cvk, {
          versionId,
          nodeId,
          epoch,
        });
        return { cvk: this.putCvk(cvk, nk), wrappedCvk };
      },
      createNodeKey: async () => ({ nk: this.putNk(generateKey(), 'own') }),
      encryptBlob: async ({ cvk, blobId, blob, chunkLog2 }) => {
        const keys = await deriveContentKeys(this.cvkForWrite(cvk), blobId, { chunkLog2 });
        const out = await collectToBlob(blob.stream().pipeThrough(createEncryptStream(keys)));
        return { blob: out.blob, plainSize: blob.size, cipherSize: out.size };
      },
      decryptBlob: async ({ cvk, blobId, blob, plainSize, realSize, chunkLog2 }) => {
        if (!Number.isSafeInteger(plainSize) || plainSize < 0) {
          throw new WorkerOpError('invalid_argument', 'plainSize obligatorio');
        }
        const keys = await deriveContentKeys(this.get(cvk, 'cvk'), blobId, { chunkLog2 });
        const out = await collectToBlob(
          blob
            .stream()
            .pipeThrough(createDecryptStream(keys, { expectedPlainSize: plainSize, realSize })),
        );
        return { blob: out.blob };
      },
      prepareVersion: async ({ nk, nodeId, versionId, blobId, epoch, meta, scope }) => {
        const nkBytes = this.nkFor(nk, 'write', scope);
        const cvk = generateKey();
        try {
          const wrappedCvk = await wrapContentKey(nkBytes, cvk, {
            versionId,
            nodeId,
            epoch,
          });
          const encVmeta = await encryptVersionMeta(cvk, blobId, {
            ...cleanVersionInfo({ ...meta }),
          });
          const header = await createHeader(await deriveContentKeys(cvk, blobId));
          return { cvk: this.putCvk(cvk, nk), wrappedCvk, encVmeta, header };
        } catch (error) {
          memzero(cvk);
          throw error;
        }
      },
      openVersion: async ({ nk, nodeId, versionId, blobId, epoch, wrappedCvk, encVmeta }) => {
        const cvk = await unwrapContentKey(this.get(nk, 'nk'), wrappedCvk, {
          versionId,
          nodeId,
          epoch,
        });
        try {
          const meta = await decryptVersionMeta(cvk, blobId, encVmeta);
          return { cvk: this.putCvk(cvk, nk), meta: cleanVersionInfo(meta) };
        } catch (error) {
          memzero(cvk);
          throw error;
        }
      },
      encryptFileChunks: async ({ cvk, blobId, file, base, from, count, totalChunks }) => {
        const c = chunkSize();
        const total = base ? base.size : file.size;
        const offset = base ? base.offset : 0;
        if (!Number.isSafeInteger(total) || chunkCount(total) !== totalChunks) {
          throw new WorkerOpError('file_mismatch', 'el archivo no corresponde a la subida');
        }
        if (!Number.isSafeInteger(from) || from < 0 || count < 1 || from + count > totalChunks) {
          throw new WorkerOpError('invalid_argument', 'rango de trozos inválido');
        }
        // Con `base`, el blob debe ser exactamente el grupo pedido.
        if (
          base &&
          (offset !== from * c || file.size !== Math.min(total, (from + count) * c) - offset)
        ) {
          throw new WorkerOpError('file_changed', 'el archivo cambió durante la subida');
        }
        this.cvkForWrite(cvk);
        const keys = await this.keysFor(cvk, blobId);
        const parts: Uint8Array[] = new Array(count);
        let next = 0;
        const work = async () => {
          for (let k = next++; k < count; k = next++) {
            const i = from + k;
            const plain = new Uint8Array(
              await file.slice(i * c - offset, Math.min((i + 1) * c, total) - offset).arrayBuffer(),
            );
            if (plain.byteLength !== (i === totalChunks - 1 ? total - i * c : c)) {
              throw new WorkerOpError('file_changed', 'el archivo cambió durante la subida');
            }
            parts[k] = await encryptChunk(keys, i, i === totalChunks - 1, plain);
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(ENCRYPT_PARALLELISM, count) }, () => work()),
        );
        const data = concatBytes(...parts) as Uint8Array<ArrayBuffer>;
        return { data, sha256: await sha256Hex(data) };
      },
      rewrapContentKey: async ({ cvk, nk, versionId, nodeId, epoch, scope }) => ({
        wrappedCvk: await wrapContentKey(this.nkFor(nk, 'write', scope), this.cvkForWrite(cvk), {
          versionId,
          nodeId,
          epoch,
        }),
      }),
      openDownload: async ({ cvk, versionId, blobId, cipherSize, realSize, source }) => {
        if (this.downloads.size >= MAX_DOWNLOADS) {
          throw new WorkerOpError('too_many_downloads', 'demasiadas descargas abiertas');
        }
        const plainSize = plainSizeFromCipherSize(cipherSize);
        const keys = await this.keysFor(cvk, blobId);
        const header = await verifyHeader(
          keys,
          await this.fetchRange(versionId, 0, HEADER_BYTES - 1, source),
        );
        if (header.padded ? realSize > plainSize : realSize !== plainSize) {
          throw new CryptoError('size_mismatch', 'el tamaño real no corresponde al blob');
        }
        const download = `dl_${toHex(randomBytes(12))}`;
        this.downloads.set(download, { source, versionId, keys, header, plainSize, realSize });
        return { download, size: realSize };
      },
      readDownload: async ({ download, start, end }) => {
        const d = this.downloads.get(download);
        if (!d) throw new WorkerOpError('unknown_download', 'descarga desconocida');
        const plan = planRange(d.plainSize, start, end);
        const cipher = await this.fetchRange(
          d.versionId,
          plan.cipherStart,
          plan.cipherEnd,
          d.source,
        );
        const data = await decryptRange(d.keys, d.header, d.plainSize, plan, cipher, {
          realSize: d.realSize,
        });
        return { data };
      },
      closeDownload: async ({ download }) => ({ closed: this.downloads.delete(download) }),
      exportStreamKeys: async ({ cvk, blobId }) => {
        const keys = await this.keysFor(cvk, blobId);
        return { content: keys.content, commit: keys.commit };
      },
      encryptDerivative: async ({ cvk, blobId, kind, image }) => ({
        cipher: await encryptDerivative(this.cvkForWrite(cvk), blobId, kind, image),
      }),
      fetchDerivative: async ({ cvk, versionId, blobId, kind, source }) => {
        const max = derivativeMaxCipher(kind);
        let url = `/api/versions/${encodeURIComponent(versionId)}/derivatives/${kind}`;
        const headers: Record<string, string> = {};
        if (source) {
          url = `/api/public/links/${encodeURIComponent(source.linkId)}/derivatives/${encodeURIComponent(versionId)}/${kind}`;
          headers['x-fd-link-token'] = source.token;
        }
        const res = await this.fetchLimited(url, {
          headers,
          credentials: source ? 'omit' : 'same-origin',
          cache: 'no-store',
          referrerPolicy: 'no-referrer',
        });
        if (res.status !== 200) {
          throw new WorkerOpError(`http_${res.status}`, 'no se pudo leer el derivado');
        }
        const declared = Number(res.headers.get('content-length') ?? '0');
        if (declared > max) throw new WorkerOpError('too_large', 'derivado demasiado grande');
        // B6: lectura en streaming con tope, aunque el servidor mienta en content-length.
        const cipher = await readCapped(res, max);
        return decryptDerivative(this.get(cvk, 'cvk'), blobId, kind, cipher);
      },
      newPasswordKeys: async ({ password }) => {
        const params = newKdfParams();
        const { authKey, kekPw } = await derivePasswordKeys(password, params);
        return {
          authKey,
          kek: this.put('kek', kekPw),
          kdf: { memKiB: params.memKiB, iterations: params.iterations, salt: params.salt },
        };
      },
      newRecoveryKey: async () => {
        const rk = generateRecoveryKey();
        return { rk: this.put('rk', rk), display: await formatRecoveryKey(rk) };
      },
      recoveryKeysFromHandle: async ({ rk }) => {
        const bytes = this.take(rk, 'rk');
        try {
          const { recAuth, kekRec } = await deriveRecoveryKeys(bytes);
          return { recAuth, kek: this.put('kek', kekRec) };
        } finally {
          memzero(bytes);
        }
      },
      deriveRecoveryKeys: async ({ recoveryKey }) => {
        const rk = await parseRecoveryKey(recoveryKey);
        try {
          const { recAuth, kekRec } = await deriveRecoveryKeys(rk);
          return { recAuth, kek: this.put('kek', kekRec) };
        } finally {
          memzero(rk);
        }
      },
      createAccount: async ({ kekPw, kekRec, userId, keyVersion, rootNodeId, rootName }) => {
        const pw = this.take(kekPw, 'kek');
        const rec = this.take(kekRec, 'kek');
        const rootNk = generateKey();
        try {
          const mk = generateKey();
          const id = await generateIdentity();
          const material = {
            wrappedMkPw: await wrapMasterKey(pw, mk, { userId, kind: 'pw' }),
            wrappedMkRec: await wrapMasterKey(rec, mk, { userId, kind: 'rec' }),
            pkEnc: id.encPublicKey,
            pkSign: id.signPublicKey,
            pkSig: await signEncryptionKey(id.signSeed, userId, id.encPublicKey),
            wrappedSkEnc: await wrapSecretKey(mk, id.encSecretKey, {
              userId,
              keyVersion,
              type: 'enc',
            }),
            wrappedSkSign: await wrapSecretKey(mk, id.signSeed, {
              userId,
              keyVersion,
              type: 'sign',
            }),
            rootEncMeta: await encryptNodeMeta(rootNk, rootNodeId, { name: rootName }),
            rootWrappedKey: await wrapRootNodeKey(mk, rootNk, { userId, nodeId: rootNodeId }),
          };
          this.clearAccount();
          this.account = {
            userId,
            mk,
            identity: { keyVersion, skEnc: id.encSecretKey, signSeed: id.signSeed },
          };
          return material;
        } finally {
          memzero(pw, rec, rootNk);
        }
      },
      openAccount: async ({ kek, kind, userId, wrappedMk }) => {
        const k = this.take(kek, 'kek');
        try {
          const mk = await unwrapMasterKey(k, wrappedMk, { userId, kind });
          this.clearAccount();
          this.account = { userId, mk, identity: null };
          return { userId };
        } finally {
          memzero(k);
        }
      },
      loadIdentity: async ({ keyVersion, wrappedSkEnc, wrappedSkSign, pkEnc, pkSign, pkSig }) => {
        const account = this.requireAccount();
        const { userId, mk } = account;
        const skEnc = await unwrapSecretKey(mk, wrappedSkEnc, { userId, keyVersion, type: 'enc' });
        const signSeed = await unwrapSecretKey(mk, wrappedSkSign, {
          userId,
          keyVersion,
          type: 'sign',
        });
        // El servidor no puede sustituir las claves públicas: deben salir de las privadas.
        const ok =
          constantTimeEqual(await boxPublicKeyFromSecret(skEnc), pkEnc) &&
          constantTimeEqual(await signPublicKeyFromSeed(signSeed), pkSign) &&
          (await verifyEncryptionKey(pkSign, userId, pkEnc, pkSig));
        if (!ok) {
          memzero(skEnc, signSeed);
          throw new WorkerOpError('identity_mismatch', 'las claves públicas no cuadran');
        }
        memzero(account.identity?.skEnc, account.identity?.signSeed);
        account.identity = { keyVersion, skEnc, signSeed };
        return { fingerprint: await identityFingerprint(pkSign, pkEnc) };
      },
      beginHandoff: async () => {
        memzero(this.takeHandoff()?.secretKey);
        const pair = await generateBoxKeyPair();
        const handoff = { ...pair, expires: this.now() + HANDOFF_TTL_MS };
        this.handoff = handoff;
        // Si nadie la usa, tampoco se queda en memoria.
        setTimeout(() => {
          if (this.handoff === handoff) memzero(this.takeHandoff()?.secretKey);
        }, HANDOFF_TTL_MS);
        return { pk: pair.publicKey.slice() };
      },
      acceptHandoff: async ({ sealed, nonce, userId, identity }) => {
        const pair = this.takeHandoff();
        if (!pair || this.now() > pair.expires) {
          memzero(pair?.secretKey);
          throw new WorkerOpError('no_handoff', 'no se esperaba ninguna entrega de la app');
        }
        try {
          const mk = await openAppHandoff(pair, sealed, { nonce, origin: this.origin, userId });
          this.clearAccount();
          this.account = { userId, mk, identity: null };
          // Con una MK que no es la de la cuenta, las copias envueltas no se abren.
          await this.ops.loadIdentity(identity);
          return { userId };
        } catch (error) {
          this.clearAccount();
          throw error;
        } finally {
          memzero(pair.secretKey);
        }
      },
      rewrapMasterKey: async ({ kek, kind }) => {
        const k = this.take(kek, 'kek');
        try {
          const { userId, mk } = this.requireAccount();
          return { wrappedMk: await wrapMasterKey(k, mk, { userId, kind }) };
        } finally {
          memzero(k);
        }
      },
      openRoot: async ({ nodeId, wrappedKey, encMeta }) => {
        const { userId, mk } = this.requireAccount();
        const nk = await unwrapRootNodeKey(mk, wrappedKey, { userId, nodeId });
        try {
          const meta = await decryptNodeMeta(nk, nodeId, encMeta);
          return { name: meta.name };
        } finally {
          memzero(nk);
        }
      },
      openRootKey: async ({ nodeId, wrappedKey }) => {
        const { userId, mk } = this.requireAccount();
        const nk = await unwrapRootNodeKey(mk, wrappedKey, { userId, nodeId });
        return { nk: this.putNk(nk, 'own') };
      },
      decryptNodeName: async ({ nk, nodeId, encMeta }) => {
        const meta = await decryptNodeMeta(this.get(nk, 'nk'), nodeId, encMeta);
        const sender =
          typeof meta.sender === 'string' && meta.sender.length <= 100 ? meta.sender : undefined;
        return sender ? { name: meta.name, sender } : { name: meta.name };
      },
      decryptChildNames: async ({ parent, parentId, children }) => {
        const parentNk = this.get(parent, 'nk');
        const names: ({ name: string; sender?: string } | null)[] = [];
        for (const c of children) {
          let nk: Uint8Array | null = null;
          try {
            nk = await unwrapNodeKey(parentNk, c.wrapped, {
              childId: c.childId,
              parentId,
              epoch: c.epoch,
            });
            const meta = await decryptNodeMeta(nk, c.childId, c.encMeta);
            const sender =
              typeof meta.sender === 'string' && meta.sender.length <= 100
                ? meta.sender
                : undefined;
            names.push(sender ? { name: meta.name, sender } : { name: meta.name });
          } catch {
            names.push(null);
          } finally {
            if (nk) memzero(nk);
          }
        }
        return { names };
      },
      createChildNode: async ({ parent, parentId, childId, epoch, name, scope }) => {
        const parentNk = this.nkFor(parent, 'write', scope);
        const nk = generateKey();
        try {
          const wrappedKey = await wrapNodeKey(parentNk, nk, { childId, parentId, epoch });
          const encMeta = await encryptNodeMeta(nk, childId, { name });
          // Quien conoce la NK del padre conoce la del hijo: mismo origen.
          return { nk: this.putNk(nk, this.originOf(parent)), wrappedKey, encMeta };
        } catch (error) {
          memzero(nk);
          throw error;
        }
      },
      encryptNodeName: async ({ nk, nodeId, name, scope }) => ({
        encMeta: await encryptNodeMeta(this.nkFor(nk, 'write', scope), nodeId, { name }),
      }),
      rewrapNodeKey: async ({ nk, newParent, childId, newParentId, epoch, scope, parentScope }) => {
        const nkBytes = this.nkFor(nk, 'write', scope);
        const parentNk = this.nkFor(newParent, 'write', parentScope ?? scope);
        // Mover nunca cambia de árbol (M1): una NK ajena no se cuelga de una propia ni al revés.
        // Entre grants recibidos (anidados del mismo dueño) lo comprueba el hilo principal.
        if ((this.originOf(nk) === 'own') !== (this.originOf(newParent) === 'own')) {
          throw new WorkerOpError('key_origin', 'mover no cambia el origen de una clave');
        }
        return {
          wrappedKey: await wrapNodeKey(parentNk, nkBytes, {
            childId,
            parentId: newParentId,
            epoch,
          }),
        };
      },
      persistSession: async ({ sessionSecret }) => {
        const { userId, mk, identity } = this.requireAccount();
        if (!identity) throw new WorkerOpError('locked', 'identidad no cargada');
        const deviceKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
          'encrypt',
          'decrypt',
        ]);
        const plain = concatBytes(mk, identity.skEnc, identity.signSeed);
        const iv = randomBytes(12);
        const aad = contextAad(DEVICE_LABEL, idToBytes(userId));
        try {
          const inner = new Uint8Array(
            await crypto.subtle.encrypt(
              { name: 'AES-GCM', iv, additionalData: aad },
              deviceKey,
              plain,
            ),
          );
          const sealed = await sealEnvelope(sessionSecret, concatBytes(iv, inner), aad);
          await this.device.put({
            v: 1,
            userId,
            keyVersion: identity.keyVersion,
            deviceKey,
            sealed,
          });
          return { stored: true };
        } finally {
          memzero(plain);
        }
      },
      restoreSession: async ({ sessionSecret, userId }) => {
        const record = await this.device.get();
        if (!record || record.userId !== userId) {
          throw new WorkerOpError(
            'no_device_session',
            'no hay sesión guardada en este dispositivo',
          );
        }
        const aad = contextAad(DEVICE_LABEL, idToBytes(userId));
        const outer = await openEnvelope(sessionSecret, record.sealed, aad);
        let plain: Uint8Array | null = null;
        try {
          plain = new Uint8Array(
            await crypto.subtle.decrypt(
              { name: 'AES-GCM', iv: outer.subarray(0, 12), additionalData: aad },
              record.deviceKey,
              outer.subarray(12),
            ),
          );
          if (plain.byteLength !== ACCOUNT_BYTES)
            throw new WorkerOpError('invalid_device_session', 'registro inválido');
          this.clearAccount();
          this.account = {
            userId,
            mk: plain.slice(0, 32),
            identity: {
              keyVersion: record.keyVersion,
              skEnc: plain.slice(32, 64),
              signSeed: plain.slice(64, 96),
            },
          };
          return { userId };
        } catch (error) {
          if (error instanceof WorkerOpError) throw error;
          throw new WorkerOpError('invalid_device_session', 'no se pudo abrir la sesión guardada');
        } finally {
          memzero(outer, plain);
        }
      },
      forgetDevice: async () => {
        await this.device.clear();
        return { forgotten: true };
      },
      accountStatus: async () => ({
        userId: this.account?.userId ?? null,
        identity: Boolean(this.account?.identity),
      }),
      verifyContact: async ({ userId, pkEnc, pkSign, pkSig }) => {
        if (!(await verifyEncryptionKey(pkSign, userId, pkEnc, pkSig))) {
          throw new WorkerOpError('invalid_signature', 'la clave pública no va firmada');
        }
        return { fingerprint: await identityFingerprint(pkSign, pkEnc) };
      },
      sealGrant: async ({
        nk,
        grantId,
        nodeId,
        granteeId,
        role,
        epoch,
        granteeKeyVersion,
        recipientPkEnc,
      }) => {
        const identity = this.requireIdentity();
        const sealed = await sealNodeKeyForUser(recipientPkEnc, {
          nodeId,
          epoch,
          nk: this.nkFor(nk, 'owner'),
        });
        const signature = await signGrant(identity.signSeed, {
          grantId,
          nodeId,
          granteeId,
          role,
          epoch,
          granteeKeyVersion,
          granteePkEnc: recipientPkEnc,
          sealed,
        });
        return { sealed, signature };
      },
      resignGrant: async ({ recipientPkEnc, newRole, signature, ...rest }) => {
        const { signSeed } = this.requireIdentity();
        const grant = { ...rest, granteePkEnc: recipientPkEnc };
        if (!(await verifyGrant(await signPublicKeyFromSeed(signSeed), grant, signature))) {
          throw new WorkerOpError('invalid_signature', 'el grant no lleva la firma propia');
        }
        return { signature: await signGrant(signSeed, { ...grant, role: newRole }) };
      },
      openGrant: async ({ grantId, nodeId, role, epoch, sealed, signature, ownerPkSign }) => {
        const { userId } = this.requireAccount();
        const identity = this.requireIdentity();
        const nk = await openGrant(
          {
            publicKey: await boxPublicKeyFromSecret(identity.skEnc),
            secretKey: identity.skEnc,
          },
          {
            grantId,
            nodeId,
            granteeId: userId,
            role,
            epoch,
            granteeKeyVersion: identity.keyVersion,
            sealed,
          },
          signature,
          ownerPkSign,
        );
        return { nk: this.putNk(nk, `grant:${grantId}`) };
      },
      // Los ids de la salida son los de la entrada (cadenas).
      rotateSubtree: async ({
        rootId,
        parentId,
        parent,
        nodes,
        versions,
        shares,
        excludeShareIds,
        links,
        requests,
        excludeLinkIds,
        excludeRequestIds,
      }) => {
        const needsMk =
          (links?.length ?? 0) > 0 ||
          (requests?.length ?? 0) > 0 ||
          nodes.some((n) => n.wrapKind === 'sealed_request');
        return (await rotateSubtree({
          rootId,
          parentId,
          parentNk: this.nkFor(parent, 'owner'),
          nodes,
          versions,
          shares: shares.map((s) => ({ ...s, recipientEncPk: s.recipientPkEnc })),
          excludeShareIds,
          links,
          requests,
          excludeLinkIds,
          excludeRequestIds,
          masterKey: needsMk ? this.requireAccount().mk : undefined,
          signSeed: this.requireIdentity().signSeed,
        })) as CryptoOps['rotateSubtree']['result'];
      },
      createLink: async ({ nk, linkId, nodeId, epoch, password }) => {
        const linkSecret = generateKey();
        try {
          const creds = await this.linkCredentials(nk, linkSecret, {
            linkId,
            nodeId,
            epoch,
            password,
          });
          return { ...creds, fragment: encodeFragment(linkSecret) };
        } finally {
          memzero(linkSecret);
        }
      },
      relinkCredentials: async ({ nk, linkId, nodeId, epoch, ownerCopy, password }) => {
        // Solo una copia de la epoch vigente (la de `nk`): ver protocol.ts.
        const copy = await unwrapLinkOwnerCopy(this.requireAccount().mk, ownerCopy, {
          linkId,
          nodeId,
          epoch,
        });
        try {
          return await this.linkCredentials(nk, copy.linkSecret, {
            linkId,
            nodeId,
            epoch,
            password,
          });
        } finally {
          memzero(copy.linkSecret, copy.kLink);
        }
      },
      openLinkOwnerCopy: async ({ linkId, nodeId, epoch, ownerCopy }) => {
        const copy = await unwrapLinkOwnerCopy(this.requireAccount().mk, ownerCopy, {
          linkId,
          nodeId,
          epoch,
        });
        try {
          return { fragment: encodeFragment(copy.linkSecret) };
        } finally {
          memzero(copy.linkSecret, copy.kLink);
        }
      },
      deriveLinkAccess: async ({ fragment, password, kdf }) => {
        const linkSecret = decodeFragment(fragment, 32);
        try {
          if (password !== undefined && !kdf) {
            throw new WorkerOpError('invalid_argument', 'faltan los parámetros de la contraseña');
          }
          // El servidor no es de fiar: nada de parámetros absurdos que cuelguen el navegador.
          if (kdf && (kdf.memKiB > KDF_LIMIT.memKiB || kdf.iterations > KDF_LIMIT.iterations)) {
            throw new CryptoError('kdf_above_limit', 'parámetros de contraseña fuera de rango');
          }
          const keys = await deriveLinkKeys(
            linkSecret,
            password !== undefined && kdf
              ? {
                  password: password.normalize('NFC'),
                  params: { alg: 'argon2id13', parallelism: 1, ...kdf },
                }
              : undefined,
          );
          return { linkAuth: keys.linkAuth, kLink: this.put('klink', keys.kLink) };
        } finally {
          memzero(linkSecret);
        }
      },
      unwrapLinkNodeKey: async ({ kLink, linkId, nodeId, wrapped }) => ({
        nk: this.putNk(
          await unwrapLinkNodeKey(this.get(kLink, 'klink'), wrapped, { linkId, nodeId }),
          'link',
        ),
      }),
      createRequest: async ({ requestId, folderId, epoch, title }) => {
        if (title.length > REQUEST_TITLE_LIMIT) {
          throw new WorkerOpError('invalid_argument', 'título demasiado largo');
        }
        const pair = await generateRequestKeyPair();
        const secret = await requestFragmentSecret(pair.secretKey);
        try {
          return {
            pkReq: pair.publicKey,
            ownerKey: await wrapRequestOwnerKey(this.requireAccount().mk, pair.secretKey, {
              requestId,
              folderId,
              epoch,
            }),
            encTitle: await encryptRequestTitle(secret, requestId, title),
            reqAuth: await requestAuth(secret),
            fragment: encodeRequestFragment(pair.publicKey, secret),
          };
        } finally {
          memzero(pair.secretKey, secret);
        }
      },
      openRequestOwner: async ({ requestId, folderId, epoch, pkReq, ownerKey, encTitle }) => {
        const sk = await unwrapRequestOwnerKey(this.requireAccount().mk, ownerKey, {
          requestId,
          folderId,
          epoch,
          pkReq,
        });
        const secret = await requestFragmentSecret(sk);
        try {
          const title = await decryptRequestTitle(secret, requestId, encTitle).catch(() => null);
          return {
            req: this.put('req', concatBytes(sk, pkReq)),
            fragment: encodeRequestFragment(pkReq, secret),
            title,
          };
        } finally {
          memzero(sk, secret);
        }
      },
      rekeySealedFile: async ({
        req,
        requestId,
        nodeId,
        parentId,
        keyEpoch,
        wrappedKey,
        encMeta,
        parent,
        versions,
      }) => {
        const pair = this.get(req, 'req');
        const out = await rekeySealedFile({
          req: { secretKey: pair.subarray(0, 32), publicKey: pair.subarray(32) },
          requestId,
          node: { id: nodeId, parentId, keyEpoch, wrappedKey, encMeta },
          parentNk: this.nkFor(parent, 'owner'),
          versions,
        });
        memzero(out.nk);
        return {
          keyEpoch: out.keyEpoch,
          wrappedKey: out.wrappedKey,
          encMeta: out.encMeta,
          versions: versions.map((v, i) => ({ id: v.id, wrappedCvk: out.versions[i]!.wrappedCvk })),
        };
      },
      openSealedImportNode: async ({ nodeId, importId, sealed }) => {
        const identity = this.requireIdentity();
        const keys = {
          publicKey: await boxPublicKeyFromSecret(identity.skEnc),
          secretKey: identity.skEnc,
        };
        // Sellada por el servidor durante la importación: solo para leer, nunca para cifrar (D-032).
        return {
          nk: this.putNk(await openImportNodeKey(keys, sealed, { nodeId, importId }), 'sealed'),
        };
      },
      rekeySealedImport: async ({
        importId,
        nodeId,
        parentId,
        keyEpoch,
        wrappedKey,
        encMeta,
        parent,
        versions,
      }) => {
        const identity = this.requireIdentity();
        const out = await rekeySealedImport({
          keys: {
            publicKey: await boxPublicKeyFromSecret(identity.skEnc),
            secretKey: identity.skEnc,
          },
          importId,
          node: { id: nodeId, parentId, keyEpoch, wrappedKey, encMeta },
          // Aceptar cuelga el nodo (con claves nuevas) de una carpeta propia ya aceptada.
          parentNk: this.nkFor(parent, 'owner'),
          versions,
        });
        memzero(out.nk);
        return {
          keyEpoch: out.keyEpoch,
          wrappedKey: out.wrappedKey,
          encMeta: out.encMeta,
          versions: versions.map((v, i) => ({ id: v.id, wrappedCvk: out.versions[i]!.wrappedCvk })),
        };
      },
      openImportReport: async ({ importId, sealed }) => {
        const identity = this.requireIdentity();
        return openImportReport(
          { publicKey: await boxPublicKeyFromSecret(identity.skEnc), secretKey: identity.skEnc },
          importId,
          sealed,
        );
      },
      openSealedRequestNode: async ({ req, nodeId, requestId, sealed }) => {
        const pair = this.get(req, 'req');
        return {
          nk: this.putNk(
            await openSealedNodeKeyForRequest(
              { secretKey: pair.subarray(0, 32), publicKey: pair.subarray(32) },
              sealed,
              { nodeId, requestId },
            ),
            'sealed',
          ),
        };
      },
      openRequestFragment: async ({ fragment, requestId, encTitle }) => {
        const { pkReq, reqSecret } = decodeRequestFragment(fragment);
        try {
          return { pkReq, title: await decryptRequestTitle(reqSecret, requestId, encTitle) };
        } finally {
          memzero(reqSecret);
        }
      },
      requestAuth: async ({ fragment }) => {
        const { reqSecret } = decodeRequestFragment(fragment);
        try {
          return { reqAuth: await requestAuth(reqSecret) };
        } finally {
          memzero(reqSecret);
        }
      },
      prepareRequestFile: async ({ pkReq, requestId, nodeId, name, sender }) => {
        const nk = generateKey();
        const meta: { name: string; sender?: string } = { name };
        if (sender) meta.sender = sender.slice(0, 100);
        try {
          return {
            wrappedKey: await sealNodeKeyForRequest(pkReq, { nodeId, requestId, nk }),
            encMeta: await encryptNodeMeta(nk, nodeId, meta),
            // La eligió este navegador (el remitente): propia para él.
            nk: this.putNk(nk, 'own'),
          };
        } catch (error) {
          memzero(nk);
          throw error;
        }
      },
      decryptPrefs: async ({ encPrefs }) => {
        const { userId, mk } = this.requireAccount();
        return decryptPrefs(mk, userId, encPrefs);
      },
      encryptPrefs: async ({ prefs, counter }) => {
        const { userId, mk } = this.requireAccount();
        return { encPrefs: await encryptPrefs(mk, userId, prefs, counter) };
      },
      encryptLocal: async ({ purpose, value }) => {
        const { userId, mk } = this.requireAccount();
        return { envelope: await encryptLocal(mk, userId, purpose, value) };
      },
      decryptLocal: async ({ purpose, envelope }) => {
        const { userId, mk } = this.requireAccount();
        return { value: await decryptLocal(mk, userId, purpose, envelope) };
      },
      releaseKey: async ({ handle }) => {
        this.forgetDerived(handle);
        return { released: this.drop(handle) };
      },
      wipe: async () => {
        const wiped = this.keys.size;
        this.contentKeys.clear();
        this.downloads.clear();
        for (const entry of this.keys.values()) memzero(entry.bytes);
        this.keys.clear();
        memzero(this.takeHandoff()?.secretKey);
        this.clearAccount();
        return { wiped };
      },
      stats: async () => ({ keys: this.keys.size }),
    };

  /** Credenciales de un enlace para un linkSecret (contraseña opcional, salt nuevo). */
  private async linkCredentials(
    nk: KeyHandle,
    linkSecret: Uint8Array,
    ctx: { linkId: string; nodeId: string; epoch: number; password?: string },
  ): Promise<LinkCredentials> {
    const params = ctx.password ? newKdfParams() : null;
    const keys = await deriveLinkKeys(
      linkSecret,
      params ? { password: ctx.password!.normalize('NFC'), params } : undefined,
    );
    try {
      return {
        wrappedNk: await wrapLinkNodeKey(keys.kLink, this.nkFor(nk, 'owner'), {
          linkId: ctx.linkId,
          nodeId: ctx.nodeId,
        }),
        ownerCopy: await wrapLinkOwnerCopy(
          this.requireAccount().mk,
          { linkSecret, kLink: keys.kLink },
          { linkId: ctx.linkId, nodeId: ctx.nodeId, epoch: ctx.epoch },
        ),
        linkAuth: keys.linkAuth,
        password: params
          ? { memKiB: params.memKiB, iterations: params.iterations, salt: params.salt }
          : null,
      };
    } finally {
      memzero(keys.kLink);
    }
  }

  async handle(op: string, args: unknown): Promise<unknown> {
    if (!Object.hasOwn(this.ops, op))
      throw new WorkerOpError('unknown_op', 'operación desconocida');
    const fn = this.ops[op as OpName] as (a: unknown) => Promise<unknown>;
    return fn(args ?? {});
  }
}

/** Convierte cualquier error en `{code, message}` sin filtrar datos sensibles. */
export function serializeError(error: unknown): { code: string; message: string } {
  if (error instanceof CryptoError || error instanceof WorkerOpError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof TypeError || error instanceof RangeError) {
    return { code: 'invalid_argument', message: error.message };
  }
  return { code: 'internal', message: 'error interno del worker de cripto' };
}

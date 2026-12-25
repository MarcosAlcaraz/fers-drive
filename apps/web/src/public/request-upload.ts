/**
 * Subida anónima a una solicitud de archivos (change 11). Cada archivo: NK nueva sellada hacia la
 * `pk_req` del fragmento (nunca una que sirva el servidor), nombre (y remitente) cifrados con esa
 * NK, contenido cifrado por trozos en el worker y enviado con el token del remitente. El servidor
 * no puede leer nada; el dueño lo abre con su sk_req.
 */
import {
  type PublicRequestInfo,
  type RequestSessionResponse,
  UPLOAD_CHUNKS_PER_REQUEST,
  cipherSizeForPlain,
  toBase64Url,
} from '@fers-drive/shared';
import { ApiError, api, assertNotGatewayRedirect, get } from '../api';
import { getCrypto } from '../crypto/instance';
import { newId } from '../drive/store';

const b = toBase64Url;

export function requestInfo(requestId: string): Promise<PublicRequestInfo> {
  return get<PublicRequestInfo>(`/api/public/requests/${requestId}`, { anonymous: true });
}

export class RequestUploader {
  private token: string | null = null;
  private tokenExp = 0;

  constructor(
    readonly requestId: string,
    private readonly pkReq: Uint8Array,
    /** Fragmento de la URL: de él sale reqAuth, la prueba para abrir la sesión. */
    private readonly fragment: string,
  ) {}

  /** Sesión del remitente (prueba del fragmento y, si la instancia lo pide, Turnstile). */
  async start(turnstile?: string): Promise<void> {
    const { reqAuth } = await getCrypto().call('requestAuth', { fragment: this.fragment });
    const s = await api<RequestSessionResponse>(
      'POST',
      `/api/public/requests/${this.requestId}/session`,
      { reqAuth: b(reqAuth), ...(turnstile ? { turnstile } : {}) },
      { anonymous: true },
    );
    this.token = s.token;
    this.tokenExp = new Date(s.expiresAt).getTime();
  }

  get started(): boolean {
    return this.token !== null && this.tokenExp > Date.now();
  }

  private headers(): Record<string, string> {
    return { 'x-fd-request-token': this.token! };
  }

  /** Sube un archivo entero; `onProgress` recibe bytes en claro enviados. */
  async upload(
    file: File,
    opts: { sender?: string; onProgress?: (sent: number) => void } = {},
  ): Promise<void> {
    const c = getCrypto();
    const nodeId = newId();
    const versionId = newId();
    const blobId = newId();
    const prepared = await c.call('prepareRequestFile', {
      pkReq: this.pkReq,
      requestId: this.requestId,
      nodeId,
      name: file.name,
      ...(opts.sender ? { sender: opts.sender } : {}),
    });
    const handles = [prepared.nk];
    try {
      const prep = await c.call('prepareVersion', {
        nk: prepared.nk,
        nodeId,
        versionId,
        blobId,
        epoch: 0,
        meta: { size: file.size, mtime: file.lastModified, mime: file.type || undefined },
        scope: 'own',
      });
      handles.push(prep.cvk);
      const created = await api<{ upload: { id: string; totalChunks: number } }>(
        'POST',
        `/api/public/requests/${this.requestId}/files`,
        {
          id: nodeId,
          encMeta: b(prepared.encMeta),
          wrappedKey: b(prepared.wrappedKey),
          version: {
            id: versionId,
            blobId,
            wrappedCvk: b(prep.wrappedCvk),
            encVmeta: b(prep.encVmeta),
            cipherSize: cipherSizeForPlain(file.size),
            header: b(prep.header),
          },
        },
        { anonymous: true, headers: this.headers() },
      );
      const { id: uploadId, totalChunks } = created.upload;
      const base = `/api/public/requests/${this.requestId}/uploads/${uploadId}`;
      try {
        for (let from = 0; from < totalChunks; from += UPLOAD_CHUNKS_PER_REQUEST) {
          const count = Math.min(UPLOAD_CHUNKS_PER_REQUEST, totalChunks - from);
          const { data, sha256 } = await c.call('encryptFileChunks', {
            cvk: prep.cvk,
            blobId,
            file,
            from,
            count,
            totalChunks,
          });
          await this.put(`${base}/chunks?from=${from}&count=${count}`, data, sha256);
          opts.onProgress?.(Math.min(file.size, (from + count) * 2 ** 20));
        }
        await api('POST', `${base}/complete`, {}, { anonymous: true, headers: this.headers() });
      } catch (error) {
        await api('DELETE', base, undefined, { anonymous: true, headers: this.headers() }).catch(
          () => undefined,
        );
        throw error;
      }
    } finally {
      for (const handle of handles) await c.call('releaseKey', { handle }).catch(() => undefined);
    }
  }

  private async put(url: string, data: Uint8Array, sha256: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'PUT',
          headers: {
            ...this.headers(),
            'content-type': 'application/octet-stream',
            'x-fd-sha256': sha256,
            'x-fd-csrf': '1',
          },
          body: data as Uint8Array<ArrayBuffer>,
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'manual',
          referrerPolicy: 'no-referrer',
        });
      } catch {
        if (attempt < 3) continue;
        throw new ApiError(0, 'network');
      }
      assertNotGatewayRedirect(res);
      if (res.ok) return;
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      if ((res.status >= 500 || body?.error === 'checksum_mismatch') && attempt < 3) continue;
      throw new ApiError(res.status, body?.error ?? 'internal');
    }
  }
}

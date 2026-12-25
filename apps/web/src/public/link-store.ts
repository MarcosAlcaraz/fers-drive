/**
 * Árbol de un enlace público visto por un visitante sin sesión (change 11). Implementa lo que
 * necesitan la descarga y la vista previa (`FileSource`): NK abiertas en el worker a partir de la
 * del enlace, nombres descifrados en el navegador y blobs por la ruta pública con un token corto.
 *
 * El servidor no es de fiar: solo se abren nodos cuya cadena de padres llega a la raíz del enlace
 * (sin ciclos) y cada NK se abre con su AAD (id propio, del padre y epoch).
 */
import {
  type FileVersion,
  type LinkSessionResponse,
  type PublicLinkInfo,
  type PublicLinkNode,
  type PublicLinkNodesResponse,
  fromBase64Url,
  toBase64Url,
} from '@fers-drive/shared';
import { api, get } from '../api';
import { getCrypto } from '../crypto/instance';
import type { BlobSource, KeyHandle } from '../crypto/protocol';
import { keepBothName, safeName } from '../drive/naming';

const MAX_NODES = 100_000;
/** Se pide otro token si al actual le queda menos de esto. */
const TOKEN_MARGIN_MS = 10 * 60_000;

export class LinkError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'LinkError';
  }
}

export type LinkNode = Omit<PublicLinkNode, 'parentId'> & { parentId: string | null };

export class LinkStore {
  readonly nodes = new Map<string, LinkNode>();
  rootId = '';
  rootType: 'folder' | 'file' = 'folder';
  private session: LinkSessionResponse | null = null;
  private linkAuth: Uint8Array | null = null;
  private kLink: KeyHandle | null = null;
  private readonly keys = new Map<string, Promise<KeyHandle>>();
  private readonly names = new Map<string, Promise<string | null>>();
  private readonly resolved = new Map<string, string | null>();

  constructor(
    readonly linkId: string,
    private readonly fragment: string,
  ) {}

  static info(linkId: string): Promise<PublicLinkInfo> {
    return get<PublicLinkInfo>(`/api/public/links/${linkId}`, { anonymous: true });
  }

  get blobSource(): BlobSource {
    return { kind: 'link', linkId: this.linkId, token: this.session?.token ?? '' };
  }

  /** Prueba el secreto (y la contraseña) y abre la NK de la raíz del enlace. */
  async open(info: PublicLinkInfo, password?: string): Promise<void> {
    const c = getCrypto();
    const access = await c.call('deriveLinkAccess', {
      fragment: this.fragment,
      ...(info.password && password !== undefined
        ? {
            password,
            kdf: {
              memKiB: info.password.memKiB,
              iterations: info.password.iterations,
              salt: fromBase64Url(info.password.salt),
            },
          }
        : {}),
    });
    this.linkAuth = access.linkAuth;
    this.kLink = access.kLink;
    await this.refreshSession(true);
    await this.load();
  }

  private async refreshSession(force = false): Promise<void> {
    if (
      !force &&
      this.session &&
      new Date(this.session.expiresAt).getTime() - Date.now() > TOKEN_MARGIN_MS
    ) {
      return;
    }
    if (!this.linkAuth) throw new LinkError('locked');
    const s = await api<LinkSessionResponse>(
      'POST',
      `/api/public/links/${this.linkId}/session`,
      { linkAuth: toBase64Url(this.linkAuth) },
      { anonymous: true },
    );
    if (this.session && s.nodeId !== this.session.nodeId) throw new LinkError('conflict');
    this.session = s;
  }

  /** Token vigente (se renueva si está por caducar), para las descargas. */
  async fresh(): Promise<void> {
    await this.refreshSession();
  }

  private headers() {
    return { 'x-fd-link-token': this.session!.token };
  }

  /** Árbol completo del enlace (por páginas). */
  async load(): Promise<void> {
    const s = this.session!;
    this.rootId = s.nodeId;
    this.rootType = s.type;
    const raw: PublicLinkNode[] = [];
    let after: string | undefined;
    for (;;) {
      const q = new URLSearchParams({ limit: '1000' });
      if (after) q.set('after', after);
      const page = await get<PublicLinkNodesResponse>(
        `/api/public/links/${this.linkId}/nodes?${q.toString()}`,
        { anonymous: true, headers: this.headers() },
      );
      raw.push(...page.nodes);
      if (!page.hasMore || page.nodes.length === 0 || raw.length > MAX_NODES) break;
      after = page.nodes[page.nodes.length - 1]!.id;
    }
    this.nodes.clear();
    for (const n of raw) this.nodes.set(n.id, n);
    const root = this.nodes.get(this.rootId);
    if (!root || root.type !== this.rootType) throw new LinkError('not_found');
    // La raíz se presenta sin padre aunque el servidor diga otra cosa.
    this.nodes.set(this.rootId, { ...root, parentId: null });
  }

  /** ¿Cuelga `id` de la raíz del enlace por una cadena sin ciclos? */
  private reachable(id: string): boolean {
    const seen = new Set<string>();
    let cur: string | null | undefined = id;
    while (cur && !seen.has(cur)) {
      if (cur === this.rootId) return true;
      seen.add(cur);
      cur = this.nodes.get(cur)?.parentId;
    }
    return false;
  }

  key(id: string): Promise<KeyHandle> {
    const node = this.nodes.get(id);
    if (!node || !this.reachable(id)) return Promise.reject(new LinkError('no key path'));
    let pending = this.keys.get(id);
    if (!pending) {
      pending = (async () => {
        const c = getCrypto();
        if (id === this.rootId) {
          return (
            await c.call('unwrapLinkNodeKey', {
              kLink: this.kLink!,
              linkId: this.linkId,
              nodeId: id,
              wrapped: fromBase64Url(this.session!.wrappedNk),
            })
          ).nk;
        }
        const parentId = node.parentId!;
        return (
          await c.call('unwrapNodeKey', {
            parent: await this.key(parentId),
            childId: id,
            parentId,
            epoch: node.keyEpoch,
            wrapped: fromBase64Url(node.wrappedKey),
          })
        ).nk;
      })();
      pending.catch(() => this.keys.delete(id));
      this.keys.set(id, pending);
    }
    return pending;
  }

  name(id: string): Promise<string | null> {
    let pending = this.names.get(id);
    if (!pending) {
      const node = this.nodes.get(id);
      pending = (async () => {
        if (!node) return null;
        try {
          const { name } = await getCrypto().call('decryptNodeName', {
            nk: await this.key(id),
            nodeId: id,
            encMeta: fromBase64Url(node.encMeta),
          });
          return name;
        } catch {
          return null;
        }
      })();
      void pending.then((n) => this.resolved.set(id, n));
      this.names.set(id, pending);
    }
    return pending;
  }

  peekName(id: string): string | null | undefined {
    return this.resolved.get(id);
  }

  children(id: string): LinkNode[] {
    return [...this.nodes.values()].filter((n) => n.parentId === id && n.id !== this.rootId);
  }

  async currentVersion(id: string): Promise<FileVersion> {
    await this.refreshSession();
    const node = this.nodes.get(id);
    if (!node?.current) throw new LinkError('not_found');
    const v = node.current;
    return {
      id: v.id,
      blobId: v.blobId,
      wrappedCvk: v.wrappedCvk,
      encVmeta: v.encVmeta,
      formatVersion: 1,
      contentAlg: 1,
      chunkLog2: 20,
      cipherSize: v.cipherSize,
      current: true,
      createdAt: v.createdAt,
      createdBy: null,
      derivatives: v.derivatives ?? [],
    };
  }

  async walk(
    folderId: string,
    prefix = '',
    seen: Set<string> = new Set(),
  ): Promise<{ node: LinkNode; path: string }[]> {
    if (seen.has(folderId) || seen.size > MAX_NODES) throw new LinkError('tree cycle');
    seen.add(folderId);
    const out: { node: LinkNode; path: string }[] = [];
    const taken = new Set<string>();
    for (const child of this.children(folderId)) {
      const raw = safeName((await this.name(child.id)) ?? child.id);
      const name = taken.has(raw) ? keepBothName(raw, taken) : raw;
      taken.add(name);
      const path = prefix ? `${prefix}/${name}` : name;
      out.push({ node: child, path });
      if (child.type === 'folder') out.push(...(await this.walk(child.id, path, seen)));
    }
    return out;
  }
}

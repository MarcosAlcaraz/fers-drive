// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { derivativeMaxCipher } from '@fers-drive/crypto';
import { CryptoClient, serveCrypto } from './rpc';
import { CryptoService } from './service';
import type { PortLike } from './protocol';

const NODE = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const VERSION = '0190a1b2-c3d4-7e5f-8a9b-000000000004';
const BLOB = '0190a1b2-c3d4-4e5f-8a9b-0000000000b1';
const LINK = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
/** WebP con cabecera VP8L de 200×100 (olfateo y dimensiones). */
const WEBP = (() => {
  const b = new Uint8Array(64);
  b.set(new TextEncoder().encode('RIFF'), 0);
  b.set(new TextEncoder().encode('WEBPVP8L'), 8);
  b.set([0x2f, 199, 192, 24, 0], 20);
  return b;
})();

function connect(fetchImpl: typeof fetch) {
  const channel = new MessageChannel();
  serveCrypto(
    channel.port1 as unknown as PortLike,
    new CryptoService(undefined, { fetch: fetchImpl }),
  );
  const client = new CryptoClient(channel.port2 as unknown as PortLike);
  return {
    client,
    close: () => {
      channel.port1.close();
      channel.port2.close();
    },
  };
}

describe('derivados en el worker de cripto (change 13)', () => {
  it('cifra, descarga y descifra; el enlace público usa su token sin cookies', async () => {
    let stored: Uint8Array<ArrayBuffer> = new Uint8Array();
    const seen: { url: string; init?: RequestInit }[] = [];
    const fake: typeof fetch = async (url, init) => {
      seen.push({ url: String(url), init });
      return new Response(new Blob([stored]).stream(), { status: 200 });
    };
    const { client, close } = connect(fake);
    try {
      const { nk } = await client.call('createNodeKey', {});
      const { cvk } = await client.call('createContentKey', {
        nk,
        versionId: VERSION,
        nodeId: NODE,
        epoch: 0,
        scope: 'own',
      });
      const { cipher } = await client.call('encryptDerivative', {
        cvk,
        blobId: BLOB,
        kind: 'thumb',
        image: WEBP,
      });
      expect(new TextDecoder('latin1').decode(cipher)).not.toContain('WEBP');
      stored = cipher as Uint8Array<ArrayBuffer>;
      const own = await client.call('fetchDerivative', {
        cvk,
        versionId: VERSION,
        blobId: BLOB,
        kind: 'thumb',
      });
      expect(own.mime).toBe('image/webp');
      expect(own.data).toEqual(WEBP);
      expect(seen[0]!.url).toBe(`/api/versions/${VERSION}/derivatives/thumb`);
      expect(seen[0]!.init?.credentials).toBe('same-origin');
      await client.call('fetchDerivative', {
        cvk,
        versionId: VERSION,
        blobId: BLOB,
        kind: 'thumb',
        source: { kind: 'link', linkId: LINK, token: 'tok' },
      });
      expect(seen[1]!.url).toBe(`/api/public/links/${LINK}/derivatives/${VERSION}/thumb`);
      expect(seen[1]!.init?.credentials).toBe('omit');
      expect((seen[1]!.init?.headers as Record<string, string>)['x-fd-link-token']).toBe('tok');
      // Pedido como vista previa: otra clave derivada, no descifra.
      await expect(
        client.call('fetchDerivative', { cvk, versionId: VERSION, blobId: BLOB, kind: 'preview' }),
      ).rejects.toBeTruthy();
      // B6: un cuerpo mayor que el tope se corta al leer aunque no declare content-length.
      stored = new Uint8Array(derivativeMaxCipher('thumb') + 1);
      await expect(
        client.call('fetchDerivative', { cvk, versionId: VERSION, blobId: BLOB, kind: 'thumb' }),
      ).rejects.toMatchObject({ code: 'too_large' });
      // Un PNG (o un SVG) no se acepta como derivado.
      await expect(
        client.call('encryptDerivative', {
          cvk,
          blobId: BLOB,
          kind: 'thumb',
          image: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
        }),
      ).rejects.toBeTruthy();
    } finally {
      close();
    }
  });
});

describe('lecturas con límites del servidor (change 14)', () => {
  it('un 429 con Retry-After se reintenta tras la espera; sin Retry-After, falla', async () => {
    let calls = 0;
    let withHeader = true;
    const fake: typeof fetch = async () => {
      calls++;
      if (calls === 1) {
        return new Response('{"error":"transfer_concurrency"}', {
          status: 429,
          headers: withHeader ? { 'retry-after': '1' } : {},
        });
      }
      return new Response(new Uint8Array(1), { status: 200 });
    };
    const { client, close } = connect(fake);
    try {
      const { nk } = await client.call('createNodeKey', {});
      const { cvk } = await client.call('createContentKey', {
        nk,
        versionId: VERSION,
        nodeId: NODE,
        epoch: 0,
        scope: 'own',
      });
      const t0 = Date.now();
      // Tras el reintento llega un cuerpo que no descifra: lo importante es que se reintentó.
      await expect(
        client.call('fetchDerivative', { cvk, versionId: VERSION, blobId: BLOB, kind: 'thumb' }),
      ).rejects.toBeTruthy();
      expect(calls).toBe(2);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
      calls = 0;
      withHeader = false;
      await expect(
        client.call('fetchDerivative', { cvk, versionId: VERSION, blobId: BLOB, kind: 'thumb' }),
      ).rejects.toMatchObject({ code: 'http_429' });
      expect(calls).toBe(1);
    } finally {
      close();
    }
  });
});

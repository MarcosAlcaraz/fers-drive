/**
 * Regresión (revisión del PR #20, M3; D-032): la caché de miniaturas y vistas previas se indexaba
 * por `currentVersionId` (dato del servidor). El servidor apuntaba un archivo PROPIO a la versión de
 * un archivo sellado (o recibido) ya visto, y se enseñaba la imagen ajena como la del propio. Es la
 * PoC del revisor con la expectativa invertida.
 */
import { describe, expect, it, vi } from 'vitest';

const unwrapCalls: { nk: string; versionId: string; nodeId: string }[] = [];
vi.mock('../crypto/instance', () => ({
  getCrypto: () => ({
    call: vi.fn(async (op: string, args: Record<string, unknown>) => {
      if (op === 'unwrapContentKey') {
        unwrapCalls.push(args as never);
        if (args.nk !== 'nk-sealed') throw new Error('decrypt failed');
        return { cvk: 'cvk-sealed' };
      }
      if (op === 'fetchDerivative') return { data: new Uint8Array([1]), mime: 'image/webp' };
      return {};
    }),
  }),
}));
vi.mock('./generate', () => ({
  generateDerivatives: vi.fn(),
  verifyDerivativeImage: vi.fn(async (data: Uint8Array, mime: string) => ({ data, mime })),
}));

import { ThumbnailService } from './thumbs';

describe('miniaturas por nodo y camino de claves', () => {
  it('un archivo propio apuntado a la versión de un sellado no enseña su vista previa', async () => {
    let n = 0;
    (globalThis.URL as unknown as { createObjectURL: () => string }).createObjectURL = () =>
      `blob:evil-${++n}`;
    const nodes = new Map<string, { id: string; keyEpoch: number; currentVersionId: string }>([
      ['sealed', { id: 'sealed', keyEpoch: 0, currentVersionId: 'V_s' }],
      ['mine', { id: 'mine', keyEpoch: 0, currentVersionId: 'V_mine' }],
    ]);
    const source = {
      nodes,
      key: async (id: string) => (id === 'sealed' ? 'nk-sealed' : 'nk-own'),
      currentVersion: async (id: string) => ({
        id: nodes.get(id)!.currentVersionId,
        blobId: 'b',
        wrappedCvk: 'AA',
        derivatives: ['preview'],
      }),
    };
    const thumbs = new ThumbnailService(source as never, {
      versionOf: (id) => nodes.get(id)?.currentVersionId ?? null,
      skipStore: { has: () => false, add: () => undefined, delete: () => undefined },
    });
    // El dueño abre el archivo recibido (sellado, elegido por el servidor).
    const evilUrl = await thumbs.load('sealed', 'preview');
    expect(evilUrl).toBe('blob:evil-1');
    // El servidor cambia la versión vigente del archivo PROPIO a la del sellado.
    nodes.get('mine')!.currentVersionId = 'V_s';
    unwrapCalls.length = 0;
    const shown = await thumbs.load('mine', 'preview');
    // No sale de la caché: se intenta abrir con la NK del propio (que no abre la CVK ajena).
    expect(shown).not.toBe(evilUrl);
    expect(shown).toBeNull();
    expect(unwrapCalls).toEqual([expect.objectContaining({ nk: 'nk-own', nodeId: 'mine' })]);
  });

  it('con otro camino de claves del mismo nodo tampoco se reutiliza', async () => {
    let n = 0;
    (globalThis.URL as unknown as { createObjectURL: () => string }).createObjectURL = () =>
      `blob:x-${++n}`;
    const nodes = new Map([['f', { id: 'f', keyEpoch: 0, currentVersionId: 'V' }]]);
    let path = '1';
    let nk = 'nk-sealed';
    const thumbs = new ThumbnailService(
      {
        nodes,
        key: async () => nk,
        currentVersion: async () => ({
          id: 'V',
          blobId: 'b',
          wrappedCvk: 'AA',
          derivatives: ['preview'],
        }),
      } as never,
      {
        versionOf: () => 'V',
        pathOf: () => path,
        skipStore: { has: () => false, add: () => undefined, delete: () => undefined },
      },
    );
    expect(await thumbs.load('f', 'preview')).toBe('blob:x-1');
    path = '2';
    nk = 'nk-own';
    expect(thumbs.peek('f', 'preview')).toBeUndefined();
    expect(await thumbs.load('f', 'preview')).toBeNull();
  });
});

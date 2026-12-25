import { describe, expect, it } from 'vitest';
import { LinkStore, type LinkNode } from './link-store';

const node = (id: string, parentId: string | null): LinkNode => ({
  id,
  parentId,
  type: 'folder',
  encMeta: '',
  wrappedKey: '',
  keyEpoch: 0,
  cipherBytes: 0,
  updatedAt: new Date(0).toISOString(),
  current: null,
});

describe('LinkStore frente a un servidor malicioso', () => {
  it('no abre nodos fuera del subárbol del enlace ni en ciclos', async () => {
    const s = new LinkStore('l', 'x');
    s.rootId = 'root';
    s.nodes.set('root', node('root', null));
    s.nodes.set('a', node('a', 'root'));
    // Ajeno al enlace y un ciclo que no pasa por la raíz.
    s.nodes.set('fuera', node('fuera', 'otro'));
    s.nodes.set('c1', node('c1', 'c2'));
    s.nodes.set('c2', node('c2', 'c1'));
    for (const id of ['fuera', 'c1', 'c2', 'inexistente']) {
      await expect(s.key(id)).rejects.toMatchObject({ code: 'no key path' });
    }
    expect(s.children('root').map((n) => n.id)).toEqual(['a']);
    // Sin versión vigente no hay descarga.
    await expect(s.currentVersion('a')).rejects.toBeDefined();
  });
});

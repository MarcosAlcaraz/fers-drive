import { describe, expect, it } from 'vitest';
import {
  decryptNodeMeta,
  generateIdentity,
  generateKey,
  openImportNodeKey,
  openImportReport,
  randomId,
  rekeySealedImport,
  rotateSubtree,
  sealImportNode,
  sealImportReport,
  sealNodeKeyForRequest,
  unwrapContentKey,
  unwrapNodeKey,
  wrapImportVersion,
} from '../src/index.js';

/** Importación del admin (change 17, §2.10): sellado hacia el admin y aceptación con NK nueva. */
describe('importación: sellado para el admin y aceptación', () => {
  async function admin() {
    const id = await generateIdentity();
    return { publicKey: id.encPublicKey, secretKey: id.encSecretKey, signSeed: id.signSeed };
  }

  it('solo el admin abre la NK, y solo con el nodo y la importación esperados', async () => {
    const a = await admin();
    const other = await admin();
    const nodeId = randomId();
    const importId = randomId();
    const nk = generateKey();
    const m = await sealImportNode(a.publicKey, {
      nodeId,
      importId,
      nk,
      meta: { name: 'foto.jpg' },
    });
    expect(await openImportNodeKey(a, m.wrappedKey, { nodeId, importId })).toEqual(nk);
    await expect(openImportNodeKey(other, m.wrappedKey, { nodeId, importId })).rejects.toThrow();
    await expect(
      openImportNodeKey(a, m.wrappedKey, { nodeId: randomId(), importId }),
    ).rejects.toMatchObject({ code: 'context_mismatch' });
    await expect(
      openImportNodeKey(a, m.wrappedKey, { nodeId, importId: randomId() }),
    ).rejects.toMatchObject({ code: 'context_mismatch' });
    // Separación de dominio: una NK sellada como «solicitud» no pasa por importación.
    const asRequest = await sealNodeKeyForRequest(a.publicKey, { nodeId, requestId: importId, nk });
    await expect(openImportNodeKey(a, asRequest, { nodeId, importId })).rejects.toMatchObject({
      code: 'context_mismatch',
    });
    expect((await decryptNodeMeta(nk, nodeId, m.encMeta)).name).toBe('foto.jpg');
  });

  it('aceptar cambia la NK, la envuelve el padre y re-envuelve la CVK', async () => {
    const a = await admin();
    const importId = randomId();
    const parentId = randomId();
    const parentNk = generateKey();
    const nodeId = randomId();
    const versionId = randomId();
    const nk = generateKey();
    const cvk = generateKey();
    const m = await sealImportNode(a.publicKey, { nodeId, importId, nk, meta: { name: 'a.txt' } });
    const v = await wrapImportVersion({
      nk,
      cvk,
      nodeId,
      versionId,
      blobId: randomId(),
      meta: { size: 3 },
    });
    const out = await rekeySealedImport({
      keys: a,
      importId,
      node: { id: nodeId, parentId, keyEpoch: 0, wrappedKey: m.wrappedKey, encMeta: m.encMeta },
      parentNk,
      versions: [{ id: versionId, wrappedCvk: v.wrappedCvk }],
    });
    expect(out.keyEpoch).toBe(1);
    expect(out.nk).not.toEqual(nk);
    const opened = await unwrapNodeKey(parentNk, out.wrappedKey, {
      childId: nodeId,
      parentId,
      epoch: 1,
    });
    expect(opened).toEqual(out.nk);
    expect((await decryptNodeMeta(out.nk, nodeId, out.encMeta)).name).toBe('a.txt');
    // La NK antigua (la que conoció el servidor) ya no abre nada nuevo.
    await expect(decryptNodeMeta(nk, nodeId, out.encMeta)).rejects.toThrow();
    const cvk2 = await unwrapContentKey(out.nk, out.versions[0]!.wrappedCvk, {
      versionId,
      nodeId,
      epoch: 1,
    });
    expect(cvk2).toEqual(cvk);
    // Con otra importación en el contexto, no se acepta.
    await expect(
      rekeySealedImport({
        keys: a,
        importId: randomId(),
        node: { id: nodeId, parentId, keyEpoch: 0, wrappedKey: m.wrappedKey, encMeta: m.encMeta },
        parentNk,
        versions: [],
      }),
    ).rejects.toMatchObject({ code: 'context_mismatch' });
  });

  it('el informe va sellado hacia el admin y ligado a la importación', async () => {
    const a = await admin();
    const importId = randomId();
    const report = { errors: [{ path: 'fotos/enlace', code: 'symlink' }], truncated: 2 };
    const sealed = await sealImportReport(a.publicKey, importId, report);
    expect(await openImportReport(a, importId, sealed)).toEqual(report);
    await expect(openImportReport(a, randomId(), sealed)).rejects.toMatchObject({
      code: 'context_mismatch',
    });
    // El claro (rutas) no aparece en el sobre.
    expect(Array.from(sealed, (b) => String.fromCharCode(b)).join('')).not.toContain(
      'fotos/enlace',
    );
  });

  it('una rotación con nodos importados sin aceptar se niega (no ofrece purgarlos)', async () => {
    const a = await admin();
    const parentId = randomId();
    const parentNk = generateKey();
    const rootId = randomId();
    const rootNk = generateKey();
    const { wrapNodeKey, encryptNodeMeta } = await import('../src/index.js');
    const childId = randomId();
    const importId = randomId();
    const child = await sealImportNode(a.publicKey, {
      nodeId: childId,
      importId,
      nk: generateKey(),
      meta: { name: 'x' },
    });
    await expect(
      rotateSubtree({
        rootId,
        parentId,
        parentNk,
        nodes: [
          {
            id: rootId,
            parentId,
            keyEpoch: 0,
            wrappedKey: await wrapNodeKey(parentNk, rootNk, {
              childId: rootId,
              parentId,
              epoch: 0,
            }),
            encMeta: await encryptNodeMeta(rootNk, rootId, { name: 'r' }),
          },
          {
            id: childId,
            parentId: rootId,
            keyEpoch: 0,
            wrappedKey: child.wrappedKey,
            encMeta: child.encMeta,
            wrapKind: 'sealed_import',
            wrapRef: importId,
          },
        ],
        versions: [],
        shares: [],
        signSeed: a.signSeed,
      }),
    ).rejects.toMatchObject({ code: 'import_pending' });
  });
});

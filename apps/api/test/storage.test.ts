import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StorageError } from '../src/storage/errors.js';
import { LocalBackend } from '../src/storage/local.js';
import { isWithin, objectRelPath } from '../src/storage/paths.js';
import { parseRange } from '../src/storage/range.js';

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of stream) parts.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(parts);
}

const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

describe('rutas de objetos', () => {
  it('derivan solo del UUID validado, con reparto en dos niveles', () => {
    const id = 'abcdef01-2345-4678-9abc-def012345678';
    expect(objectRelPath(id)).toBe(`objects/ab/cd/${id}`);
  });

  it.each([
    '../../etc/passwd',
    'ABCDEF01-2345-4678-9abc-def012345678',
    'abcdef01-2345-4678-9abc-def01234567/',
    'abcdef01/2345-4678-9abc-def012345678',
    '',
    'abcdef01-2345-4678-9abc-def012345678\0',
  ])('rechaza ids no válidos: %j', (id) => {
    expect(() => objectRelPath(id)).toThrow(StorageError);
  });

  it('isWithin respeta los límites de componente', () => {
    expect(isWithin('/srv/a', '/srv/a/b')).toBe(true);
    expect(isWithin('/srv/a', '/srv/a')).toBe(true);
    expect(isWithin('/srv/a', '/srv/ab')).toBe(false);
    expect(isWithin('/srv/a/b', '/srv/a')).toBe(false);
  });
});

describe('LocalBackend', () => {
  let root: string;
  let outside: string;
  let backend: LocalBackend;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'fd-local-'));
    outside = await mkdtemp(join(tmpdir(), 'fd-outside-'));
    backend = new LocalBackend(root);
    await backend.init();
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  async function put(id: string, data: Uint8Array) {
    const temp = await backend.createTemp();
    await backend.writeAt(temp, 0, data);
    await backend.commit(temp, id, data.byteLength);
  }

  it('escritura atómica: el objeto solo aparece tras commit, con permisos 0600/0700', async () => {
    const id = randomUUID();
    const temp = await backend.createTemp();
    await backend.writeAt(temp, 0, Buffer.from('hola '));
    await backend.writeAt(temp, 5, Buffer.from('mundo'));
    expect(await backend.tempSize(temp)).toBe(10);
    expect(await backend.stat(id)).toBeNull();
    await backend.commit(temp, id, 10);
    expect(await backend.stat(id)).toEqual({ size: 10 });
    const path = join(root, objectRelPath(id));
    expect(await readFile(path, 'utf8')).toBe('hola mundo');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(root, 'objects'))).mode & 0o777).toBe(0o700);
    expect((await stat(join(path, '..'))).mode & 0o777).toBe(0o700);
    // El temporal desaparece.
    expect(existsSync(join(root, 'tmp', `${temp}.part`))).toBe(false);
  });

  it('commit nunca sobrescribe un objeto existente', async () => {
    const id = randomUUID();
    await put(id, Buffer.from('original'));
    const temp = await backend.createTemp();
    await backend.writeAt(temp, 0, Buffer.from('intruso'));
    await expect(backend.commit(temp, id, 7)).rejects.toMatchObject({ code: 'exists' });
    expect(await readFile(join(root, objectRelPath(id)), 'utf8')).toBe('original');
  });

  it('verifica el sha256 de lo escrito y el tamaño máximo', async () => {
    const temp = await backend.createTemp();
    const data = Buffer.from('trozo cifrado');
    await expect(backend.writeAt(temp, 0, data, { sha256: sha(data) })).resolves.toEqual({
      bytes: data.length,
      sha256: sha(data),
    });
    await expect(backend.writeAt(temp, 0, data, { sha256: '00'.repeat(32) })).rejects.toMatchObject(
      { code: 'integrity' },
    );
    async function* chunks() {
      yield Buffer.alloc(10);
      yield Buffer.alloc(10);
    }
    await expect(backend.writeAt(temp, 0, chunks(), { maxBytes: 15 })).rejects.toMatchObject({
      code: 'too_large',
    });
  });

  it('limita offset + bytes al tamaño declarado antes de escribir y exige el tamaño en commit', async () => {
    const temp = await backend.createTemp();
    // Escribir más allá del tamaño declarado: rechazado sin tocar el disco.
    await expect(
      backend.writeAt(temp, 1_000_000_000, Buffer.from('x'), { limit: 100 }),
    ).rejects.toMatchObject({ code: 'too_large' });
    await expect(backend.writeAt(temp, 95, Buffer.alloc(10), { limit: 100 })).rejects.toMatchObject(
      { code: 'too_large' },
    );
    async function* stream() {
      yield Buffer.alloc(60);
      yield Buffer.alloc(60);
    }
    await expect(backend.writeAt(temp, 0, stream(), { limit: 100 })).rejects.toMatchObject({
      code: 'too_large',
    });
    expect(await backend.tempSize(temp)).toBe(60);
    // El commit exige exactamente el tamaño declarado.
    await expect(backend.commit(temp, randomUUID(), 100)).rejects.toMatchObject({
      code: 'integrity',
    });
    await backend.writeAt(temp, 60, Buffer.alloc(40), { limit: 100 });
    const id = randomUUID();
    await backend.commit(temp, id, 100);
    expect(await backend.stat(id)).toEqual({ size: 100 });
  });

  it('un temporal ya enlazado como objeto (nlink > 1) no vuelve a escribirse', async () => {
    const temp = await backend.createTemp();
    await backend.writeAt(temp, 0, Buffer.from('final'));
    const id = randomUUID();
    const tmpPath = join(root, 'tmp', `${temp}.part`);
    await mkdir(join(root, 'objects', id.slice(0, 2), id.slice(2, 4)), { recursive: true });
    // Simula un commit cuyo unlink del temporal falló: mismo inodo con dos nombres.
    await link(tmpPath, join(root, objectRelPath(id)));
    await expect(backend.writeAt(temp, 0, Buffer.from('ataque'))).rejects.toMatchObject({
      code: 'confinement',
    });
    expect(await readFile(join(root, objectRelPath(id)), 'utf8')).toBe('final');
  });

  it('el marcador se lee como mucho 4 KiB y solo si es un archivo normal', async () => {
    const fresh = await mkdtemp(join(tmpdir(), 'fd-marker-'));
    try {
      const probe = new LocalBackend(fresh);
      await mkdir(join(fresh, '.fers-drive-target'));
      expect(await probe.probeMarker()).toBeNull();
      // probeMarker no crea nada en la raíz.
      expect(existsSync(join(fresh, 'tmp'))).toBe(false);
      await rm(join(fresh, '.fers-drive-target'), { recursive: true });
      await writeFile(join(fresh, '.fers-drive-target'), `{"targetId":"${'a'.repeat(5000)}"}`);
      expect(await probe.probeMarker()).toBeNull();
    } finally {
      await rm(fresh, { recursive: true, force: true });
    }
  });

  it('lectura por rango y entera', async () => {
    const id = randomUUID();
    const data = Buffer.from('0123456789');
    await put(id, data);
    const all = await backend.openRead(id);
    expect(all.size).toBe(10);
    expect((await readAll(all.stream)).toString()).toBe('0123456789');
    const part = await backend.openRead(id, { start: 2, end: 5 });
    expect((await readAll(part.stream)).toString()).toBe('2345');
    await expect(backend.openRead(id, { start: 5, end: 10 })).rejects.toThrow(RangeError);
    await expect(backend.openRead(randomUUID())).rejects.toMatchObject({ code: 'not_found' });
  });

  it('no sigue un enlace simbólico en el lugar de un objeto', async () => {
    const id = randomUUID();
    await writeFile(join(outside, 'secreto'), 'fuera de la raíz');
    const dir = join(root, 'objects', id.slice(0, 2), id.slice(2, 4));
    await mkdir(dir, { recursive: true });
    await symlink(join(outside, 'secreto'), join(dir, id));
    await expect(backend.openRead(id)).rejects.toMatchObject({ code: 'confinement' });
    await expect(backend.stat(id)).rejects.toMatchObject({ code: 'confinement' });
    await expect(backend.remove(id)).rejects.toMatchObject({ code: 'confinement' });
    expect(await readFile(join(outside, 'secreto'), 'utf8')).toBe('fuera de la raíz');
  });

  it('no atraviesa un directorio intermedio que sea un enlace fuera de la raíz', async () => {
    const id = randomUUID();
    await mkdir(join(root, 'objects'), { recursive: true });
    await symlink(outside, join(root, 'objects', id.slice(0, 2)));
    const temp = await backend.createTemp();
    await backend.writeAt(temp, 0, Buffer.from('x'));
    await expect(backend.commit(temp, id, 1)).rejects.toMatchObject({ code: 'confinement' });
    await expect(backend.openRead(id)).rejects.toMatchObject({ code: 'confinement' });
    expect(existsSync(join(outside, id.slice(2, 4)))).toBe(false);
  });

  it('no escribe a través de un temporal sustituido por un enlace', async () => {
    const temp = await backend.createTemp();
    const path = join(root, 'tmp', `${temp}.part`);
    await rm(path);
    await writeFile(join(outside, 'victima'), 'intacto');
    await symlink(join(outside, 'victima'), path);
    await expect(backend.writeAt(temp, 0, Buffer.from('ataque'))).rejects.toMatchObject({
      code: 'confinement',
    });
    expect(await readFile(join(outside, 'victima'), 'utf8')).toBe('intacto');
  });

  it('rechaza ids de temporal y de objeto no válidos', async () => {
    await expect(backend.writeAt('../../x', 0, Buffer.from('x'))).rejects.toMatchObject({
      code: 'invalid_id',
    });
    const temp = await backend.createTemp();
    await expect(backend.commit(temp, '../evil', 0)).rejects.toMatchObject({
      code: 'invalid_id',
    });
  });

  it('borra objetos y copia (reflink o copia normal) con un id nuevo', async () => {
    const a = randomUUID();
    const b = randomUUID();
    await put(a, Buffer.from('contenido'));
    await backend.copy(a, b);
    expect(await readFile(join(root, objectRelPath(b)), 'utf8')).toBe('contenido');
    expect((await lstat(join(root, objectRelPath(b)))).mode & 0o777).toBe(0o600);
    expect(await backend.remove(a)).toBe(true);
    expect(await backend.remove(a)).toBe(false);
    expect(await backend.stat(a)).toBeNull();
    await expect(backend.copy(a, randomUUID())).rejects.toMatchObject({ code: 'not_found' });
  });

  it('barre temporales viejos salvo los activos', async () => {
    const old = await backend.createTemp();
    const kept = await backend.createTemp();
    const fresh = await backend.createTemp();
    const past = new Date(Date.now() - 2 * 86400_000);
    for (const t of [old, kept]) await utimes(join(root, 'tmp', `${t}.part`), past, past);
    await writeFile(join(root, 'tmp', 'ajeno.txt'), 'no es un temporal');
    expect(await backend.sweepTemps(86400_000, new Set([kept]))).toBe(1);
    expect(existsSync(join(root, 'tmp', `${old}.part`))).toBe(false);
    expect(existsSync(join(root, 'tmp', `${kept}.part`))).toBe(true);
    expect(existsSync(join(root, 'tmp', `${fresh}.part`))).toBe(true);
    expect(existsSync(join(root, 'tmp', 'ajeno.txt'))).toBe(true);
  });

  it('marcador del destino y espacio libre', async () => {
    expect(await backend.readMarker()).toBeNull();
    const id = randomUUID();
    await backend.writeMarker(id);
    expect(await backend.readMarker()).toBe(id);
    await expect(backend.writeMarker(randomUUID())).rejects.toMatchObject({ code: 'exists' });
    const space = await backend.space();
    expect(space.total).toBeGreaterThan(0);
    expect(space.free).toBeGreaterThanOrEqual(0);
  });

  it('init falla si la raíz no existe', async () => {
    await expect(new LocalBackend(join(root, 'no-existe')).init()).rejects.toMatchObject({
      code: 'unavailable',
    });
  });
});

describe('parseRange', () => {
  it.each([
    [undefined, 100, null],
    ['bytes=0-9', 100, { start: 0, end: 9 }],
    ['bytes=90-', 100, { start: 90, end: 99 }],
    ['bytes=90-200', 100, { start: 90, end: 99 }],
    ['bytes=-10', 100, { start: 90, end: 99 }],
    ['bytes=-200', 100, { start: 0, end: 99 }],
    ['bytes=99-99', 100, { start: 99, end: 99 }],
    ['bytes=100-', 100, 'unsatisfiable'],
    ['bytes=100-200', 100, 'unsatisfiable'],
    ['bytes=-0', 100, 'unsatisfiable'],
    ['bytes=0-0', 0, 'unsatisfiable'],
    ['bytes=5-2', 100, null],
    ['bytes=0-1,5-6', 100, null],
    ['items=0-1', 100, null],
    ['bytes=-', 100, null],
    ['bytes=abc', 100, null],
  ] as const)('%s sobre %d bytes', (header, size, expected) => {
    expect(parseRange(header, size)).toEqual(expected);
  });
});

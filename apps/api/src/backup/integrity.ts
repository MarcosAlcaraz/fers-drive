import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MIGRATIONS_FOLDER } from '../db/client.js';
import { OBJECT_ID_RE } from '../storage/paths.js';
import { readJournal } from './dump.js';
import type { Manifest } from './service.js';
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  MANIFEST_FILE,
  MANIFEST_MAC_FILE,
  OBJECT_INDEX_FILE,
} from './layout.js';

/**
 * Integridad del respaldo (revisión de seguridad del PR #8, B2/B3).
 *
 * El manifiesto lleva el SHA-256 de cada archivo del volcado (tablas e índice de objetos), así que
 * autenticarlo autentica todo el volcado. Se firma con HMAC-SHA256 con una clave derivada de
 * `FD_SERVER_SECRET` (HKDF-SHA256, etiqueta propia): quien escriba en el disco de respaldo sin ese
 * secreto no puede colar un volcado que `restore` cargue. Los blobs ya están autenticados por el
 * cifrado E2E del cliente (AEAD por trozo y compromiso de cabecera).
 */

const HKDF_INFO = 'fers-drive/backup-manifest/v1';
const TABLE_FILE_RE = /^[a-z0-9_]+\.copy\.gz$/;
const IDENT_RE = /^[a-z][a-z0-9_]{0,62}$/;

export class ManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestError';
  }
}

/** Clave HMAC del manifiesto derivada de `FD_SERVER_SECRET`. */
export function manifestKey(serverSecret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', serverSecret, Buffer.alloc(0), HKDF_INFO, 32));
}

export function macManifest(key: Buffer, bytes: Buffer): string {
  return createHmac('sha256', key).update(bytes).digest('hex');
}

export function checkMac(key: Buffer, bytes: Buffer, hex: string): boolean {
  const expected = Buffer.from(macManifest(key, bytes), 'hex');
  const got = Buffer.from(hex.trim(), 'hex');
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** Tablas que crean las `count` primeras migraciones de la app. */
export async function knownTables(count: number): Promise<Set<string>> {
  const journal = await readJournal();
  const out = new Set<string>();
  for (const e of journal.entries.slice(0, count)) {
    const text = await readFile(join(MIGRATIONS_FOLDER, `${e.tag}.sql`), 'utf8');
    for (const m of text.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?"([a-z0-9_]+)"/g)) {
      out.add(m[1]!);
    }
  }
  return out;
}

/**
 * Forma del manifiesto: formato, nombre igual al directorio, archivos de tabla `<tabla>.copy.gz`
 * de tablas que conocen las migraciones de ese nivel, identificadores simples, índice de objetos
 * con nombre fijo e ids de objeto válidos.
 */
export async function validateManifest(m: Manifest, dirName: string): Promise<void> {
  const fail = (why: string): never => {
    throw new ManifestError(`invalid manifest: ${why}`);
  };
  if (m.format !== BACKUP_FORMAT || m.formatVersion !== BACKUP_FORMAT_VERSION) {
    fail('unsupported format');
  }
  if (m.name !== dirName) fail('name does not match its directory');
  if (!Number.isInteger(m.migrations?.count) || m.migrations.count < 0) fail('migrations');
  if (!Array.isArray(m.tables) || !Array.isArray(m.sequences)) fail('tables');
  if (m.migrations.count > (await readJournal()).entries.length) {
    fail('this backup was made by a newer version of the app');
  }
  const known = await knownTables(m.migrations.count);
  const seen = new Set<string>();
  for (const t of m.tables) {
    if (typeof t.name !== 'string' || !IDENT_RE.test(t.name) || !known.has(t.name)) {
      fail(`unknown table ${String(t.name)}`);
    }
    if (seen.has(t.name)) fail(`duplicate table ${t.name}`);
    seen.add(t.name);
    if (t.file !== `${t.name}.copy.gz` || !TABLE_FILE_RE.test(t.file)) fail(`file of ${t.name}`);
    if (
      !Array.isArray(t.columns) ||
      t.columns.some((c) => typeof c !== 'string' || !IDENT_RE.test(c))
    ) {
      fail(`columns of ${t.name}`);
    }
    if (!Number.isSafeInteger(t.rows) || !Number.isSafeInteger(t.bytes)) fail(`sizes of ${t.name}`);
    if (typeof t.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(t.sha256)) fail(`hash of ${t.name}`);
  }
  for (const s of m.sequences) {
    if (typeof s.name !== 'string' || !IDENT_RE.test(s.name)) fail('sequence name');
    if (s.value !== null && !/^-?\d{1,19}$/.test(String(s.value))) fail('sequence value');
  }
  if (m.objects?.file !== OBJECT_INDEX_FILE) fail('object index file');
  if (!/^[0-9a-f]{64}$/.test(String(m.objects.sha256))) fail('object index hash');
  if (!Array.isArray(m.objects.missing) || m.objects.missing.some((id) => !OBJECT_ID_RE.test(id))) {
    fail('missing objects');
  }
  for (const t of m.storageTargets ?? []) {
    if (!OBJECT_ID_RE.test(String(t.id))) fail('storage target id');
  }
}

export type MacMode = { key: Buffer } | { skipMac: true };

/**
 * Lee, autentica (salvo `skipMac`, solo para emergencias) y valida el manifiesto de un volcado.
 * Sin firma o con una firma que no coincide, falla antes de leer nada más.
 */
export async function loadManifest(
  dumpDir: string,
  dirName: string,
  mac: MacMode,
): Promise<Manifest> {
  let bytes: Buffer;
  try {
    bytes = await readFile(join(dumpDir, MANIFEST_FILE));
  } catch {
    throw new ManifestError('manifest unreadable');
  }
  if ('key' in mac) {
    let sig: string;
    try {
      sig = await readFile(join(dumpDir, MANIFEST_MAC_FILE), 'utf8');
    } catch {
      throw new ManifestError('manifest signature missing');
    }
    if (!checkMac(mac.key, bytes, sig)) {
      throw new ManifestError(
        'manifest signature mismatch (wrong FD_SERVER_SECRET or tampered backup)',
      );
    }
  }
  let parsed: Manifest;
  try {
    parsed = JSON.parse(bytes.toString('utf8')) as Manifest;
  } catch {
    throw new ManifestError('manifest unreadable');
  }
  await validateManifest(parsed, dirName);
  return parsed;
}

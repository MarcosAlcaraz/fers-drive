/**
 * CLI de administración de Fer's Drive.
 *
 *   create-admin <usuario>      Crea el admin inicial en `pending_setup` e imprime el enlace de
 *                               configuración (FD_PUBLIC_URL). El admin termina su alta en el
 *                               navegador, donde se generan sus claves y su TOTP obligatorio.
 *   reset-admin-totp <usuario>  Quita el TOTP del admin y revoca sus sesiones. Tras iniciar sesión
 *                               con su contraseña, el panel de admin queda bloqueado hasta que
 *                               vuelva a activar el TOTP.
 *
 *   backup now                  Respalda ahora a todos los destinos de respaldo activos (espera a
 *                               que termine; falla si ya hay un respaldo en curso).
 *   backup verify [--from <dir>] [--at <fecha>] [--all] [--deep]
 *                               Comprueba checksums del volcado y que existan sus blobs (con
 *                               --deep, también su SHA-256). Sin --from, los destinos activos.
 *   restore --from <dir> [--at <fecha>] [--map <idDestino>=<ruta>]… [--allow-missing]
 *           [--insecure-skip-hmac]
 *                               Restaura un respaldo en una BD vacía y sus blobs en los destinos de
 *                               almacenamiento (con la app parada). <fecha>: nombre del volcado,
 *                               AAAA-MM-DD o instante ISO; por defecto, el último.
 *
 *   backup destination list|add|enable|disable|remove …
 *   backup config show|set …    Configuran los respaldos sin la web (change 09), con la misma
 *                               validación y auditoría (`actor: cli`) que el panel. Ver
 *                               backup/cli-admin.ts.
 *
 *   access-mode show|open|admin-only [--message-es <texto>] [--message-en <texto>]
 *                               Modo «solo admin» (change 15): cierra la instancia a quien no es
 *                               admin (login, registro, sesiones, enlaces públicos) con un mensaje.
 *                               La app en marcha lo aplica en como mucho 10 s.
 *   locks clear [--user <usuario> | --all]
 *                               Quita los bloqueos por intentos fallidos (todos o los de una
 *                               cuenta); con `--all`, también todos los límites de ritmo (por IP,
 *                               por enlace…). La app en marcha lo aplica en como mucho 10 s.
 *
 * Nunca genera ni ve claves de usuario. Solo necesita FD_DATABASE_URL, FD_SERVER_SECRET,
 * FD_TOTP_ENC_KEY y, para los enlaces, FD_PUBLIC_URL.
 */
import { usernameSchema } from '@fers-drive/shared';
import { and, eq, sql } from 'drizzle-orm';
import { AdminExistsError, UsernameTakenError, createPendingAdmin, linkUrl } from './accounts.js';
import { ConfigError, loadConfig } from './config.js';
import { type DbHandle, createDb, runMigrations } from './db/client.js';
import { auditLog, backupDestinations, sessions, users } from './db/schema.js';
import {
  BACKUP_ADMIN_USAGE,
  isBackupAdminCommand,
  runBackupAdminCommand,
} from './backup/cli-admin.js';
import { RestoreError, restoreBackup } from './backup/restore.js';
import { manifestKey } from './backup/integrity.js';
import { BackupError, BackupService, verifyRoot } from './backup/service.js';
import { createSettingsStore } from './settings.js';
import { AccessModeStore } from './access-mode.js';
import { LOCKS_CLEAR_SETTING_KEY } from './auth/context.js';
import { StorageService } from './storage/service.js';

const USAGE = `Uso:
  create-admin <usuario>
  reset-admin-totp <usuario>
  access-mode show|open|admin-only [--message-es <texto>] [--message-en <texto>]
  locks clear [--user <usuario> | --all]
  backup now
  backup verify [--from <dir>] [--at <fecha>] [--all] [--deep]
${BACKUP_ADMIN_USAGE}
  restore --from <dir> [--at <fecha>] [--map <idDestino>=<ruta>]... [--allow-missing] [--insecure-skip-hmac]`;

async function accessModeMain(args: string[]): Promise<number> {
  const [action, ...rest] = args;
  const flags = parseFlags(rest, ['--message-es', '--message-en'], []);
  if (!action || !['show', 'open', 'admin-only'].includes(action) || !flags) {
    console.error(USAGE);
    return 2;
  }
  const config = loadConfig();
  const { db, close } = createDb(config.databaseUrl, { max: 1 });
  try {
    await runMigrations({ url: config.databaseUrl });
    const store = new AccessModeStore(createSettingsStore(db));
    let state = await store.load();
    if (action !== 'show') {
      const es = flags.values.get('--message-es')?.at(-1)?.trim().slice(0, 500) ?? '';
      const en = flags.values.get('--message-en')?.at(-1)?.trim().slice(0, 500) ?? '';
      const mode = action === 'open' ? 'open' : 'admin_only';
      state = await store.set(mode, es || en ? { es, en } : null);
      await db
        .insert(auditLog)
        .values({ event: 'access_mode_changed', details: { mode, actor: 'cli' } });
    }
    console.log(
      state.mode === 'admin_only'
        ? 'Modo: solo admin (los demás no pueden entrar ni registrarse).'
        : 'Modo: abierto.',
    );
    if (state.since) console.log(`Desde: ${state.since}`);
    if (state.message) console.log(`Mensaje: ${state.message.es} / ${state.message.en}`);
    return 0;
  } finally {
    await close();
  }
}

/**
 * Quita bloqueos por intentos fallidos (change 15, M3). Los bloqueos viven en la memoria del
 * proceso de la app; la CLI sube una generación en `instance_settings` que la app lee en su bucle
 * de refresco (≤ 10 s). Sirve aunque nadie pueda entrar al panel.
 */
async function locksMain(args: string[]): Promise<number> {
  const [action, ...rest] = args;
  const flags = parseFlags(rest, ['--user'], ['--all']);
  const rawUser = flags?.values.get('--user')?.at(-1);
  const user = rawUser === undefined ? null : usernameSchema.safeParse(rawUser);
  const all = flags?.flags.has('--all') ?? false;
  if (action !== 'clear' || !flags || (user !== null && !user.success) || (all && user !== null)) {
    console.error(USAGE);
    return 2;
  }
  const username = user?.success ? user.data : null;
  const config = loadConfig();
  const { db, close } = createDb(config.databaseUrl, { max: 1 });
  try {
    await runMigrations({ url: config.databaseUrl });
    const settings = createSettingsStore(db);
    const prev = (await settings.get(LOCKS_CLEAR_SETTING_KEY)) as { generation?: unknown } | null;
    const generation = (typeof prev?.generation === 'number' ? prev.generation : 0) + 1;
    await settings.set(LOCKS_CLEAR_SETTING_KEY, {
      generation,
      username,
      all,
      at: new Date().toISOString(),
    });
    console.log(
      username
        ? `Pedido: quitar los bloqueos de «${username}». La app lo aplica en 10 s como mucho.`
        : all
          ? 'Pedido: quitar todos los bloqueos y límites de ritmo. La app lo aplica en 10 s como mucho.'
          : 'Pedido: quitar todos los bloqueos por intentos fallidos. La app lo aplica en 10 s como mucho.',
    );
    return 0;
  } finally {
    await close();
  }
}

/** Opciones `--clave valor` y banderas `--clave`; `--map` puede repetirse. */
function parseFlags(
  args: string[],
  valued: string[],
  flags: string[],
): { values: Map<string, string[]>; flags: Set<string> } | null {
  const values = new Map<string, string[]>();
  const set = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (valued.includes(a)) {
      const v = args[++i];
      if (v === undefined) return null;
      values.set(a, [...(values.get(a) ?? []), v]);
    } else if (flags.includes(a)) set.add(a);
    else return null;
  }
  return { values, flags: set };
}

async function main(argv: string[]): Promise<number> {
  if (argv[0] === 'backup' || argv[0] === 'restore') return backupMain(argv);
  if (argv[0] === 'access-mode') return accessModeMain(argv.slice(1));
  if (argv[0] === 'locks') return locksMain(argv.slice(1));
  const [command, rawUsername] = argv;
  if (!command || !rawUsername || !['create-admin', 'reset-admin-totp'].includes(command)) {
    console.error(USAGE);
    return 2;
  }
  const parsed = usernameSchema.safeParse(rawUsername);
  if (!parsed.success) {
    console.error('Nombre de usuario inválido: 3–32 caracteres a-z, 0-9, «.», «_» o «-».');
    return 2;
  }
  const username = parsed.data;
  const config = loadConfig();
  const { db, close } = createDb(config.databaseUrl, { max: 1 });
  try {
    await runMigrations({ url: config.databaseUrl });
    if (command === 'create-admin') {
      try {
        const { userId, token, expiresAt } = await createPendingAdmin(db, username);
        await db.insert(auditLog).values({ event: 'admin_created', targetUserId: userId });
        const base = config.publicUrl ?? `http://localhost:${config.port}`;
        if (!config.publicUrl) {
          console.error('Aviso: FD_PUBLIC_URL no está definida; el enlace usa ' + base);
        }
        console.log(`Admin «${username}» creado (pendiente de configurar).`);
        console.log(`Enlace de configuración (un solo uso, caduca ${expiresAt.toISOString()}):`);
        console.log(linkUrl(base, 'setup', token));
        return 0;
      } catch (error) {
        if (error instanceof AdminExistsError) {
          console.error('Ya existe un admin. Usa reset-admin-totp si perdiste su TOTP.');
          return 1;
        }
        if (error instanceof UsernameTakenError) {
          console.error('Ese nombre de usuario ya existe.');
          return 1;
        }
        throw error;
      }
    }
    // reset-admin-totp
    const rows = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.username, username), eq(users.role, 'admin')))
      .limit(1);
    const admin = rows[0];
    if (!admin) {
      console.error('No existe un admin con ese nombre.');
      return 1;
    }
    await db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({
          totpSecretEnc: null,
          totpEnabled: false,
          totpPendingEnc: null,
          totpLastStep: null,
          securityEpoch: sql`${users.securityEpoch} + 1`,
        })
        .where(eq(users.id, admin.id));
      await tx.delete(sessions).where(eq(sessions.userId, admin.id));
      await tx.insert(auditLog).values({ event: 'admin_totp_reset', targetUserId: admin.id });
    });
    console.log(
      `TOTP de «${username}» eliminado y sesiones revocadas. Al iniciar sesión se le pedirá configurarlo de nuevo.`,
    );
    return 0;
  } finally {
    await close();
  }
}

const cliLog = {
  info: (obj: unknown, msg?: string) =>
    console.error(JSON.stringify({ level: 30, ...(obj as object), msg })),
  warn: (obj: unknown, msg?: string) =>
    console.error(JSON.stringify({ level: 40, ...(obj as object), msg })),
  error: (obj: unknown, msg?: string) =>
    console.error(JSON.stringify({ level: 50, ...(obj as object), msg })),
};

/** Servicios de almacenamiento y respaldo para la CLI (sin programador ni servidor HTTP). */
async function makeBackupService(
  handle: DbHandle,
  config: ReturnType<typeof loadConfig>,
): Promise<BackupService> {
  const settings = createSettingsStore(handle.db);
  const storage = new StorageService({
    db: handle.db,
    settings,
    denyPaths: config.storageDenyPaths,
    disksRoot: config.pool?.disksRoot ?? null,
    policyDefaults: config.storagePolicy,
    defaults: {
      root: config.storageRoot,
      maxBytes: config.storageMaxBytes,
      minFreeBytes: config.storageMinFreeBytes,
    },
    log: cliLog,
  });
  await storage.init();
  return new BackupService({
    serverSecret: config.serverSecret,
    db: handle.db,
    sql: handle.sql,
    settings,
    storage,
    log: cliLog,
  });
}

async function backupAdminMain(argv: string[]): Promise<number> {
  const config = loadConfig();
  const handle = createDb(config.databaseUrl, { max: 2 });
  try {
    await runMigrations(handle);
    const backups = await makeBackupService(handle, config);
    return await runBackupAdminCommand(argv, {
      backups,
      db: handle.db,
      out: (line) => console.log(line),
      err: (line) => console.error(line),
    });
  } finally {
    await handle.close();
  }
}

async function backupMain(argv: string[]): Promise<number> {
  if (isBackupAdminCommand(argv)) return backupAdminMain(argv);
  const [command, sub, ...rest] = argv;
  const isNow = command === 'backup' && sub === 'now';
  const isVerify = command === 'backup' && sub === 'verify';
  const isRestore = command === 'restore';
  const args = isRestore ? [sub, ...rest].filter((a): a is string => a !== undefined) : rest;
  const parsed = isNow
    ? parseFlags(args, [], [])
    : isVerify
      ? parseFlags(args, ['--from', '--at'], ['--all', '--deep'])
      : isRestore
        ? parseFlags(args, ['--from', '--at', '--map'], ['--allow-missing', '--insecure-skip-hmac'])
        : null;
  if (!parsed || (isRestore && !parsed.values.get('--from'))) {
    console.error(USAGE);
    return 2;
  }
  const one = (k: string) => parsed.values.get(k)?.at(-1);
  const config = loadConfig();
  // Varias conexiones: bloqueo de sesión + transacción del volcado + consultas.
  const handle = createDb(config.databaseUrl, { max: 4 });
  try {
    if (isRestore) {
      const map = new Map<string, string>();
      for (const m of parsed.values.get('--map') ?? []) {
        const eqAt = m.indexOf('=');
        if (eqAt <= 0) {
          console.error('--map espera <idDestino>=<ruta>');
          return 2;
        }
        map.set(m.slice(0, eqAt), m.slice(eqAt + 1));
      }
      if (parsed.flags.has('--insecure-skip-hmac')) {
        console.error(
          'AVISO: --insecure-skip-hmac restaura SIN comprobar la firma del respaldo. Úsalo solo si ' +
            'perdiste FD_SERVER_SECRET y confías en el disco de respaldo; quedará en la auditoría.',
        );
      }
      try {
        const report = await restoreBackup({
          handle,
          from: one('--from')!,
          at: one('--at'),
          map,
          allowMissing: parsed.flags.has('--allow-missing'),
          serverSecret: config.serverSecret,
          insecureSkipHmac: parsed.flags.has('--insecure-skip-hmac'),
          denyPaths: config.storageDenyPaths,
          disksRoot: config.pool?.disksRoot ?? null,
          log: (msg) => console.log(msg),
        });
        console.log(
          `Restaurado ${report.dump}: ${report.tables} tablas, ${report.rows} filas, ` +
            `${report.objectsRestored} blobs copiados (${report.objectsPresent} ya estaban), ` +
            `${report.verified} versiones verificadas.`,
        );
        if (report.missing.length > 0) {
          console.log(`Aviso: ${report.missing.length} versiones sin blob (--allow-missing).`);
        }
        console.log(
          'Recuerda: usa los mismos FD_SERVER_SECRET y FD_TOTP_ENC_KEY que la instancia original.',
        );
        return 0;
      } catch (error) {
        if (error instanceof RestoreError) {
          console.error(`No se pudo restaurar: ${error.message}`);
          return 1;
        }
        throw error;
      }
    }
    await runMigrations(handle);
    if (isVerify) {
      const roots = one('--from')
        ? [one('--from')!]
        : (
            await handle.db
              .select({ rootPath: backupDestinations.rootPath })
              .from(backupDestinations)
              .where(eq(backupDestinations.enabled, true))
          ).map((d) => d.rootPath);
      if (roots.length === 0) {
        console.error('No hay destinos de respaldo activos; usa --from <dir>.');
        return 1;
      }
      let ok = true;
      for (const root of roots) {
        try {
          const reports = await verifyRoot(root, {
            at: one('--at'),
            all: parsed.flags.has('--all'),
            deep: parsed.flags.has('--deep'),
            mac: { key: manifestKey(config.serverSecret) },
          });
          if (reports.length === 0) {
            console.log(`${root}: sin respaldos.`);
            ok = false;
          }
          for (const r of reports) {
            console.log(
              `${root} ${r.dump}: ${r.ok ? 'OK' : 'CON PROBLEMAS'} (${r.objects} blobs` +
                `${parsed.flags.has('--deep') ? `, ${r.hashed} con SHA-256 comprobado` : ''})`,
            );
            for (const p of r.problems.slice(0, 20)) console.log(`  - ${p}`);
            if (r.problems.length > 20) console.log(`  … y ${r.problems.length - 20} más`);
            ok &&= r.ok;
          }
        } catch (error) {
          console.log(`${root}: no disponible (${(error as Error).message}).`);
          ok = false;
        }
      }
      return ok ? 0 : 1;
    }
    // backup now
    const backups = await makeBackupService(handle, config);
    try {
      const run = await backups.begin('cli');
      await handle.db
        .insert(auditLog)
        .values({ event: 'backup_started', details: { trigger: 'cli', actor: 'cli' } });
      const results = await run.done;
      for (const r of results) {
        console.log(
          `${r.destinationId}: ${r.status}${r.error ? ` (${r.error})` : ''} · volcado ${r.dumpName ?? '—'} · ` +
            `${r.objectsCopied}/${r.objectsTotal} blobs copiados · ${r.objectsRemoved} retirados · ` +
            `${r.dumpsRemoved} volcados caducados${r.missingObjects ? ` · ${r.missingObjects} sin origen` : ''}`,
        );
      }
      return results.every((r) => r.status !== 'failed') ? 0 : 1;
    } catch (error) {
      if (error instanceof BackupError && error.code === 'busy') {
        console.error('Ya hay un respaldo en curso.');
        return 1;
      }
      if (error instanceof BackupError && error.code === 'no_destination') {
        console.error(
          'No hay destinos de respaldo activos (añádelos con «backup destination add» o en el panel).',
        );
        return 1;
      }
      throw error;
    }
  } finally {
    await handle.close();
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    if (error instanceof ConfigError) console.error(error.message);
    else console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);

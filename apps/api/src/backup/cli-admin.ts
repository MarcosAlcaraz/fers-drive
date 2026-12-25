/**
 * Configuración de respaldos desde la CLI (change 09): lo mismo que el panel de admin
 * (`/api/admin/backups/*`) para un operador con acceso al servidor y sin sesión web. Reutiliza
 * `BackupService` (validación de la raíz, marcador, `backupConfigSchema`) y los esquemas de
 * petición del panel; cada cambio queda en la auditoría con el mismo evento que su endpoint y
 * `details.actor = 'cli'` (sin `actor_id`: no hay usuario detrás).
 *
 *   backup destination list [--json]
 *   backup destination add <nombre> <ruta>
 *   backup destination enable|disable <id>
 *   backup destination remove <id>
 *   backup config show [--json]
 *   backup config set [--daily HH:MM | --interval <horas> | --manual] [--timezone <tz>]
 *                     [--db-retention-days <n>] [--min-free-bytes <n>] [--max-bytes-per-second <n>]
 *                     [--concurrency <n>] [--verify-copies on|off] [--object-timeout-seconds <n>]
 *                     [--run-timeout-minutes <n>]
 */
import {
  type BackupConfig,
  backupConfigSchema,
  createBackupDestinationRequestSchema,
  uuidSchema,
} from '@fers-drive/shared';
import type { AuditEvent } from '../auth/context.js';
import type { Database } from '../db/client.js';
import { auditLog } from '../db/schema.js';
import { StorageError } from '../storage/errors.js';
import type { BackupService } from './service.js';

export const BACKUP_ADMIN_USAGE = `  backup destination list [--json]
  backup destination add <nombre> <ruta>
  backup destination enable|disable <id>
  backup destination remove <id>
  backup config show [--json]
  backup config set [--daily HH:MM | --interval <horas> | --manual] [--timezone <tz>]
                    [--db-retention-days <n>] [--min-free-bytes <n>] [--max-bytes-per-second <n>]
                    [--concurrency <n>] [--verify-copies on|off] [--object-timeout-seconds <n>]
                    [--run-timeout-minutes <n>]`;

export interface BackupAdminDeps {
  backups: BackupService;
  db: Database;
  out: (line: string) => void;
  err: (line: string) => void;
}

/** ¿Es un subcomando de configuración de respaldos (`backup destination|config …`)? */
export function isBackupAdminCommand(argv: string[]): boolean {
  return argv[0] === 'backup' && (argv[1] === 'destination' || argv[1] === 'config');
}

async function audit(
  db: Database,
  event: AuditEvent,
  details: Record<string, string | number | boolean>,
): Promise<void> {
  await db
    .insert(auditLog)
    .values({ event, actorId: null, targetUserId: null, details: { actor: 'cli', ...details } });
}

const CONFIG_INT_FLAGS = {
  '--db-retention-days': 'dbRetentionDays',
  '--min-free-bytes': 'minFreeBytes',
  '--max-bytes-per-second': 'maxBytesPerSecond',
  '--concurrency': 'concurrency',
  '--object-timeout-seconds': 'objectTimeoutSeconds',
  '--run-timeout-minutes': 'runTimeoutMinutes',
} as const satisfies Record<string, keyof BackupConfig>;

const CONFIG_VALUED = [
  '--daily',
  '--interval',
  '--timezone',
  '--verify-copies',
  ...Object.keys(CONFIG_INT_FLAGS),
];

class UsageError extends Error {}

/**
 * Aplica las opciones de `backup config set` sobre la configuración actual. No valida rangos: eso
 * lo hace `backupConfigSchema` (el mismo esquema que el endpoint del panel).
 */
export function applyConfigFlags(current: BackupConfig, args: string[]): Record<string, unknown> {
  const next: Record<string, unknown> = { ...current };
  let schedules = 0;
  let changes = 0;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === '--manual') {
      next.schedule = { mode: 'manual' };
      schedules++;
      changes++;
      continue;
    }
    if (!CONFIG_VALUED.includes(flag)) throw new UsageError(`opción desconocida: ${flag}`);
    const value = args[++i];
    if (value === undefined) throw new UsageError(`${flag} necesita un valor`);
    changes++;
    if (flag === '--daily') {
      next.schedule = { mode: 'daily', time: value };
      schedules++;
    } else if (flag === '--interval') {
      next.schedule = { mode: 'interval', hours: parseInteger(flag, value) };
      schedules++;
    } else if (flag === '--timezone') {
      next.timezone = value;
    } else if (flag === '--verify-copies') {
      if (value !== 'on' && value !== 'off')
        throw new UsageError('--verify-copies espera on u off');
      next.verifyCopies = value === 'on';
    } else {
      next[CONFIG_INT_FLAGS[flag as keyof typeof CONFIG_INT_FLAGS]] = parseInteger(flag, value);
    }
  }
  if (changes === 0) throw new UsageError('indica al menos una opción');
  if (schedules > 1) throw new UsageError('usa solo una de --daily, --interval o --manual');
  return next;
}

function parseInteger(flag: string, value: string): number {
  if (!/^\d{1,16}$/.test(value)) throw new UsageError(`${flag} espera un entero ≥ 0`);
  return Number(value);
}

function describeSchedule(c: BackupConfig): string {
  switch (c.schedule.mode) {
    case 'manual':
      return 'manual';
    case 'daily':
      return `diario a las ${c.schedule.time} (${c.timezone})`;
    case 'interval':
      return `cada ${c.schedule.hours} h`;
  }
}

export async function runBackupAdminCommand(
  argv: string[],
  deps: BackupAdminDeps,
): Promise<number> {
  const { backups, db, out, err } = deps;
  const [, group, sub, ...rest] = argv;
  const usage = () => {
    err(`Uso:\n${BACKUP_ADMIN_USAGE}`);
    return 2;
  };
  const onlyJson = (args: string[]) =>
    args.length === 0 ? false : args.length === 1 && args[0] === '--json' ? true : null;

  try {
    if (group === 'destination') {
      if (sub === 'list') {
        const json = onlyJson(rest);
        if (json === null) return usage();
        const { destinations } = await backups.status();
        if (json) {
          out(JSON.stringify(destinations, null, 2));
          return 0;
        }
        if (destinations.length === 0) {
          out('No hay destinos de respaldo.');
          return 0;
        }
        for (const d of destinations) {
          out(
            `${d.id}  ${d.enabled ? 'activo  ' : 'inactivo'}  ${d.name}  ${d.rootPath}  ` +
              `último correcto: ${d.lastSuccessAt ?? 'nunca'}`,
          );
        }
        return 0;
      }
      if (sub === 'add') {
        if (rest.length !== 2) return usage();
        const parsed = createBackupDestinationRequestSchema.safeParse({
          name: rest[0],
          rootPath: rest[1],
        });
        if (!parsed.success) {
          err('Nombre (1–64 caracteres) o ruta inválidos.');
          return 2;
        }
        const row = await backups.createDestination(parsed.data);
        await audit(db, 'backup_destination_created', { destinationId: row.id });
        out(`Destino «${row.name}» creado: ${row.id} (${row.rootPath}).`);
        return 0;
      }
      if (sub === 'enable' || sub === 'disable' || sub === 'remove') {
        if (rest.length !== 1) return usage();
        const id = uuidSchema.safeParse(rest[0]);
        if (!id.success) {
          err('Id de destino inválido (usa «backup destination list»).');
          return 2;
        }
        if (sub === 'remove') {
          if (!(await backups.deleteDestination(id.data))) {
            err('No existe ese destino.');
            return 1;
          }
          await audit(db, 'backup_destination_deleted', { destinationId: id.data });
          out('Destino quitado (los respaldos ya hechos siguen en el disco).');
          return 0;
        }
        const row = await backups.updateDestination(id.data, { enabled: sub === 'enable' });
        if (!row) {
          err('No existe ese destino.');
          return 1;
        }
        await audit(db, 'backup_destination_updated', {
          destinationId: row.id,
          enabled: row.enabled,
        });
        out(`Destino «${row.name}» ${row.enabled ? 'activado' : 'desactivado'}.`);
        return 0;
      }
      return usage();
    }

    if (group === 'config') {
      if (sub === 'show') {
        const json = onlyJson(rest);
        if (json === null) return usage();
        const status = await backups.status();
        if (json) {
          out(JSON.stringify({ config: status.config, nextRunAt: status.nextRunAt }, null, 2));
          return 0;
        }
        const c = status.config;
        out(`Frecuencia: ${describeSchedule(c)}`);
        out(`Zona horaria: ${c.timezone}`);
        out(`Retención de la BD: ${c.dbRetentionDays} días`);
        out(`Espacio libre mínimo: ${c.minFreeBytes} bytes`);
        out(
          `Velocidad máxima: ${c.maxBytesPerSecond === 0 ? 'sin límite' : `${c.maxBytesPerSecond} B/s`}`,
        );
        out(`Copias en paralelo: ${c.concurrency}`);
        out(`Verificar copias: ${c.verifyCopies ? 'sí' : 'no'}`);
        out(
          `Tope por archivo: ${c.objectTimeoutSeconds} s · por respaldo: ${c.runTimeoutMinutes} min`,
        );
        out(`Próximo respaldo: ${status.nextRunAt ?? '— (manual o sin destinos activos)'}`);
        if (status.alerts.length > 0) out(`Alertas: ${status.alerts.join(', ')}`);
        return 0;
      }
      if (sub === 'set') {
        const candidate = applyConfigFlags(await backups.getConfig(), rest);
        const parsed = backupConfigSchema.safeParse(candidate);
        if (!parsed.success) {
          const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '—'))];
          err(`Configuración inválida: ${fields.join(', ')}.`);
          return 2;
        }
        const config = await backups.setConfig(parsed.data);
        await audit(db, 'backup_config_updated', {
          mode: config.schedule.mode,
          dbRetentionDays: config.dbRetentionDays,
        });
        out(
          `Configuración guardada: ${describeSchedule(config)}, retención de la BD ` +
            `${config.dbRetentionDays} días.`,
        );
        return 0;
      }
      return usage();
    }
    return usage();
  } catch (error) {
    if (error instanceof UsageError) {
      err(`${error.message}\nUso:\n${BACKUP_ADMIN_USAGE}`);
      return 2;
    }
    if (error instanceof StorageError && error.code === 'invalid_root') {
      err(`Ruta no válida: ${error.message}.`);
      return 1;
    }
    throw error;
  }
}

import {
  backupConfigSchema,
  createBackupDestinationRequestSchema,
  updateBackupDestinationRequestSchema,
  uuidSchema,
} from '@fers-drive/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuthContext } from '../auth/context.js';
import { BackupError, type BackupService } from '../backup/service.js';
import { HttpError, parseBody } from '../http.js';
import { safeError } from '../log-safe.js';

/**
 * Respaldos (change 08): `/api/admin/backups/*`. Todas exigen sesión `full` de admin con TOTP;
 * las que cambian estado pasan además por el anti-CSRF global y quedan en la auditoría. El estado
 * se lee solo de la BD: ninguna de estas rutas toca el disco de respaldo salvo el alta de un
 * destino (validación y marcador) y «Respaldar ahora».
 */
export async function registerBackupRoutes(
  root: FastifyInstance,
  ctx: AuthContext,
  backups: BackupService,
): Promise<void> {
  await root.register(async (app) => {
    app.addHook('onRequest', async (request) => {
      ctx.requireAdmin(request);
    });

    const paramId = (request: FastifyRequest) => {
      const parsed = uuidSchema.safeParse((request.params as { id?: unknown }).id);
      if (!parsed.success) throw new HttpError(404, 'not_found');
      return parsed.data;
    };

    app.get('/api/admin/backups', async (_request, reply) => {
      reply.header('cache-control', 'no-store');
      return backups.status();
    });

    app.put('/api/admin/backups/config', async (request) => {
      const body = parseBody(backupConfigSchema, request.body);
      const config = await backups.setConfig(body);
      await ctx.audit('backup_config_updated', request.auth!.user.id, null, {
        mode: config.schedule.mode,
        dbRetentionDays: config.dbRetentionDays,
      });
      return config;
    });

    app.post('/api/admin/backups/destinations', async (request, reply) => {
      const body = parseBody(createBackupDestinationRequestSchema, request.body);
      const row = await backups.createDestination(body);
      await ctx.audit('backup_destination_created', request.auth!.user.id, null, {
        destinationId: row.id,
      });
      return reply.code(201).send({ id: row.id });
    });

    app.patch('/api/admin/backups/destinations/:id', async (request) => {
      const id = paramId(request);
      const body = parseBody(updateBackupDestinationRequestSchema, request.body);
      const row = await backups.updateDestination(id, body);
      if (!row) throw new HttpError(404, 'not_found');
      await ctx.audit('backup_destination_updated', request.auth!.user.id, null, {
        destinationId: id,
        enabled: row.enabled,
      });
      return { id: row.id };
    });

    // Solo quita el destino del registro: los respaldos ya hechos quedan en el disco.
    app.delete('/api/admin/backups/destinations/:id', async (request, reply) => {
      const id = paramId(request);
      if (!(await backups.deleteDestination(id))) throw new HttpError(404, 'not_found');
      await ctx.audit('backup_destination_deleted', request.auth!.user.id, null, {
        destinationId: id,
      });
      return reply.code(204).send();
    });

    // Lanza un respaldo en segundo plano; 409 si ya hay uno en curso o no hay destinos activos.
    app.post('/api/admin/backups/run', async (request, reply) => {
      let handle;
      try {
        handle = await backups.begin('manual');
      } catch (error) {
        if (error instanceof BackupError && error.code === 'busy') {
          throw new HttpError(409, 'backup_running');
        }
        if (error instanceof BackupError && error.code === 'no_destination') {
          throw new HttpError(409, 'conflict');
        }
        throw error;
      }
      await ctx.audit('backup_started', request.auth!.user.id, null, { trigger: 'manual' });
      void handle.done.catch((error: unknown) =>
        request.log.error({ err: safeError(error) }, 'backup failed'),
      );
      return reply.code(202).send({ started: true });
    });
  });
}

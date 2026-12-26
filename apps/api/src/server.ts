import { buildApp } from './app.js';
import { BackupService } from './backup/service.js';
import { ConfigError, loadConfig } from './config.js';
import { createDb, runMigrations } from './db/client.js';
import { createSettingsStore } from './settings.js';
import { StorageService } from './storage/service.js';
import { TargetIo } from './storage/target-io.js';
import { activeUploadTemps } from './uploads.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const { db, sql, close } = createDb(config.databaseUrl);
  await runMigrations({ url: config.databaseUrl });

  const settings = createSettingsStore(db);
  const storage = new StorageService({
    db,
    settings,
    denyPaths: config.storageDenyPaths,
    // Change 18: plazos de E/S por destino, rutas candidatas y raíces de importación (sin solapes).
    io: new TargetIo({
      timeoutMs: config.pool?.ioTimeoutMs,
      interactiveWaitMs: config.pool?.ioInteractiveWaitMs,
    }),
    mounts: config.pool?.mounts ?? {},
    // Change 20 (D-039): discos montados por el host bajo la raíz de discos.
    disksRoot: config.pool?.disksRoot ?? null,
    importRoots: Object.values(config.importer?.roots ?? {}),
    policyDefaults: config.storagePolicy,
    // Temporales de subidas vivas: el barrido no los borra (change 05).
    activeTemps: () => activeUploadTemps(db),
    defaults: {
      root: config.storageRoot,
      maxBytes: config.storageMaxBytes,
      minFreeBytes: config.storageMinFreeBytes,
    },
    log: {
      info: (obj, msg) => console.log(JSON.stringify({ level: 30, ...(obj as object), msg })),
      warn: (obj, msg) => console.warn(JSON.stringify({ level: 40, ...(obj as object), msg })),
      error: (obj, msg) => console.error(JSON.stringify({ level: 50, ...(obj as object), msg })),
    },
  });
  await storage.init();

  // Respaldos (change 08): el programador solo consulta la BD cada minuto; el disco de respaldo
  // se toca únicamente durante un respaldo.
  const backups = new BackupService({
    db,
    sql,
    settings,
    storage,
    serverSecret: config.serverSecret,
    log: {
      info: (obj, msg) => console.log(JSON.stringify({ level: 30, ...(obj as object), msg })),
      warn: (obj, msg) => console.warn(JSON.stringify({ level: 40, ...(obj as object), msg })),
      error: (obj, msg) => console.error(JSON.stringify({ level: 50, ...(obj as object), msg })),
    },
  });

  const app = await buildApp({
    config,
    settings,
    auth: {
      db,
      config,
      storage,
      backups,
      treeLimits: { maxDepth: config.treeMaxDepth, maxNodesPerUser: config.maxNodesPerUser },
      linkMaxNodes: config.linkMaxNodes,
      auditRetentionDays: config.auditRetentionDays,
      uploadLimits: {
        ttlMs: config.uploadTtlMs,
        maxActivePerUser: config.uploadMaxActive,
        maxPendingBytesPerUser: config.uploadMaxPendingBytes,
        maxFileBytes: config.maxFileBytes,
        orphanMs: config.uploadOrphanMs,
        maxAnonPendingBytes: config.anonMaxPendingBytes,
      },
    },
  });
  app.addHook('onReady', async () => backups.startScheduler());
  // Un respaldo en curso se deja terminar antes de cerrar la BD.
  app.addHook('onClose', async () => {
    await backups.stop();
    await close();
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      app.log.info({ signal }, 'shutting down');
      void app.close().then(() => process.exit(0));
    });
  }

  await app.listen({ host: config.host, port: config.port });
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(error.message);
  } else {
    // Only messages: errors from the driver never include the connection string.
    const message = error instanceof Error ? error.message : String(error);
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
    console.error(`Fatal error during startup: ${message}${cause ? ` (${cause})` : ''}`);
  }
  process.exit(1);
});

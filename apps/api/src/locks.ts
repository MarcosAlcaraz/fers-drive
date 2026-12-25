/**
 * Claves de bloqueos consultivos de PostgreSQL (constantes arbitraria del proyecto, «FD» + nº).
 *
 * - `RESERVE_LOCK` (04): reservas de espacio y altas de destinos (de almacenamiento y de respaldo).
 * - `BACKUP_RUN_LOCK` (08): un solo respaldo a la vez en toda la instancia (servidor y CLI).
 * - `BACKUP_GATE_LOCK` (08): mientras un respaldo lo tiene en exclusiva, la cola de borrado de
 *   blobs no borra nada (toma el bloqueo compartido): ningún blob de la instantánea del volcado
 *   desaparece antes de copiarse.
 * - `MIGRATION_LOCK` (D-036): un solo migrador a la vez por BD (servidor y CLI), bloqueo de
 *   sesión en una conexión propia (`runMigrations`).
 */
export const RESERVE_LOCK = 0x46440004;
export const BACKUP_RUN_LOCK = 0x46440008;
export const BACKUP_GATE_LOCK = 0x46440009;
export const MIGRATION_LOCK = 0x4644000a;

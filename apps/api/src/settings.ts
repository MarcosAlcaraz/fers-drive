import { eq } from 'drizzle-orm';
import type { Database } from './db/client.js';
import { instanceSettings } from './db/schema.js';

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/** Acceso a `instance_settings`; interfaz para poder sustituirla en tests sin base de datos. */
export interface SettingsStore {
  /**
   * Dentro de una transacción, pasa `tx`: pedir otra conexión al pool con la transacción abierta
   * puede interbloquear el servidor cuando el pool está lleno de transacciones (change 16; la
   * suite de integración corre también con un pool de una conexión para detectarlo).
   */
  get(key: string, tx?: Database | Tx): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

export function createSettingsStore(db: Database): SettingsStore {
  return {
    async get(key, tx) {
      const rows = await (tx ?? db)
        .select({ value: instanceSettings.value })
        .from(instanceSettings)
        .where(eq(instanceSettings.key, key))
        .limit(1);
      return rows[0]?.value ?? null;
    },
    async set(key, value) {
      await db
        .insert(instanceSettings)
        .values({ key, value })
        .onConflictDoUpdate({
          target: instanceSettings.key,
          set: { value, updatedAt: new Date() },
        });
    },
  };
}

import { type Brand, brandOverrideSchema, mergeBrand } from '@fers-drive/shared';
import type { FastifyBaseLogger } from 'fastify';
import type { SettingsStore } from './settings.js';

export const BRAND_SETTING_KEY = 'brand';

/**
 * Marca efectiva = valores del entorno + override de `instance_settings`. Un override inválido se
 * ignora (con aviso) para que un dato corrupto no deje la instancia sin servir.
 */
export async function resolveBrand(
  defaults: Brand,
  settings: SettingsStore,
  log: FastifyBaseLogger,
): Promise<Brand> {
  const raw = await settings.get(BRAND_SETTING_KEY);
  if (raw === null || raw === undefined) return { ...defaults };
  const parsed = brandOverrideSchema.safeParse(raw);
  if (!parsed.success) {
    log.warn(
      { issues: parsed.error.issues.map((issue) => issue.path.join('.')) },
      'ignoring invalid brand override in instance_settings',
    );
    return { ...defaults };
  }
  return mergeBrand(defaults, parsed.data);
}

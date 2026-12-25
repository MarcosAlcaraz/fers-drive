import {
  type LimitsPolicy,
  type LimitsPolicyRequest,
  type UserLimitsOverride,
  anonLimitsSchema,
  globalLimitsSchema,
  limitsPolicySchema,
  userLimitsOverrideSchema,
  userLimitsSchema,
  uuidSchema,
} from '@fers-drive/shared';
import type { z } from 'zod';
import type { SettingsStore } from '../settings.js';

export const LIMITS_POLICY_KEY = 'usage_limits';
/** Relectura periódica de la política (por si otra vía, como la CLI, la cambia en la BD). */
const REFRESH_MS = 30_000;

/**
 * Política de límites en `instance_settings.usage_limits` con caché en memoria. Las peticiones leen
 * `current` (síncrono, sin consulta); guardar actualiza la caché al instante, así que un cambio del
 * admin rige desde la siguiente petición y para las transferencias en curso.
 */
export class LimitsStore {
  private cached: LimitsPolicy;
  private loadedAt = 0;
  private refreshing: Promise<void> | null = null;

  constructor(
    private readonly settings: SettingsStore,
    readonly initial: LimitsPolicy,
    private readonly now: () => number = Date.now,
    /** Aviso cuando la fila guardada no valida entera (se usa lo válido y lo demás inicial). */
    private readonly warn: (message: string, details: Record<string, unknown>) => void = () => {},
  ) {
    this.cached = structuredClone(initial);
  }

  /** Política vigente (la de la caché; pide una relectura en segundo plano si es vieja). */
  get current(): LimitsPolicy {
    if (this.now() - this.loadedAt > REFRESH_MS && !this.refreshing) {
      this.refreshing = this.load()
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          this.refreshing = null;
        });
    }
    return this.cached;
  }

  async load(): Promise<LimitsPolicy> {
    const raw = await this.settings.get(LIMITS_POLICY_KEY);
    this.cached = raw == null ? structuredClone(this.initial) : this.parseLenient(raw);
    this.loadedAt = this.now();
    return this.cached;
  }

  /**
   * Valida por partes: una sección que no valida (p. ej. de una versión anterior sin un campo
   * nuevo) toma los valores iniciales de los campos que falten o fallen, y un override de usuario
   * no válido se descarta sin perder los demás. Cada descarte se avisa.
   */
  private parseLenient(raw: unknown): LimitsPolicy {
    const whole = limitsPolicySchema.safeParse(raw);
    if (whole.success) return whole.data;
    const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const section = <T extends Record<string, unknown>>(
      name: string,
      schema: z.ZodType<T>,
      initial: T,
    ): T => {
      const given = obj[name];
      const merged = { ...initial, ...(given && typeof given === 'object' ? given : {}) };
      const strict = schema.safeParse(merged);
      if (strict.success) return strict.data;
      // Campo a campo: se queda con los que validan junto a los iniciales.
      const out: Record<string, unknown> = { ...(initial as Record<string, unknown>) };
      for (const key of Object.keys(initial)) {
        const attempt = schema.safeParse({
          ...out,
          [key]: (merged as Record<string, unknown>)[key],
        });
        if (attempt.success) out[key] = (merged as Record<string, unknown>)[key];
      }
      this.warn('usage_limits: sección no válida, se usan valores iniciales en parte', {
        section: name,
      });
      return schema.parse(out);
    };
    const users: LimitsPolicy['users'] = {};
    const givenUsers = obj.users && typeof obj.users === 'object' ? obj.users : {};
    for (const [id, override] of Object.entries(givenUsers as Record<string, unknown>)) {
      const okId = uuidSchema.safeParse(id).success;
      const parsed = userLimitsOverrideSchema.safeParse(override);
      if (okId && parsed.success) users[id] = parsed.data;
      else this.warn('usage_limits: override de usuario no válido descartado', { userId: id });
    }
    return {
      defaults: section('defaults', userLimitsSchema, this.initial.defaults),
      global: section('global', globalLimitsSchema, this.initial.global),
      anon: section('anon', anonLimitsSchema, this.initial.anon),
      users,
    };
  }

  private async save(next: LimitsPolicy): Promise<LimitsPolicy> {
    const value = limitsPolicySchema.parse(next);
    await this.settings.set(LIMITS_POLICY_KEY, value);
    this.cached = value;
    this.loadedAt = this.now();
    return value;
  }

  async setBase(base: LimitsPolicyRequest): Promise<LimitsPolicy> {
    const current = await this.load();
    return this.save({ ...base, users: current.users });
  }

  /** Override de un usuario (`{}` lo quita: vuelve a los límites de su rol). */
  async setUser(userId: string, override: UserLimitsOverride): Promise<LimitsPolicy> {
    const current = await this.load();
    const users = { ...current.users };
    if (Object.keys(override).length === 0) delete users[userId];
    else users[userId] = override;
    return this.save({ ...current, users });
  }
}

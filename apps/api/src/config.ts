import {
  DEFAULT_BRAND,
  type Brand,
  type StoragePolicy,
  brandColorSchema,
  brandNameSchema,
  logoUrlSchema,
} from '@fers-drive/shared';
import { z } from 'zod';

const booleanish = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform((value) => value === true || value === 'true' || value === '1');

const emptyToUndefined = (value: unknown) => (value === '' ? undefined : value);

const envSchema = z.object({
  FD_DATABASE_URL: z
    .string({ error: 'is required' })
    .refine((value) => /^postgres(ql)?:\/\//.test(value), 'must be a postgres:// URL'),
  FD_HOST: z.preprocess(emptyToUndefined, z.string().min(1).default('0.0.0.0')),
  FD_PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(65535).default(3000)),
  FD_LOG_LEVEL: z.preprocess(
    emptyToUndefined,
    z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  ),
  FD_WEB_DIST: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  FD_BRAND_NAME: z.preprocess(emptyToUndefined, brandNameSchema.default(DEFAULT_BRAND.name)),
  FD_BRAND_COLOR: z.preprocess(emptyToUndefined, brandColorSchema.default(DEFAULT_BRAND.color)),
  FD_BRAND_LOGO_URL: z.preprocess(emptyToUndefined, logoUrlSchema.optional()),
  // --- Cuentas y sesiones (change 03) ---
  FD_SERVER_SECRET: z
    .string({ error: 'is required (at least 32 characters, e.g. openssl rand -base64 32)' })
    .min(32, 'must have at least 32 characters'),
  FD_TOTP_ENC_KEY: z
    .string({ error: 'is required (32 bytes in base64 or hex, e.g. openssl rand -base64 32)' })
    .transform((value, ctx) => {
      const key = decodeKey(value);
      if (!key) {
        ctx.addIssue({
          code: 'custom',
          message: 'must be 32 bytes in base64 or 64 hex characters',
        });
        return z.NEVER;
      }
      return key;
    }),
  FD_PUBLIC_URL: z.preprocess(
    emptyToUndefined,
    z
      .url({ protocol: /^https?$/ })
      .transform((value) => value.replace(/\/+$/, ''))
      .optional(),
  ),
  FD_COOKIE_SECURE: z.preprocess(emptyToUndefined, booleanish.default(true)),
  FD_SESSION_IDLE_HOURS: z.preprocess(
    emptyToUndefined,
    z.coerce
      .number()
      .min(0.05)
      .max(24 * 30)
      .default(12),
  ),
  FD_SESSION_REMEMBER_DAYS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().min(1).max(365).default(30),
  ),
  FD_SESSION_MAX_DAYS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().min(1).max(3650).default(90),
  ),
  FD_HSTS_MAX_AGE: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(0).max(63072000).default(0),
  ),
  FD_TRUST_PROXY: z.preprocess(emptyToUndefined, z.string().optional()),
  FD_CLIENT_IP_HEADER: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .regex(/^[a-z0-9-]+$/i)
      .transform((value) => value.toLowerCase())
      .optional(),
  ),
  FD_TURNSTILE_SITE_KEY: z.preprocess(emptyToUndefined, z.string().max(200).optional()),
  FD_TURNSTILE_SECRET: z.preprocess(emptyToUndefined, z.string().max(200).optional()),
  /**
   * Origen dedicado del widget de Turnstile (change 15), p. ej.
   * `https://turnstile-drive.example.com`: la misma app lo atiende según la cabecera `Host`.
   */
  FD_TURNSTILE_ORIGIN: z.preprocess(
    emptyToUndefined,
    z
      .url({ protocol: /^https?$/ })
      .transform((value) => value.replace(/\/+$/, ''))
      .optional(),
  ),
  /** URL del código fuente de la instancia (AGPLv3 §13), mostrada en «Acerca de». */
  FD_SOURCE_URL: z.preprocess(emptyToUndefined, z.url({ protocol: /^https?$/ }).optional()),
  // --- Almacenamiento (change 04) ---
  FD_STORAGE_ROOT: z.preprocess(emptyToUndefined, z.string().min(1).default('data/storage')),
  FD_STORAGE_MAX_GB: z.preprocess(
    emptyToUndefined,
    z.coerce.number().min(0.001).max(1_000_000).default(150),
  ),
  FD_STORAGE_MIN_FREE_GB: z.preprocess(
    emptyToUndefined,
    z.coerce.number().min(0).max(1_000_000).default(50),
  ),
  FD_TREE_MAX_DEPTH: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(4).max(4096).default(256),
  ),
  FD_MAX_NODES_PER_USER: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(10).max(100_000_000).default(200_000),
  ),
  /** Rutas extra (separadas por comas) que nunca pueden ser destino de almacenamiento. */
  FD_STORAGE_DENY_PATHS: z.preprocess(emptyToUndefined, z.string().max(8192).optional()),
  // --- Subidas (change 05) ---
  /** Horas que una subida sin completar sigue viva (por debajo de los 7 días del barrido del 04). */
  FD_UPLOAD_TTL_HOURS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().min(1).max(144).default(72),
  ),
  /** Subidas sin completar a la vez por usuario. */
  FD_UPLOAD_MAX_ACTIVE: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).max(100_000).default(100),
  ),
  /** Bytes cifrados reservados por subidas sin completar de un usuario (por defecto 25 GB). */
  FD_UPLOAD_MAX_PENDING_BYTES: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1_000_000).max(Number.MAX_SAFE_INTEGER).default(25_000_000_000),
  ),
  /**
   * Bytes cifrados en subida por remitentes anónimos de solicitudes, entre todas (change 11; por
   * defecto 10 GB).
   */
  FD_ANON_MAX_PENDING_BYTES: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1_000_000).max(Number.MAX_SAFE_INTEGER).default(10_000_000_000),
  ),
  /** Tamaño cifrado máximo de un archivo; vacío o 0 = sin límite propio (solo tope/cuota). */
  FD_MAX_FILE_BYTES: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  ),
  /** Minutos tras los que una versión `uploading` sin subida (copia interrumpida) se borra. */
  FD_UPLOAD_ORPHAN_MINUTES: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(5).max(10_080).default(30),
  ),
  // --- Cuotas, versiones y papelera (change 07; el admin puede cambiarlos después) ---
  /**
   * Cuota por defecto de los usuarios en bytes cifrados: `unlimited` (o `0`) = sin límite; si no,
   * al menos 1 MB, igual que en la API. El admin no tiene.
   */
  FD_DEFAULT_QUOTA_BYTES: z.preprocess(
    (v) => {
      const value = emptyToUndefined(v);
      return typeof value === 'string' && value.trim().toLowerCase() === 'unlimited' ? 0 : value;
    },
    z.coerce
      .number()
      .int()
      .max(Number.MAX_SAFE_INTEGER)
      .refine((n) => n === 0 || n >= 1_000_000, 'use unlimited (or 0) or at least 1000000 bytes')
      .default(20_000_000_000),
  ),
  /** Versiones más recientes que se conservan siempre (contando la vigente). */
  FD_VERSION_KEEP_COUNT: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).max(1000).default(10),
  ),
  /** Días durante los que se conserva cualquier versión antigua. */
  FD_VERSION_KEEP_DAYS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(0).max(3650).default(30),
  ),
  /** Días en la papelera antes de la purga automática. */
  FD_TRASH_RETENTION_DAYS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).max(3650).default(30),
  ),
  /**
   * Días que se conservan los registros técnicos de seguridad (`audit_log`) antes de purgarlos en
   * el mantenimiento (D-038). Es el número que el admin declara en el aviso de privacidad.
   */
  FD_AUDIT_RETENTION_DAYS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(7).max(3650).default(90),
  ),
  // --- Protección del servidor (change 14) ---
  /** Conexiones TCP abiertas a la vez; las siguientes se cierran al aceptarlas. */
  FD_MAX_CONNECTIONS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(16).max(100_000).default(512),
  ),
  /** Tiempo máximo para recibir una petición entera (cabeceras y cuerpo). */
  FD_REQUEST_TIMEOUT_SEC: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(10).max(3600).default(300),
  ),
  /** Tiempo máximo para recibir las cabeceras (frena slowloris). */
  FD_HEADERS_TIMEOUT_SEC: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(5).max(300).default(30),
  ),
  /**
   * Inactividad máxima de un socket (sin bytes en ningún sentido). Al menos 90 s: por encima de la
   * espera máxima de turno (60 s) y de la de una porción de ancho de banda (20 s).
   */
  FD_CONNECTION_TIMEOUT_SEC: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(90).max(3600).default(90),
  ),
  /**
   * Tiempo para recibir entero un cuerpo normal (JSON ≤ 1 MiB; D-033). Los cuerpos grandes o en
   * streaming (trozos, rotación) no tienen este plazo sino un ritmo mínimo.
   */
  FD_BODY_TIMEOUT_SEC: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(5).max(600).default(30),
  ),
  /** Ritmo mínimo (KB/s, medido en ventanas de 30 s) de un cuerpo grande o en streaming. */
  FD_UPLOAD_MIN_KBPS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().min(0.5).max(10_000).default(8),
  ),
  /** Hashes/verificaciones Argon2 a la vez (D-033); el resto espera o recibe 503. */
  FD_ARGON2_CONCURRENCY: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).max(64).default(2),
  ),
  /** Nodos máximos que puede exponer un enlace público (D-033). */
  FD_LINK_MAX_NODES: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(10).max(1_000_000).default(20_000),
  ),
  /** Valores iniciales de los topes globales (luego se cambian en caliente desde el panel). */
  FD_GLOBAL_UPLOAD_MBPS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().min(0).max(80_000).default(400),
  ),
  FD_GLOBAL_DOWNLOAD_MBPS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().min(0).max(80_000).default(80),
  ),
  FD_MAX_CONCURRENT_TRANSFERS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).max(4096).default(64),
  ),
  // --- Importación del admin (change 17) ---
  /**
   * Fuentes de importación: `nombre=/ruta` separadas por comas (p. ej. `usb1=/import/usb1`). Rutas
   * absolutas ya montadas (mejor solo lectura); la web solo las nombra, nunca envía rutas.
   */
  FD_IMPORT_ROOTS: z.preprocess(emptyToUndefined, z.string().max(4096).optional()),
  /** E/S máxima de lectura de una importación (Mbps); también cuenta en el tope global de subida. */
  FD_IMPORT_MBPS: z.preprocess(emptyToUndefined, z.coerce.number().min(1).max(80_000).default(200)),
  /** Nodos (carpetas y archivos) máximos de una importación. */
  FD_IMPORT_MAX_NODES: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).max(1_000_000).default(100_000),
  ),
  // --- Pool de destinos (change 18) ---
  /**
   * Rutas candidatas que el asistente ofrece como destinos: `nombre=/ruta` separadas por comas
   * (p. ej. `disco2=/storage/disco2`), ya montadas en el contenedor por el propietario.
   */
  FD_STORAGE_MOUNTS: z.preprocess(emptyToUndefined, z.string().max(4096).optional()),
  /**
   * Raíz de discos (change 20, D-039): cada subdirectorio inmediato que sea un punto de montaje es
   * un disco candidato para el asistente. Vacía = sin raíz de discos (como antes).
   */
  FD_DISKS_ROOT: z.preprocess(emptyToUndefined, z.string().max(1024).optional()),
  /** Plazo de una llamada al disco de un destino antes de darlo por colgado (segundos). */
  FD_STORAGE_IO_TIMEOUT_SEC: z.preprocess(
    emptyToUndefined,
    z.coerce.number().min(1).max(3600).default(60),
  ),
  /**
   * Espera máxima de turno de E/S de una descarga antes de responder `503 server_busy` (segundos;
   * como mucho el plazo de una llamada).
   */
  FD_STORAGE_IO_INTERACTIVE_WAIT_SEC: z.preprocess(
    emptyToUndefined,
    z.coerce.number().min(1).max(600).default(8),
  ),
  /** Ritmo máximo de la migración y la verificación (Mbps); también cuenta en el tope global. */
  FD_STORAGE_MIGRATION_MBPS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().min(1).max(80_000).default(200),
  ),
  /** Token para `GET /metrics` (Prometheus); sin él, la ruta no existe. */
  FD_METRICS_TOKEN: z.preprocess(
    emptyToUndefined,
    z.string().min(32, 'must have at least 32 characters').max(256).optional(),
  ),
});

/** GB decimales (10⁹ bytes), como los muestran los fabricantes de discos. */
export const GB = 1_000_000_000;

/** 32 bytes en base64/base64url (con o sin relleno) o 64 caracteres hex. */
function decodeKey(value: string): Buffer | null {
  const v = value.trim();
  if (/^[0-9a-fA-F]{64}$/.test(v)) return Buffer.from(v, 'hex');
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(v)) {
    const buf = Buffer.from(v.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    return buf.length === 32 ? buf : null;
  }
  return null;
}

/** Origen (`esquema://host[:puerto]`) si la URL no lleva ruta, consulta ni credenciales. */
function turnstileOriginOf(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export interface Config {
  databaseUrl: string;
  host: string;
  port: number;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  webDist: string | undefined;
  brand: Brand;
  serverSecret: string;
  totpEncKey: Buffer;
  publicUrl: string | undefined;
  cookieSecure: boolean;
  sessionIdleMs: number;
  sessionRememberMs: number;
  /** Caducidad absoluta de una sesión desde su creación, aunque haya actividad. */
  sessionMaxMs: number;
  hstsMaxAge: number;
  /** Valor para `trustProxy` de Fastify: false, true, número de saltos o lista de IP/CIDR. */
  trustProxy: boolean | number | string[];
  clientIpHeader: string | undefined;
  /**
   * Turnstile; `origin` (change 15) es el origen dedicado del widget, o null/ausente para servirlo
   * desde el propio origen de la app.
   */
  turnstile: { siteKey: string; secret: string; origin?: string | null } | null;
  /** URL del código fuente (AGPLv3 §13) para «Acerca de». */
  sourceUrl?: string | null;
  /** Raíz del destino inicial (solo se usa si aún no hay ningún destino en la BD). */
  storageRoot: string;
  /** Tope global por defecto de datos cifrados (bytes); el admin puede cambiarlo. */
  storageMaxBytes: number;
  /** Espacio libre mínimo por defecto en el disco de cada destino (bytes). */
  storageMinFreeBytes: number;
  /** Profundidad máxima del árbol (la raíz es 0) al crear, mover o restaurar. */
  treeMaxDepth: number;
  /** Nodos máximos por usuario. */
  maxNodesPerUser: number;
  /** Rutas absolutas extra prohibidas como destino (además de las del sistema). */
  storageDenyPaths: string[];
  /** Vida de una subida sin completar (ms). */
  uploadTtlMs: number;
  /** Subidas sin completar a la vez por usuario. */
  uploadMaxActive: number;
  /** Bytes cifrados pendientes (subidas sin completar) por usuario. */
  uploadMaxPendingBytes: number;
  /** Tope global de bytes anónimos en subida (solicitudes, change 11). */
  anonMaxPendingBytes: number;
  /** Tamaño cifrado máximo de un archivo (null = sin límite propio). */
  maxFileBytes: number | null;
  /** Edad mínima de una versión `uploading` huérfana antes de borrarla (ms). */
  uploadOrphanMs: number;
  /** Política por defecto de cuotas y retención (change 07). */
  storagePolicy: StoragePolicy;
  /** Días que se conservan las filas de `audit_log` (D-038); por defecto 90, mínimo 7. */
  auditRetentionDays?: number;
  /** Protección del servidor (change 14); sin ella, los valores por defecto. */
  protection?: ServerProtection;
  /** Nodos máximos que puede exponer un enlace público (D-033); por defecto 20 000. */
  linkMaxNodes?: number;
  /** Importación del admin (change 17); sin ella, no hay fuentes. */
  importer?: ImporterConfig;
  /** Pool de destinos (change 18). */
  pool?: PoolConfig;
}

export interface PoolConfig {
  /** Rutas candidatas para el asistente (nombre → ruta absoluta). */
  mounts: Record<string, string>;
  /** Raíz de discos (`FD_DISKS_ROOT`, D-039) o null. */
  disksRoot: string | null;
  ioTimeoutMs: number;
  /** Espera de turno de las descargas antes de `503 server_busy`. */
  ioInteractiveWaitMs: number;
  /** Ritmo de la migración en B/s. */
  bytesPerSec: number;
}

export interface ImporterConfig {
  /** Fuentes por nombre → ruta absoluta (validada al usarla, no solo al arrancar). */
  roots: Record<string, string>;
  /** E/S de lectura en B/s. */
  bytesPerSec: number;
  maxNodes: number;
}

/** `usb1=/import/usb1,fotos=/import/fotos` → mapa; null si algo no es válido. */
export function parseImportRoots(value: string | undefined): Record<string, string> | null {
  const out: Record<string, string> = {};
  if (!value) return out;
  for (const item of value
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)) {
    const eq = item.indexOf('=');
    if (eq <= 0) return null;
    const name = item.slice(0, eq).trim();
    const path = item.slice(eq + 1).trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name) || !path.startsWith('/') || path.includes('\0')) {
      return null;
    }
    if (Object.hasOwn(out, name)) return null;
    out[name] = path;
  }
  return out;
}

export interface ServerProtection {
  maxConnections: number;
  requestTimeoutMs: number;
  headersTimeoutMs: number;
  connectionTimeoutMs: number;
  /** Topes globales iniciales en B/s (null = sin tope) y transferencias simultáneas. */
  globalUploadBytesPerSec: number | null;
  globalDownloadBytesPerSec: number | null;
  maxConcurrentTransfers: number;
  metricsToken: string | null;
  /** Plazo de un cuerpo normal y ritmo mínimo de uno grande o en streaming (D-033). */
  bodyTimeoutMs: number;
  minBodyBytesPerSec: number;
  /** Hashes/verificaciones Argon2 simultáneos (D-033). */
  argon2Concurrency: number;
}

export const DEFAULT_PROTECTION: ServerProtection = {
  maxConnections: 512,
  requestTimeoutMs: 300_000,
  headersTimeoutMs: 30_000,
  connectionTimeoutMs: 90_000,
  globalUploadBytesPerSec: 400 * 125_000,
  globalDownloadBytesPerSec: 80 * 125_000,
  maxConcurrentTransfers: 64,
  metricsToken: null,
  bodyTimeoutMs: 30_000,
  minBodyBytesPerSec: 8 * 1024,
  argon2Concurrency: 2,
};

export class ConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid configuration:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/**
 * Lee y valida la configuración `FD_*`. Los mensajes de error nombran la variable pero nunca
 * incluyen su valor (puede contener secretos, p. ej. la contraseña de la base de datos).
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`),
    );
  }
  const e = parsed.data;
  if (Boolean(e.FD_TURNSTILE_SITE_KEY) !== Boolean(e.FD_TURNSTILE_SECRET)) {
    throw new ConfigError([
      'FD_TURNSTILE_SITE_KEY/FD_TURNSTILE_SECRET: set both to enable Turnstile, or neither',
    ]);
  }
  const turnstileOrigin = e.FD_TURNSTILE_ORIGIN ? turnstileOriginOf(e.FD_TURNSTILE_ORIGIN) : null;
  if (e.FD_TURNSTILE_ORIGIN) {
    const issues: string[] = [];
    if (!e.FD_TURNSTILE_SITE_KEY) issues.push('FD_TURNSTILE_ORIGIN: requires the Turnstile keys');
    if (!e.FD_PUBLIC_URL) issues.push('FD_TURNSTILE_ORIGIN: requires FD_PUBLIC_URL');
    if (!turnstileOrigin) issues.push('FD_TURNSTILE_ORIGIN: must be an origin without path');
    else if (e.FD_PUBLIC_URL && new URL(e.FD_PUBLIC_URL).origin === turnstileOrigin) {
      issues.push('FD_TURNSTILE_ORIGIN: must be a different origin than FD_PUBLIC_URL');
    } else if (
      e.FD_PUBLIC_URL &&
      new URL(e.FD_PUBLIC_URL).protocol === 'https:' &&
      !turnstileOrigin.startsWith('https:')
    ) {
      issues.push('FD_TURNSTILE_ORIGIN: must use https when FD_PUBLIC_URL does');
    }
    if (issues.length > 0) throw new ConfigError(issues);
  }
  if (e.FD_TRUST_PROXY !== undefined && parseTrustProxy(e.FD_TRUST_PROXY) === null) {
    throw new ConfigError(['FD_TRUST_PROXY: must be true, false, a hop count or a list of IPs']);
  }
  const trustProxy = parseTrustProxy(e.FD_TRUST_PROXY) ?? false;
  if (e.FD_CLIENT_IP_HEADER && trustProxy === false) {
    // La cabecera solo es fiable si la pone un proxy de confianza: sin él, cualquiera la falsifica.
    throw new ConfigError([
      'FD_CLIENT_IP_HEADER: requires FD_TRUST_PROXY (the proxy that sets it)',
    ]);
  }
  const importRoots = parseImportRoots(e.FD_IMPORT_ROOTS);
  const storageMounts = parseImportRoots(e.FD_STORAGE_MOUNTS);
  if (storageMounts === null) {
    throw new ConfigError([
      'FD_STORAGE_MOUNTS: must be name=/absolute/path pairs separated by commas (name: a-z, 0-9, _ or -)',
    ]);
  }
  if (e.FD_DISKS_ROOT && (!e.FD_DISKS_ROOT.startsWith('/') || e.FD_DISKS_ROOT.includes('\0'))) {
    throw new ConfigError(['FD_DISKS_ROOT: must be an absolute path']);
  }
  if (importRoots === null) {
    throw new ConfigError([
      'FD_IMPORT_ROOTS: must be name=/absolute/path pairs separated by commas (name: a-z, 0-9, _ or -)',
    ]);
  }
  if (e.FD_SESSION_MAX_DAYS * 86400_000 < e.FD_SESSION_REMEMBER_DAYS * 86400_000) {
    throw new ConfigError(['FD_SESSION_MAX_DAYS: must be >= FD_SESSION_REMEMBER_DAYS']);
  }
  return {
    databaseUrl: e.FD_DATABASE_URL,
    host: e.FD_HOST,
    port: e.FD_PORT,
    logLevel: e.FD_LOG_LEVEL,
    webDist: e.FD_WEB_DIST,
    brand: { name: e.FD_BRAND_NAME, color: e.FD_BRAND_COLOR, logoUrl: e.FD_BRAND_LOGO_URL ?? null },
    serverSecret: e.FD_SERVER_SECRET,
    totpEncKey: e.FD_TOTP_ENC_KEY,
    publicUrl: e.FD_PUBLIC_URL,
    cookieSecure: e.FD_COOKIE_SECURE,
    sessionIdleMs: Math.round(e.FD_SESSION_IDLE_HOURS * 3600_000),
    sessionRememberMs: Math.round(e.FD_SESSION_REMEMBER_DAYS * 86400_000),
    sessionMaxMs: Math.round(e.FD_SESSION_MAX_DAYS * 86400_000),
    hstsMaxAge: e.FD_HSTS_MAX_AGE,
    trustProxy,
    clientIpHeader: e.FD_CLIENT_IP_HEADER,
    turnstile:
      e.FD_TURNSTILE_SITE_KEY && e.FD_TURNSTILE_SECRET
        ? {
            siteKey: e.FD_TURNSTILE_SITE_KEY,
            secret: e.FD_TURNSTILE_SECRET,
            origin: turnstileOrigin,
          }
        : null,
    sourceUrl: e.FD_SOURCE_URL ?? null,
    storageRoot: e.FD_STORAGE_ROOT,
    storageMaxBytes: Math.round(e.FD_STORAGE_MAX_GB * GB),
    storageMinFreeBytes: Math.round(e.FD_STORAGE_MIN_FREE_GB * GB),
    treeMaxDepth: e.FD_TREE_MAX_DEPTH,
    maxNodesPerUser: e.FD_MAX_NODES_PER_USER,
    storageDenyPaths: (e.FD_STORAGE_DENY_PATHS ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean),
    uploadTtlMs: Math.round(e.FD_UPLOAD_TTL_HOURS * 3600_000),
    uploadMaxActive: e.FD_UPLOAD_MAX_ACTIVE,
    uploadMaxPendingBytes: e.FD_UPLOAD_MAX_PENDING_BYTES,
    anonMaxPendingBytes: e.FD_ANON_MAX_PENDING_BYTES,
    maxFileBytes: e.FD_MAX_FILE_BYTES > 0 ? e.FD_MAX_FILE_BYTES : null,
    uploadOrphanMs: e.FD_UPLOAD_ORPHAN_MINUTES * 60_000,
    storagePolicy: {
      defaultQuotaBytes: e.FD_DEFAULT_QUOTA_BYTES > 0 ? e.FD_DEFAULT_QUOTA_BYTES : null,
      versionKeepCount: e.FD_VERSION_KEEP_COUNT,
      versionKeepDays: e.FD_VERSION_KEEP_DAYS,
      trashRetentionDays: e.FD_TRASH_RETENTION_DAYS,
    },
    auditRetentionDays: e.FD_AUDIT_RETENTION_DAYS,
    protection: {
      maxConnections: e.FD_MAX_CONNECTIONS,
      requestTimeoutMs: e.FD_REQUEST_TIMEOUT_SEC * 1000,
      headersTimeoutMs: Math.min(e.FD_HEADERS_TIMEOUT_SEC, e.FD_REQUEST_TIMEOUT_SEC) * 1000,
      connectionTimeoutMs: e.FD_CONNECTION_TIMEOUT_SEC * 1000,
      globalUploadBytesPerSec: mbps(e.FD_GLOBAL_UPLOAD_MBPS),
      globalDownloadBytesPerSec: mbps(e.FD_GLOBAL_DOWNLOAD_MBPS),
      maxConcurrentTransfers: e.FD_MAX_CONCURRENT_TRANSFERS,
      metricsToken: e.FD_METRICS_TOKEN ?? null,
      bodyTimeoutMs: e.FD_BODY_TIMEOUT_SEC * 1000,
      minBodyBytesPerSec: Math.round(e.FD_UPLOAD_MIN_KBPS * 1024),
      argon2Concurrency: e.FD_ARGON2_CONCURRENCY,
    },
    linkMaxNodes: e.FD_LINK_MAX_NODES,
    importer: {
      roots: importRoots,
      bytesPerSec: Math.round(e.FD_IMPORT_MBPS * 125_000),
      maxNodes: e.FD_IMPORT_MAX_NODES,
    },
    pool: {
      mounts: storageMounts,
      disksRoot: e.FD_DISKS_ROOT ?? null,
      ioTimeoutMs: Math.round(e.FD_STORAGE_IO_TIMEOUT_SEC * 1000),
      ioInteractiveWaitMs: Math.round(e.FD_STORAGE_IO_INTERACTIVE_WAIT_SEC * 1000),
      bytesPerSec: Math.round(e.FD_STORAGE_MIGRATION_MBPS * 125_000),
    },
  };
}

/** Mbps → B/s; 0 = sin tope. Como mínimo el admitido por la política (64 KB/s). */
function mbps(value: number): number | null {
  return value > 0 ? Math.max(64_000, Math.round(value * 125_000)) : null;
}

/** `true`/`false`, número de saltos o lista de IP/CIDR separadas por comas. */
function parseTrustProxy(value: string | undefined): boolean | number | string[] | null {
  if (value === undefined || value === 'false' || value === '0') return false;
  if (value === 'true') return true;
  if (/^\d+$/.test(value)) return Number(value);
  const list = value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (list.length > 0 && list.every((item) => /^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(item)))
    return list;
  return null;
}

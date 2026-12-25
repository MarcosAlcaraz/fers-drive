import { z } from 'zod';
import { ATTRIBUTION } from './attribution.js';
import { SUPPORTED_LANGUAGES, languageSchema } from './i18n.js';

/** Verde azulado propio de Fer's Drive (contraste 5.2:1 con texto blanco). */
export const DEFAULT_BRAND_COLOR = '#0b7a6e';

export const DEFAULT_BRAND = Object.freeze({
  name: "Fer's Drive",
  color: DEFAULT_BRAND_COLOR,
  logoUrl: null,
} as const);

/** `#rrggbb`: se inyecta en una variable CSS, así que no se admite nada más. */
export const brandColorSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, 'must be a #rrggbb hex color')
  .transform((value) => value.toLowerCase());

/** Logo: URL https o ruta relativa a la propia instancia (`/logo.svg`, no `//host`). */
export const logoUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine(
    (value) => {
      if (value.startsWith('/')) return !value.startsWith('//') && !value.includes('\\');
      try {
        return new URL(value).protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'must be an https URL or a path starting with /' },
  );

export const brandNameSchema = z.string().trim().min(1).max(60);

export const brandSchema = z.object({
  name: brandNameSchema,
  color: brandColorSchema,
  logoUrl: logoUrlSchema.nullable(),
});
export type Brand = z.infer<typeof brandSchema>;

/** Override guardado en `instance_settings` (clave `brand`): campos sueltos; el resto se ignora. */
export const brandOverrideSchema = brandSchema.partial();
export type BrandOverride = z.infer<typeof brandOverrideSchema>;

export const attributionSchema = z.object({
  software: z.literal(ATTRIBUTION.software),
  author: z.literal(ATTRIBUTION.author),
  url: z.literal(ATTRIBUTION.url),
});

export const instanceInfoSchema = z.object({
  brand: brandSchema,
  languages: z.array(languageSchema).min(1),
  attribution: attributionSchema,
});
export type InstanceInfo = z.infer<typeof instanceInfoSchema>;

export function mergeBrand(base: Brand, override: BrandOverride | null | undefined): Brand {
  if (!override) return { ...base };
  return {
    name: override.name ?? base.name,
    color: override.color ?? base.color,
    logoUrl: override.logoUrl !== undefined ? override.logoUrl : base.logoUrl,
  };
}

export function buildInstanceInfo(brand: Brand): InstanceInfo {
  return {
    brand,
    languages: [...SUPPORTED_LANGUAGES],
    attribution: { ...ATTRIBUTION },
  };
}

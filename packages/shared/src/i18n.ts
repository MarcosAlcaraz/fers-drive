import { z } from 'zod';

export const SUPPORTED_LANGUAGES = ['es', 'en'] as const;
export const FALLBACK_LANGUAGE = 'es';

export const languageSchema = z.enum(SUPPORTED_LANGUAGES);
export type Language = z.infer<typeof languageSchema>;

export function isSupportedLanguage(value: unknown): value is Language {
  return languageSchema.safeParse(value).success;
}

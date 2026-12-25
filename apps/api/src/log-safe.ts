/**
 * Errores aptos para el registro (change 15, L1): sin los parámetros de las consultas. Los errores
 * de Drizzle (`DrizzleQueryError`) incluyen en el mensaje `Failed query: … \nparams: …` con los
 * valores enlazados (hashes, ids, a veces datos del usuario); aquí se corta desde `params:`.
 */
const MAX_MESSAGE = 300;

export function sanitizeErrorMessage(message: unknown): string {
  let text = typeof message === 'string' ? message : '';
  const at = text.search(/(^|\n)\s*params:/);
  if (at >= 0) text = `${text.slice(0, at)} [params omitidos]`;
  return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE)}…` : text;
}

/** Tipo, código (propio o de la causa) y mensaje saneado; nunca la pila ni la causa entera. */
export function safeError(error: unknown): { type: string; code?: string; message: string } {
  if (!(error instanceof Error)) return { type: typeof error, message: '' };
  const own = (error as { code?: unknown }).code;
  const cause = (error as { cause?: { code?: unknown } }).cause;
  const code =
    typeof own === 'string' ? own : typeof cause?.code === 'string' ? cause.code : undefined;
  return {
    type: error.constructor?.name ?? 'Error',
    ...(code ? { code } : {}),
    message: sanitizeErrorMessage(error.message),
  };
}

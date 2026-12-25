import { z } from 'zod';

/**
 * Desactiva el compilador JIT de zod (usa `new Function`). En el navegador la CSP con Trusted
 * Types lo bloquea igualmente (zod cae al modo sin JIT), pero cada intento deja un error de CSP en
 * la consola; así no se intenta. Llamar antes de validar nada.
 */
export function disableSchemaJit(): void {
  z.config({ jitless: true });
}

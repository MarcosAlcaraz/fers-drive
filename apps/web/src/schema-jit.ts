// Debe evaluarse antes que cualquier módulo que construya esquemas de zod: zod decide al crear el
// primer objeto si usa su JIT (`new Function`), que la CSP con Trusted Types bloquea y deja un
// error en la consola. Por eso main.tsx lo importa en primer lugar.
import { disableSchemaJit } from '@fers-drive/shared/csp';

disableSchemaJit();

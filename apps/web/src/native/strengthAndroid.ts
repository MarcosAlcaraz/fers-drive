/**
 * Medidor de contraseñas de la app Android: el mismo de la web, en un solo script que la app ejecuta
 * en un proceso aislado, sin red ni DOM (`login/PasswordStrength.kt`). El script va dentro de la APK
 * (`apps/android/app/src/main/assets/strength.js`); se regenera con
 * `pnpm --filter @fers-drive/web build:strength` y una prueba comprueba que puntúa igual.
 */
import { ZxcvbnFactory } from '@zxcvbn-ts/core';
import * as common from '@zxcvbn-ts/language-common';
import * as en from '@zxcvbn-ts/language-en';
import * as es from '@zxcvbn-ts/language-es-es';
import { buildChecker } from '../auth/strength';

const check = buildChecker({ core: { ZxcvbnFactory }, common, en, es });

/** El entorno aislado solo devuelve cadenas. */
(globalThis as { fdStrength?: (password: string, inputs: string[]) => string }).fdStrength = (
  password,
  inputs,
) => String(check(password, inputs));

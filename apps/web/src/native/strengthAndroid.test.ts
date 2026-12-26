import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { loadStrengthChecker } from '../auth/strength';

const require = createRequire(import.meta.url);
const script = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../../../android/app/src/main/assets/strength.js'),
  'utf8',
);

describe('medidor de contraseñas de la app Android', () => {
  it('está generado con las versiones instaladas (pnpm --filter @fers-drive/web build:strength)', () => {
    const head = script.slice(0, script.indexOf('*/'));
    for (const name of ['core', 'language-common', 'language-en', 'language-es-es']) {
      const entry = require.resolve(`@zxcvbn-ts/${name}`);
      const root = entry.slice(0, entry.lastIndexOf('/dist/'));
      const { version } = JSON.parse(readFileSync(`${root}/package.json`, 'utf8')) as {
        version: string;
      };
      expect(head).toContain(`@zxcvbn-ts/${name}@${version}`);
    }
  });

  it('puntúa como la web sin nada más que JavaScript', async () => {
    const web = await loadStrengthChecker();
    // Contexto vacío, como el proceso aislado de Android: sin DOM, red, temporizadores ni consola.
    const context = createContext({});
    runInContext(script, context);
    const cases: [string, string[]][] = [
      ['password1234', []],
      ['contraseña2024', []],
      ['lámpara verde salta cuarenta', []],
      ['correct horse battery staple', []],
      ['anagarcia2024!', ['anagarcia', 'Mi Nube']],
      ['minubeminube1', ['ana', 'minube']],
      ['murcielago azul', ['']],
      ['qwertyuiop[]', []],
      ['"\\\'`${x}\u2028 raro 😀 texto', []],
      ['x', []],
      ['aZ3$kP9!vQ2&', []],
    ];
    for (const [password, inputs] of cases) {
      const call = `fdStrength(${JSON.stringify(password)},${JSON.stringify(inputs)})`;
      expect(runInContext(call, context), password).toBe(String(web(password, inputs)));
    }
  }, 30_000);
});

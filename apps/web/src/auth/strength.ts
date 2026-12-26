import type * as Core from '@zxcvbn-ts/core';
import type * as Common from '@zxcvbn-ts/language-common';
import type * as En from '@zxcvbn-ts/language-en';
import type * as Es from '@zxcvbn-ts/language-es-es';

/**
 * Fuerza de la contraseña con zxcvbn-ts (diccionarios es/en y comunes). Se carga de forma perezosa:
 * los diccionarios pesan y solo se necesitan al crear o cambiar una contraseña.
 */
export const MIN_PASSWORD_LENGTH = 12;
export const MIN_PASSWORD_SCORE = 3;

type Checker = (password: string, userInputs: string[]) => number;
let loading: Promise<Checker> | undefined;

interface Modules {
  core: Pick<typeof Core, 'ZxcvbnFactory'>;
  common: Pick<typeof Common, 'adjacencyGraphs' | 'dictionary'>;
  en: Pick<typeof En, 'dictionary'>;
  es: Pick<typeof Es, 'dictionary'>;
}

/** La misma configuración para la web y para la app Android (`native/strengthAndroid.ts`). */
export function buildChecker({ core, common, en, es }: Modules): Checker {
  const factory = new core.ZxcvbnFactory({
    graphs: common.adjacencyGraphs,
    dictionary: { ...common.dictionary, ...en.dictionary, ...es.dictionary },
    useLevenshteinDistance: true,
  });
  return (password, userInputs) => factory.check(password, userInputs).score;
}

export function loadStrengthChecker(): Promise<Checker> {
  loading ??= (async () => {
    const [core, common, en, es] = await Promise.all([
      import('@zxcvbn-ts/core'),
      import('@zxcvbn-ts/language-common'),
      import('@zxcvbn-ts/language-en'),
      import('@zxcvbn-ts/language-es-es'),
    ]);
    return buildChecker({ core, common, en, es });
  })();
  return loading;
}

export interface StrengthResult {
  score: number;
  ok: boolean;
  tooShort: boolean;
}

export function evaluate(score: number, password: string): StrengthResult {
  const tooShort = [...password].length < MIN_PASSWORD_LENGTH;
  return { score, tooShort, ok: !tooShort && score >= MIN_PASSWORD_SCORE };
}

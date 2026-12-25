/**
 * Fuerza de la contraseña con zxcvbn-ts (diccionarios es/en y comunes). Se carga de forma perezosa:
 * los diccionarios pesan y solo se necesitan al crear o cambiar una contraseña.
 */
export const MIN_PASSWORD_LENGTH = 12;
export const MIN_PASSWORD_SCORE = 3;

type Checker = (password: string, userInputs: string[]) => number;
let loading: Promise<Checker> | undefined;

export function loadStrengthChecker(): Promise<Checker> {
  loading ??= (async () => {
    const [{ ZxcvbnFactory }, common, en, es] = await Promise.all([
      import('@zxcvbn-ts/core'),
      import('@zxcvbn-ts/language-common'),
      import('@zxcvbn-ts/language-en'),
      import('@zxcvbn-ts/language-es-es'),
    ]);
    const factory = new ZxcvbnFactory({
      graphs: common.adjacencyGraphs,
      dictionary: { ...common.dictionary, ...en.dictionary, ...es.dictionary },
      useLevenshteinDistance: true,
    });
    return (password, userInputs) => factory.check(password, userInputs).score;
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

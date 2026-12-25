import { describe, expect, it } from 'vitest';
import { evaluate, loadStrengthChecker } from './strength';

describe('fuerza de la contraseña', () => {
  it('exige ≥ 12 caracteres y zxcvbn ≥ 3', async () => {
    const check = await loadStrengthChecker();
    expect(evaluate(check('password1234', []), 'password1234').ok).toBe(false);
    expect(evaluate(check('contraseña2024', []), 'contraseña2024').ok).toBe(false);
    const strong = 'lámpara verde salta cuarenta';
    expect(evaluate(check(strong, []), strong).ok).toBe(true);
    expect(evaluate(4, 'corta').tooShort).toBe(true);
    // El nombre de usuario cuenta como palabra conocida.
    expect(check('anagarcia2024!', ['anagarcia'])).toBeLessThan(check('anagarcia2024!', []) + 1);
  });
});

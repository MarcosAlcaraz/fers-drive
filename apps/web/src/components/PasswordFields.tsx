import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MIN_PASSWORD_LENGTH, evaluate, loadStrengthChecker } from '../auth/strength';
import { Field } from './Form';

/**
 * Contraseña nueva + confirmación con medidor de fuerza (≥ 12 caracteres y zxcvbn ≥ 3: defensa
 * principal ante el robo de la base de datos, §2.1). `onValid` recibe la contraseña o null.
 */
export function NewPasswordFields({
  userInputs,
  onChange,
  labelKey = 'password.new',
}: {
  userInputs: string[];
  onChange: (password: string | null) => void;
  labelKey?: string;
}) {
  const { t } = useTranslation();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [scored, setScored] = useState<{ password: string; score: number } | null>(null);
  const score = password && scored?.password === password ? scored.score : null;
  const inputsKey = userInputs.join('\u0000');

  useEffect(() => {
    let cancelled = false;
    if (!password) return;
    void loadStrengthChecker().then((check) => {
      if (!cancelled) setScored({ password, score: check(password, inputsKey.split('\u0000')) });
    });
    return () => {
      cancelled = true;
    };
  }, [password, inputsKey]);

  const result = score === null ? null : evaluate(score, password);
  const matches = confirm.length > 0 && confirm === password;
  useEffect(() => {
    onChange(result?.ok && matches ? password : null);
  }, [result?.ok, matches, password, onChange]);

  const strengthLabel = result
    ? result.tooShort
      ? t('password.tooShort', { min: MIN_PASSWORD_LENGTH })
      : t(`password.score${result.score}`)
    : t('password.requirements', { min: MIN_PASSWORD_LENGTH });

  return (
    <>
      <Field
        label={t(labelKey)}
        type="password"
        autoComplete="new-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        required
        hint={
          <span
            className="fd-strength"
            data-score={result ? result.score : undefined}
            data-ok={result?.ok}
          >
            <meter min={0} max={4} value={result?.score ?? 0} aria-hidden="true" />
            <span aria-live="polite">{strengthLabel}</span>
          </span>
        }
      />
      <Field
        label={t('password.confirm')}
        type="password"
        autoComplete="new-password"
        value={confirm}
        onChange={(e) => setConfirm(e.target.value)}
        required
        error={confirm.length > 0 && !matches ? t('password.mismatch') : null}
      />
    </>
  );
}

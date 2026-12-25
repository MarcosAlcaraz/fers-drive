import { encode } from 'uqr';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Field } from './Form';

/** QR generado localmente (sin servicios externos), dibujado como un único path SVG. */
export function QrCode({ value, label }: { value: string; label: string }) {
  const { path, size } = useMemo(() => {
    const qr = encode(value, { ecc: 'M', border: 2 });
    let d = '';
    qr.data.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark) d += `M${x} ${y}h1v1h-1z`;
      }),
    );
    return { path: d, size: qr.size };
  }, [value]);
  return (
    <svg
      className="fd-qr"
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

/** Alta de TOTP: QR + secreto para teclearlo a mano + primer código. */
export function TotpSetup({
  secret,
  uri,
  busy,
  error,
  onSubmit,
  submitLabel,
}: {
  secret: string;
  uri: string;
  busy: boolean;
  error: string | null;
  onSubmit: (code: string) => void;
  submitLabel: string;
}) {
  const { t } = useTranslation();
  const [code, setCode] = useState('');
  const grouped = secret.match(/.{1,4}/g)?.join(' ') ?? secret;
  return (
    <form
      className="fd-form"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(code.trim());
      }}
    >
      <p>{t('totp.explain')}</p>
      <div className="fd-totp">
        <QrCode value={uri} label={t('totp.qrLabel')} />
        <div>
          <p className="fd-hint">{t('totp.manual')}</p>
          <code className="fd-secret" data-testid="totp-secret" data-secret={secret}>
            {grouped}
          </code>
        </div>
      </div>
      <Field
        label={t('totp.code')}
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="\d{6}"
        maxLength={6}
        value={code}
        onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
        error={error}
        required
      />
      <div className="fd-actions">
        <button type="submit" className="fd-button" disabled={busy || code.length !== 6}>
          {submitLabel}
        </button>
      </div>
    </form>
  );
}

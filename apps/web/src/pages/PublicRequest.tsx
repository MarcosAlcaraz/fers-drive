/**
 * Página pública de una solicitud de archivos (`/r/:id#pk_req‖secreto`, change 11): sin cuenta.
 * El título se descifra con el secreto del fragmento; los archivos se cifran aquí para la `pk_req`
 * del fragmento. No se muestra nada de la cuenta del dueño (ni su cuota ni lo ya recibido).
 */
import { type PublicRequestInfo, fromBase64Url } from '@fers-drive/shared';
import { CheckCircle2, Inbox, Upload } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router';
import { ApiError } from '../api';
import { Spinner, useErrorMessage } from '../components/Form';
import { Turnstile } from '../components/Turnstile';
import { getCrypto } from '../crypto/instance';
import { formatBytes } from '../drive/fileTypes';
import { useAuthConfig } from '../instance';
import { RequestUploader, requestInfo } from '../public/request-upload';

type Phase =
  | { kind: 'loading' }
  | { kind: 'ready'; info: PublicRequestInfo; title: string; uploader: RequestUploader }
  | { kind: 'error'; message: string };

interface Row {
  name: string;
  size: number;
  sent: number;
  state: 'waiting' | 'uploading' | 'done' | 'error';
  error?: string;
}

export function PublicRequestPage() {
  const { t, i18n } = useTranslation();
  const errorMessage = useErrorMessage();
  const config = useAuthConfig();
  const { id = '' } = useParams();
  const fragment = useMemo(() => window.location.hash.slice(1), []);
  const badUrl = !/^[A-Za-z0-9_-]{86}$/.test(fragment);
  const [phase, setPhase] = useState<Phase>(() =>
    badUrl ? { kind: 'error', message: t('publicRequest.badUrl') } : { kind: 'loading' },
  );
  const [sender, setSender] = useState('');
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [turnstile, setTurnstile] = useState<string | null>(null);
  const [turnstileKey, setTurnstileKey] = useState(0);
  const onToken = useCallback((token: string | null) => setTurnstile(token), []);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (badUrl) return;
    void (async () => {
      try {
        const info = await requestInfo(id);
        const opened = await getCrypto().call('openRequestFragment', {
          fragment,
          requestId: id,
          encTitle: fromBase64Url(info.encTitle),
        });
        setPhase({
          kind: 'ready',
          info,
          title: opened.title,
          uploader: new RequestUploader(id, opened.pkReq, fragment),
        });
      } catch (e) {
        if (e instanceof ApiError && e.code === 'request_closed') {
          setPhase({ kind: 'error', message: t('publicRequest.closed') });
        } else if (e instanceof ApiError && e.code === 'not_found') {
          setPhase({ kind: 'error', message: t('publicRequest.notFound') });
        } else if (e instanceof ApiError) {
          setPhase({ kind: 'error', message: errorMessage(e) });
        } else {
          // El título no abre con el secreto de la URL: URL mal copiada o manipulada.
          setPhase({ kind: 'error', message: t('publicRequest.badUrl') });
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, fragment, badUrl]);

  if (phase.kind === 'loading') return <Spinner label={t('publicRequest.opening')} />;
  if (phase.kind === 'error') {
    return (
      <section className="fd-card fd-public" data-testid="public-request-error">
        <h1>{t('publicRequest.unavailable')}</h1>
        <p className="fd-alert" role="alert">
          {phase.message}
        </p>
      </section>
    );
  }
  const { info, title, uploader } = phase;
  const needsTurnstile = Boolean(config?.turnstileSiteKey) && !uploader.started;

  const send = (e: FormEvent) => {
    e.preventDefault();
    const files = [...(input.current?.files ?? [])];
    if (busy || files.length === 0) return;
    setBusy(true);
    setError(null);
    const start = rows.length;
    setRows((r) => [
      ...r,
      ...files.map((f) => ({ name: f.name, size: f.size, sent: 0, state: 'waiting' as const })),
    ]);
    const patch = (i: number, p: Partial<Row>) =>
      setRows((r) => r.map((row, j) => (j === start + i ? { ...row, ...p } : row)));
    void (async () => {
      try {
        if (!uploader.started) {
          await uploader.start(turnstile ?? undefined);
        }
        for (const [i, file] of files.entries()) {
          patch(i, { state: 'uploading' });
          try {
            await uploader.upload(file, {
              sender: info.askName ? sender.trim() || undefined : undefined,
              onProgress: (sent) => patch(i, { sent }),
            });
            patch(i, { state: 'done', sent: file.size });
          } catch (err) {
            patch(i, {
              state: 'error',
              error:
                err instanceof ApiError && err.code === 'quota_exceeded'
                  ? t('publicRequest.noSpace')
                  : errorMessage(err),
            });
            if (err instanceof ApiError && ['request_closed', 'request_full'].includes(err.code)) {
              break;
            }
          }
        }
        if (input.current) input.current.value = '';
      } catch (err) {
        // Sesión rechazada por la prueba del fragmento: la URL está mal copiada o manipulada.
        setError(
          err instanceof ApiError && err.code === 'invalid_credentials'
            ? t('publicRequest.badUrl')
            : errorMessage(err),
        );
        setTurnstileKey((k) => k + 1);
        setTurnstile(null);
        setRows((r) => r.slice(0, start));
      } finally {
        setBusy(false);
      }
    })();
  };

  return (
    <section className="fd-card fd-public" data-testid="public-request">
      <h1 className="fd-public__title">
        <Inbox size={20} aria-hidden="true" />
        <span data-testid="public-request-title">{title}</span>
      </h1>
      <p className="fd-hint">{t('publicRequest.intro')}</p>
      <p className="fd-hint">
        {t('publicRequest.limits', {
          files: info.maxFiles,
          size: formatBytes(info.maxBytes, i18n.language),
          date: new Date(info.expiresAt).toLocaleDateString(i18n.language),
        })}
      </p>
      <form className="fd-form" onSubmit={send}>
        {info.askName && (
          <label className="fd-field">
            <span>{t('publicRequest.yourName')}</span>
            <input
              className="fd-input"
              value={sender}
              maxLength={100}
              autoComplete="name"
              onChange={(e) => setSender(e.target.value)}
              data-testid="public-request-name"
            />
          </label>
        )}
        <label className="fd-field">
          <span>{t('publicRequest.files')}</span>
          <input
            ref={input}
            type="file"
            multiple
            className="fd-input"
            data-testid="public-request-files"
          />
        </label>
        {needsTurnstile && (
          <Turnstile
            action="request"
            key={turnstileKey}
            siteKey={config?.turnstileSiteKey ?? null}
            origin={config?.turnstileOrigin ?? null}
            onToken={onToken}
          />
        )}
        {error && (
          <p className="fd-alert" role="alert" data-testid="public-request-error-msg">
            {error}
          </p>
        )}
        <div className="fd-actions">
          <button
            type="submit"
            className="fd-button"
            disabled={busy || (needsTurnstile && !turnstile)}
            data-testid="public-request-send"
          >
            <Upload size={18} aria-hidden="true" /> {t('publicRequest.send')}
          </button>
        </div>
      </form>
      {rows.length > 0 && (
        <ul className="fd-public__list" data-testid="public-request-rows">
          {rows.map((r, i) => (
            <li key={i} className="fd-public__item" data-state={r.state} data-testid="upload-row">
              <span className="fd-public__name">
                {r.state === 'done' && <CheckCircle2 size={18} aria-hidden="true" />} {r.name}
              </span>
              <span className="fd-hint">
                {r.state === 'error'
                  ? r.error
                  : r.state === 'done'
                    ? t('publicRequest.sent')
                    : `${formatBytes(r.sent, i18n.language)} / ${formatBytes(r.size, i18n.language)}`}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

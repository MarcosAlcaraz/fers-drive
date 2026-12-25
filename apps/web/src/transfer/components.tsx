import { ChevronDown, ChevronUp, ListChecks, X } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import type { UploadManager, UploadTask } from './uploader';
import type { DuplicateChoice } from './pick';
import type { MediaSource_ } from './sw-bridge';

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

/**
 * Bandeja de subidas flotante (abajo a la derecha, como Drive): progreso, pausa, reanudar,
 * cancelar, reintentar y reelegir el archivo; se puede plegar y cerrar al terminar.
 */
export function UploadTray({ manager }: { manager: UploadManager }) {
  const { t } = useTranslation();
  const [collapsed, setCollapsed] = useState(false);
  const tasks = useSyncExternalStore(
    (fn) => manager.subscribe(fn),
    () => manager.snapshot(),
  );
  if (tasks.length === 0) return null;
  const finished = tasks.some((x) => x.status === 'done' || x.status === 'cancelled');
  const active = tasks.filter(
    (x) => x.status === 'uploading' || x.status === 'queued' || x.status === 'paused',
  ).length;
  const done = tasks.filter((x) => x.status === 'done').length;
  const total = tasks.filter((x) => x.status !== 'cancelled').length;
  const allFinished = tasks.every((x) => x.status === 'done' || x.status === 'cancelled');
  return (
    <section
      className={`fd-tray${collapsed ? ' fd-tray--collapsed' : ''}`}
      aria-labelledby="tray-title"
      data-testid="upload-tray"
    >
      <div className="fd-tray__head">
        <h2 id="tray-title" className="fd-tray__title" aria-live="polite">
          {active > 0
            ? t('uploads.uploadingProgress', { current: Math.min(done + 1, total), total })
            : t('uploads.doneCount', { count: done })}
        </h2>
        {finished && (
          <button
            type="button"
            className="fd-icon-button fd-icon-button--on-dark"
            aria-label={t('uploads.clear')}
            title={t('uploads.clear')}
            onClick={() => manager.clearFinished()}
          >
            <ListChecks size={20} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          className="fd-icon-button fd-icon-button--on-dark"
          aria-expanded={!collapsed}
          aria-label={collapsed ? t('uploads.expand') : t('uploads.collapse')}
          title={collapsed ? t('uploads.expand') : t('uploads.collapse')}
          onClick={() => setCollapsed((v) => !v)}
        >
          {collapsed ? (
            <ChevronUp size={20} aria-hidden="true" />
          ) : (
            <ChevronDown size={20} aria-hidden="true" />
          )}
        </button>
        {allFinished && (
          <button
            type="button"
            className="fd-icon-button fd-icon-button--on-dark"
            aria-label={t('uploads.close')}
            title={t('uploads.close')}
            onClick={() => manager.clearFinished()}
          >
            <X size={20} aria-hidden="true" />
          </button>
        )}
      </div>
      <ul className="fd-tray__list" hidden={collapsed}>
        {tasks.map((task) => (
          <TrayItem key={task.id} task={task} manager={manager} />
        ))}
      </ul>
    </section>
  );
}

function TrayItem({ task, manager }: { task: UploadTask; manager: UploadManager }) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const [note, setNote] = useState<string | null>(null);
  const pct =
    task.size > 0 ? Math.round((task.sent / task.size) * 100) : task.status === 'done' ? 100 : 0;
  return (
    <li
      className="fd-tray__item"
      data-testid="upload-task"
      data-status={task.status}
      data-name={task.name}
      data-waiting={task.waiting ? 'true' : undefined}
    >
      <span className="fd-tray__name">{task.name}</span>
      <progress
        className="fd-tray__progress"
        max={100}
        value={pct}
        aria-label={t('uploads.progress', { name: task.name })}
      />
      <span className="fd-tray__status" aria-live="polite">
        {task.waiting && task.status === 'uploading'
          ? t('uploads.status.waiting')
          : t(`uploads.status.${task.status}`)}{' '}
        · {formatBytes(task.sent)} / {formatBytes(task.size)}
        {task.error ? ` · ${t(`errors.${task.error}`, { defaultValue: t('errors.generic') })}` : ''}
      </span>
      {task.status === 'needs_file' && <span className="fd-hint">{t('uploads.needsFile')}</span>}
      {note && <span className="fd-hint">{note}</span>}
      <span className="fd-tray__actions">
        {(task.status === 'uploading' || task.status === 'queued') && (
          <button
            type="button"
            className="fd-button fd-button--text"
            onClick={() => manager.pause(task.id)}
          >
            {t('uploads.pause')}
          </button>
        )}
        {task.status === 'paused' && (
          <button
            type="button"
            className="fd-button fd-button--text"
            onClick={() => manager.resume(task.id)}
          >
            {t('uploads.resume')}
          </button>
        )}
        {task.status === 'error' && (
          <button
            type="button"
            className="fd-button fd-button--text"
            onClick={() => manager.retry(task.id)}
          >
            {t('uploads.retry')}
          </button>
        )}
        {task.status === 'needs_file' && (
          <>
            <input
              ref={input}
              type="file"
              hidden
              data-testid="resume-file-input"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (!file) return;
                const how = manager.provideFile(task.id, file);
                if (how === 'new_version') setNote(t('uploads.newVersionNote'));
              }}
            />
            <button
              type="button"
              className="fd-button fd-button--tonal"
              onClick={() => input.current?.click()}
            >
              {t('uploads.chooseFile')}
            </button>
          </>
        )}
        {task.status !== 'done' && task.status !== 'cancelled' && (
          <button
            type="button"
            className="fd-button fd-button--text"
            onClick={() => void manager.cancel(task.id)}
          >
            {t('uploads.cancel')}
          </button>
        )}
      </span>
    </li>
  );
}

export interface DuplicateQuestion {
  name: string;
  /** Se puede reemplazar (el existente es un archivo, no una carpeta). */
  canReplace: boolean;
  resolve: (answer: { choice: DuplicateChoice; applyAll: boolean } | null) => void;
}

/** «Ya existe un elemento con este nombre»: reemplazar (nueva versión) o conservar ambos. */
export function DuplicateDialog({ question }: { question: DuplicateQuestion }) {
  const { t } = useTranslation();
  const [choice, setChoice] = useState<DuplicateChoice>(question.canReplace ? 'replace' : 'keep');
  const [applyAll, setApplyAll] = useState(false);
  return (
    <div className="fd-dialog-backdrop">
      <div
        className="fd-dialog fd-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dup-title"
        data-testid="duplicate-dialog"
      >
        <h3 id="dup-title">{t('duplicate.title', { name: question.name })}</h3>
        <fieldset className="fd-fieldset">
          <legend className="fd-visually-hidden">{t('duplicate.legend')}</legend>
          <label className="fd-check">
            <input
              type="radio"
              name="dup"
              checked={choice === 'replace'}
              disabled={!question.canReplace}
              onChange={() => setChoice('replace')}
            />
            {t('duplicate.replace')}
          </label>
          <label className="fd-check">
            <input
              type="radio"
              name="dup"
              checked={choice === 'keep'}
              onChange={() => setChoice('keep')}
            />
            {t('duplicate.keep')}
          </label>
          <label className="fd-check">
            <input
              type="checkbox"
              checked={applyAll}
              onChange={(e) => setApplyAll(e.target.checked)}
            />
            {t('duplicate.applyAll')}
          </label>
        </fieldset>
        <div className="fd-actions">
          <button
            type="button"
            className="fd-button fd-button--text"
            onClick={() => question.resolve(null)}
          >
            {t('duplicate.cancel')}
          </button>
          <button
            type="button"
            className="fd-button"
            autoFocus
            onClick={() => question.resolve({ choice, applyAll })}
          >
            {t('duplicate.continue')}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Reproductor mínimo de audio/vídeo (el visor completo llega con las vistas previas, 13). */
export function MediaPlayer({
  source,
  name,
  onClose,
}: {
  source: MediaSource_;
  name: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  useEffect(() => () => source.close(), [source]);
  const isVideo = source.mime.startsWith('video/');
  return (
    <div className="fd-player fd-card" data-testid="media-player" data-via={source.via}>
      <div className="fd-section-head">
        <strong>{name}</strong>
        <button type="button" className="fd-button fd-button--text" onClick={onClose}>
          {t('player.close')}
        </button>
      </div>
      {isVideo ? (
        <video className="fd-player__media" src={source.url} controls data-testid="media-element" />
      ) : (
        <audio className="fd-player__media" src={source.url} controls data-testid="media-element" />
      )}
    </div>
  );
}

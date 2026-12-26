import type { SyncNode } from '@fers-drive/shared';
import { ChevronLeft, ChevronRight, Folder } from 'lucide-react';
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DriveStore } from './store';
import { Modal } from './ui';

/** Crear carpeta o renombrar: el nombre llega seleccionado sin la extensión. */
export function NameDialog({
  title,
  label,
  initial,
  selectLength,
  submitLabel,
  onSubmit,
  onClose,
  testId,
}: {
  title: string;
  label: string;
  initial: string;
  selectLength: number;
  submitLabel: string;
  onSubmit: (name: string) => Promise<void>;
  onClose: () => void;
  testId: string;
}) {
  const { t } = useTranslation();
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.setSelectionRange(0, selectLength);
  }, [selectLength]);
  const name = value.trim();
  const invalid = name === '.' || name === '..' || name.includes('/');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name || invalid || busy) return;
    setBusy(true);
    void onSubmit(name).finally(() => setBusy(false));
  };
  return (
    <Modal title={title} onClose={onClose} testId={testId} size="sm" initialFocus="input">
      <form id={`${testId}-form`} onSubmit={submit} className="fd-form">
        <div className="fd-form-field">
          <label htmlFor={`${testId}-input`} className="fd-visually-hidden">
            {label}
          </label>
          <input
            ref={input}
            id={`${testId}-input`}
            className="fd-input"
            aria-label={label}
            value={value}
            maxLength={255}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? `${testId}-err` : undefined}
            onChange={(e) => setValue(e.target.value)}
          />
          {invalid && (
            <div id={`${testId}-err`} className="fd-field-error">
              {t('explorer.invalidName')}
            </div>
          )}
        </div>
        <div className="fd-actions">
          <button type="button" className="fd-button fd-button--text" onClick={onClose}>
            {t('admin.cancel')}
          </button>
          <button type="submit" className="fd-button" disabled={busy || !name || invalid}>
            {submitLabel}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Confirmación (eliminar definitivamente, vaciar papelera). */
export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  danger = true,
  onConfirm,
  onClose,
  testId,
}: {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
  onClose: () => void;
  testId: string;
}) {
  const { t } = useTranslation();
  return (
    <Modal
      title={title}
      onClose={onClose}
      testId={testId}
      size="sm"
      initialFocus=".fd-modal__actions .fd-button--text"
      actions={
        <>
          <button type="button" className="fd-button fd-button--text" onClick={onClose}>
            {t('admin.cancel')}
          </button>
          <button
            type="button"
            className={`fd-button${danger ? ' fd-button--danger' : ''}`}
            onClick={() => {
              onClose();
              onConfirm();
            }}
          >
            {confirmLabel}
          </button>
        </>
      }
    >
      <p className="fd-modal__text">{body}</p>
    </Modal>
  );
}

/**
 * «Mover a»: navegador de carpetas (nombres descifrados en el worker). No deja entrar en los
 * elementos que se mueven ni en su subárbol.
 */
export function MoveDialog({
  store,
  ids,
  startId,
  names,
  onMove,
  onClose,
  title: customTitle,
  confirmLabel,
  canChoose,
  testId = 'move-dialog',
}: {
  store: DriveStore;
  ids: string[];
  startId: string;
  names: (id: string) => string;
  onMove: (targetId: string) => void;
  onClose: () => void;
  /** Para elegir destino sin mover nada (change 21, «Subir a…»): título y botón propios. */
  title?: string;
  confirmLabel?: string;
  /** ¿Se puede elegir esta carpeta? (p. ej. solo donde se puede escribir). */
  canChoose?: (folderId: string) => boolean;
  testId?: string;
}) {
  const { t, i18n } = useTranslation();
  const [at, setAt] = useState(startId);
  const [tick, setTick] = useState(0);
  const moving = useMemo(() => new Set(ids), [ids]);
  const folders = useMemo(
    () =>
      store
        .children(at)
        .filter((n) => n.type === 'folder' && !moving.has(n.id))
        .sort((a, b) =>
          (store.peekName(a.id) ?? '').localeCompare(store.peekName(b.id) ?? '', i18n.language, {
            numeric: true,
          }),
        ),
    // tick: nombres recién descifrados.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, at, moving, i18n.language, tick],
  );
  const chain = useMemo(() => [...store.ancestry(at).chain].reverse(), [store, at]);
  useEffect(() => {
    let cancelled = false;
    const nodes = [...store.children(at), ...store.ancestry(at).chain];
    void Promise.all(nodes.map((n) => store.name(n.id))).then(() => {
      if (!cancelled) setTick((x) => x + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [store, at]);
  const allHere = ids.length > 0 && ids.every((id) => store.nodes.get(id)?.parentId === at);
  const blocked = allHere || (canChoose ? !canChoose(at) : false);
  const parent = chain.length > 1 ? chain[chain.length - 2] : null;
  const title = customTitle
    ? customTitle
    : ids.length === 1
      ? t('explorer.moveDialog.titleOne', { name: names(ids[0]!) })
      : t('explorer.moveDialog.titleMany', { count: ids.length });
  return (
    <Modal
      title={title}
      onClose={onClose}
      testId={testId}
      size="md"
      actions={
        <>
          <button type="button" className="fd-button fd-button--text" onClick={onClose}>
            {t('admin.cancel')}
          </button>
          <button
            type="button"
            className="fd-button"
            disabled={blocked}
            onClick={() => {
              onMove(at);
              onClose();
            }}
            data-testid="move-confirm"
          >
            {confirmLabel ?? t('explorer.moveDialog.moveHere')}
          </button>
        </>
      }
    >
      <div className="fd-move__head">
        <button
          type="button"
          className="fd-icon-button"
          disabled={!parent}
          aria-label={t('explorer.moveDialog.up')}
          title={t('explorer.moveDialog.up')}
          onClick={() => parent && setAt(parent.id)}
        >
          <ChevronLeft size={20} aria-hidden="true" />
        </button>
        <nav className="fd-move__path" aria-label={t('drive.breadcrumbs')}>
          {chain.map((n, i) => (
            <span key={n.id}>
              {i > 0 && <ChevronRight size={14} aria-hidden="true" />}
              {i === chain.length - 1 ? (
                <strong>{names(n.id)}</strong>
              ) : (
                <button type="button" className="fd-link-button" onClick={() => setAt(n.id)}>
                  {names(n.id)}
                </button>
              )}
            </span>
          ))}
        </nav>
      </div>
      {folders.length === 0 ? (
        <p className="fd-hint fd-move__empty">{t('explorer.moveDialog.noFolders')}</p>
      ) : (
        <ul className="fd-move__list" aria-label={t('explorer.moveDialog.folders')}>
          {folders.map((f: SyncNode) => (
            <li key={f.id}>
              <button
                type="button"
                className="fd-move__folder"
                onClick={() => setAt(f.id)}
                data-testid="move-folder"
                data-name={names(f.id)}
              >
                <Folder size={20} aria-hidden="true" className="fd-move__icon" />
                <span>{names(f.id)}</span>
                <ChevronRight size={18} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

export const SHORTCUTS: { keys: string[]; action: string }[] = [
  { keys: ['↑', '↓', '←', '→'], action: 'navigate' },
  { keys: ['Shift', '↑ ↓'], action: 'extend' },
  { keys: ['Ctrl/⌘', 'clic'], action: 'toggle' },
  { keys: ['Espacio'], action: 'space' },
  { keys: ['Enter'], action: 'open' },
  { keys: ['Alt', '↑'], action: 'parent' },
  { keys: ['Ctrl/⌘', 'A'], action: 'selectAll' },
  { keys: ['Esc'], action: 'clear' },
  { keys: ['F2'], action: 'rename' },
  { keys: ['Supr'], action: 'trash' },
  { keys: ['Shift', 'F10'], action: 'menu' },
  { keys: ['Shift', 'N'], action: 'newFolder' },
  { keys: ['/'], action: 'search' },
  { keys: ['?'], action: 'help' },
];

export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Modal
      title={t('explorer.shortcuts.title')}
      onClose={onClose}
      testId="shortcuts-dialog"
      size="md"
    >
      <dl className="fd-shortcuts">
        {SHORTCUTS.map((s) => (
          <div key={s.action} className="fd-shortcuts__row">
            <dt>
              {s.keys.map((k) => (
                <kbd key={k}>
                  {k === 'Espacio'
                    ? t('explorer.shortcuts.spaceKey')
                    : k === 'clic'
                      ? t('explorer.shortcuts.click')
                      : k === 'Supr'
                        ? t('explorer.shortcuts.deleteKey')
                        : k}
                </kbd>
              ))}
            </dt>
            <dd>{t(`explorer.shortcuts.${s.action}`)}</dd>
          </div>
        ))}
      </dl>
    </Modal>
  );
}

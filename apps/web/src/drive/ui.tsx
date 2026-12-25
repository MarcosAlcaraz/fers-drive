/**
 * Piezas de interfaz del explorador: menú (contextual y desplegable), diálogo modal con foco
 * atrapado y avisos (toasts) con «Deshacer». Sin estilos en línea en el HTML: la posición se
 * fija por CSSOM (permitido por `style-src 'self'`).
 */
import type { LucideIcon } from 'lucide-react';
import { X } from 'lucide-react';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

export interface MenuEntry {
  id: string;
  label: string;
  icon?: LucideIcon;
  onSelect: () => void;
  disabled?: boolean;
  danger?: boolean;
  separatorBefore?: boolean;
  shortcut?: string;
}

export type MenuAnchor = { x: number; y: number } | { rect: DOMRect; align?: 'start' | 'end' };

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Menú con `role=menu`: flechas, Inicio/Fin, Intro, Esc; se cierra al pulsar fuera. */
export function Menu({
  entries,
  anchor,
  onClose,
  label,
  testId,
}: {
  entries: MenuEntry[];
  anchor: MenuAnchor;
  onClose: () => void;
  label: string;
  testId?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const restore = useRef<Element | null>(null);

  useLayoutEffect(() => {
    restore.current = document.activeElement;
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let x: number;
    let y: number;
    if ('rect' in anchor) {
      x = anchor.align === 'end' ? anchor.rect.right - w : anchor.rect.left;
      y = anchor.rect.bottom + 4;
      if (y + h > vh - 8) y = Math.max(8, anchor.rect.top - h - 4);
    } else {
      x = anchor.x;
      y = anchor.y;
      if (y + h > vh - 8) y = Math.max(8, y - h);
    }
    x = Math.min(Math.max(8, x), Math.max(8, vw - w - 8));
    y = Math.min(Math.max(8, y), Math.max(8, vh - h - 8));
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    el.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();
  }, [anchor]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onScroll = (e: Event) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('resize', onClose);
    document.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('resize', onClose);
      document.removeEventListener('scroll', onScroll, true);
      const prev = restore.current;
      if (prev instanceof HTMLElement && prev.isConnected) prev.focus();
    };
  }, [onClose]);

  const onKeyDown = (e: ReactKeyboardEvent) => {
    const items = [
      ...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? []),
    ];
    const i = items.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => {
      e.preventDefault();
      items[(n + items.length) % items.length]?.focus();
    };
    if (e.key === 'ArrowDown') go(i + 1);
    else if (e.key === 'ArrowUp') go(i - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(items.length - 1);
    else if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else e.stopPropagation();
  };

  return (
    <div
      ref={ref}
      className="fd-menu"
      role="menu"
      aria-label={label}
      data-testid={testId}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
    >
      {entries.map((entry) => (
        <div key={entry.id} role="none">
          {entry.separatorBefore && <hr className="fd-menu__sep" />}
          <button
            type="button"
            role="menuitem"
            className={`fd-menu__item${entry.danger ? ' fd-menu__item--danger' : ''}`}
            disabled={entry.disabled}
            data-action={entry.id}
            onClick={() => {
              onClose();
              entry.onSelect();
            }}
          >
            {entry.icon ? <entry.icon size={18} aria-hidden="true" /> : <span />}
            <span className="fd-menu__label">{entry.label}</span>
            {entry.shortcut && (
              <kbd className="fd-menu__kbd" aria-hidden="true">
                {entry.shortcut}
              </kbd>
            )}
          </button>
        </div>
      ))}
    </div>
  );
}

/** Diálogo modal: foco dentro (Tab circular), Esc cierra, devuelve el foco al cerrar. */
export function Modal({
  title,
  onClose,
  children,
  actions,
  testId,
  size = 'md',
  initialFocus,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  actions?: ReactNode;
  testId?: string;
  size?: 'sm' | 'md' | 'lg';
  /** Selector del elemento que recibe el foco al abrir (si no, el primero enfocable). */
  initialFocus?: string;
}) {
  const { t } = useTranslation();
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const prev = document.activeElement;
    const el = ref.current;
    const first =
      (initialFocus ? el?.querySelector<HTMLElement>(initialFocus) : null) ??
      el?.querySelector<HTMLElement>(`.fd-modal__body ${FOCUSABLE}`) ??
      el?.querySelector<HTMLElement>(FOCUSABLE);
    first?.focus();
    return () => {
      if (prev instanceof HTMLElement && prev.isConnected) prev.focus();
    };
    // Solo al abrir.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== 'Tab') {
      e.stopPropagation();
      return;
    }
    const items = [...(ref.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
    if (items.length === 0) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  return (
    <div
      className="fd-modal-backdrop"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        className={`fd-modal fd-modal--${size}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        data-testid={testId}
        onKeyDown={onKeyDown}
      >
        <div className="fd-modal__head">
          <h2 id={`${id}-title`} className="fd-modal__title">
            {title}
          </h2>
          <button
            type="button"
            className="fd-icon-button"
            aria-label={t('explorer.close')}
            title={t('explorer.close')}
            onClick={onClose}
          >
            <X size={20} aria-hidden="true" />
          </button>
        </div>
        <div className="fd-modal__body">{children}</div>
        {actions && <div className="fd-modal__actions">{actions}</div>}
      </div>
    </div>
  );
}

export interface Toast {
  id: number;
  message: string;
  undo?: () => void;
  kind?: 'info' | 'error';
}

let toastSeq = 0;

export function useToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const dismiss = useCallback((id: number) => {
    setToasts((list) => list.filter((x) => x.id !== id));
    const timer = timers.current.get(id);
    if (timer) clearTimeout(timer);
    timers.current.delete(id);
  }, []);
  const push = useCallback(
    (toast: Omit<Toast, 'id'>) => {
      const id = ++toastSeq;
      setToasts((list) => [...list.slice(-2), { ...toast, id }]);
      timers.current.set(
        id,
        setTimeout(() => dismiss(id), toast.undo ? 10_000 : 6_000),
      );
      return id;
    },
    [dismiss],
  );
  useEffect(() => {
    const map = timers.current;
    return () => {
      for (const timer of map.values()) clearTimeout(timer);
    };
  }, []);
  return { toasts, push, dismiss };
}

/** Avisos abajo a la izquierda (como Drive), anunciados con `aria-live`. */
export function ToastHost({ toasts, dismiss }: { toasts: Toast[]; dismiss: (id: number) => void }) {
  const { t } = useTranslation();
  return (
    <div className="fd-toasts" aria-live="polite" aria-relevant="additions" data-testid="toasts">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`fd-toast${toast.kind === 'error' ? ' fd-toast--error' : ''}`}
          role={toast.kind === 'error' ? 'alert' : 'status'}
          data-testid="toast"
        >
          <span className="fd-toast__msg">{toast.message}</span>
          {toast.undo && (
            <button
              type="button"
              className="fd-toast__action"
              onClick={() => {
                dismiss(toast.id);
                toast.undo?.();
              }}
            >
              {t('explorer.undo')}
            </button>
          )}
          <button
            type="button"
            className="fd-icon-button fd-icon-button--on-dark"
            aria-label={t('explorer.dismiss')}
            onClick={() => dismiss(toast.id)}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  );
}

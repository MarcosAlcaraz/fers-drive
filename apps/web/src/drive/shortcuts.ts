/** Atajos de teclado del explorador como función pura (se prueba sin DOM). */
export type NavKey = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight' | 'Home' | 'End';

export type Shortcut =
  | { action: 'nav'; key: NavKey; range: boolean; toggle: boolean }
  | {
      action:
        | 'open'
        | 'toggle'
        | 'selectAll'
        | 'clear'
        | 'rename'
        | 'trash'
        | 'menu'
        | 'search'
        | 'help'
        | 'parent'
        | 'newFolder';
    };

export interface KeyLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

export interface ShortcutContext {
  /** El foco está en un campo de texto, select o similar. */
  inField: boolean;
  /** El foco está en la lista (o en ningún sitio concreto). */
  listFocused: boolean;
}

const NAV = new Set<string>(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);

export function shortcutFor(e: KeyLike, ctx: ShortcutContext): Shortcut | null {
  if (ctx.inField) return null;
  const mod = Boolean(e.ctrlKey || e.metaKey);
  if (e.altKey && e.key === 'ArrowUp') return { action: 'parent' };
  if (e.altKey) return null;
  if (mod && (e.key === 'a' || e.key === 'A')) return { action: 'selectAll' };
  if (e.key === '?') return { action: 'help' };
  if (mod) {
    if (ctx.listFocused && NAV.has(e.key))
      return { action: 'nav', key: e.key as NavKey, range: Boolean(e.shiftKey), toggle: true };
    return null;
  }
  if (e.key === '/') return { action: 'search' };
  if (e.key === 'Escape') return { action: 'clear' };
  if (e.key === 'F2') return { action: 'rename' };
  if (e.key === 'Delete') return { action: 'trash' };
  if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) return { action: 'menu' };
  if (e.shiftKey && (e.key === 'N' || e.key === 'n')) return { action: 'newFolder' };
  if (!ctx.listFocused) return null;
  if (NAV.has(e.key))
    return { action: 'nav', key: e.key as NavKey, range: Boolean(e.shiftKey), toggle: false };
  if (e.key === 'Enter') return { action: 'open' };
  if (e.key === ' ') return { action: 'toggle' };
  return null;
}

/** ¿El evento viene de un campo donde las teclas escriben? */
export function isTextField(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (el as HTMLInputElement).type;
    return !['checkbox', 'radio', 'button', 'submit', 'reset', 'file'].includes(type);
  }
  return (el as HTMLElement).isContentEditable === true;
}

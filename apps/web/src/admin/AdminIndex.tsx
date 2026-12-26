import {
  DatabaseBackup,
  Gauge,
  HardDrive,
  type LucideIcon,
  MailPlus,
  ScrollText,
  ShieldCheck,
  Usb,
  Users,
} from 'lucide-react';
import { type MouseEvent, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type SignalKey, useAdminSignals } from './signals';

/**
 * Índice de secciones del panel de administración (change 23, D-042).
 * - Enlaces reales `#slug` (slugs estables en español); clic: desplazamiento suave (instantáneo con
 *   movimiento reducido), hash y foco en el título de la sección (`tabIndex=-1`).
 * - Sección activa con `IntersectionObserver` (sin escuchar `scroll`): la última cuyo título entró en
 *   el tercio superior de la vista; al llegar al final, la última.
 * - Enlace profundo (`/admin#respaldos`): se alinea con el título mientras las secciones de arriba
 *   terminan de cargar, hasta que el usuario se mueve.
 * - Puntos rojo/ámbar con las señales que publican Estado y Respaldos.
 */
export interface AdminSection {
  slug: string;
  /** `id` del `<h2>` de la sección (ya existente; lo usa `aria-labelledby`). */
  heading: string;
  label: string;
  icon: LucideIcon;
  signal?: SignalKey;
}

export const ADMIN_SECTIONS: readonly AdminSection[] = [
  { slug: 'estado', heading: 'status-title', label: 'status', icon: ShieldCheck, signal: 'status' },
  { slug: 'invitaciones', heading: 'inv-title', label: 'invitations', icon: MailPlus },
  { slug: 'usuarios', heading: 'users-title', label: 'users', icon: Users },
  { slug: 'uso', heading: 'usage-title', label: 'usage', icon: Gauge },
  { slug: 'almacenamiento', heading: 'storage-title', label: 'storage', icon: HardDrive },
  {
    slug: 'respaldos',
    heading: 'backups-title',
    label: 'backups',
    icon: DatabaseBackup,
    signal: 'backups',
  },
  { slug: 'importar', heading: 'import-title', label: 'import', icon: Usb },
  { slug: 'aviso', heading: 'notice-edit-title', label: 'notice', icon: ScrollText },
];

const FIRST = ADMIN_SECTIONS[0]!.slug;
const LAST = ADMIN_SECTIONS[ADMIN_SECTIONS.length - 1]!.slug;
/** Teclas con las que el usuario se desplaza: sueltan la sección elegida. */
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
/** Tiempo máximo que el enlace profundo sigue alineando mientras carga el contenido. */
const DEEP_LINK_MS = 10_000;

/**
 * Hash de la URL (sin depender del router) que solo cambia al cargar y con `hashchange` (enlace con
 * `#`, hash escrito a mano, atrás/adelante). El clic en el índice lo cambia con `replaceState`, que
 * no avisa: así el clic no vuelve a disparar el enlace profundo (salto instantáneo, foco de nuevo y
 * realineado) encima del desplazamiento suave.
 */
function useExternalHash(): string {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const onChange = () => setHash(window.location.hash);
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return hash;
}

/** Campos editables: sus teclas (espacio, flechas…) escriben o mueven el cursor, no desplazan. */
const isEditable = (target: EventTarget | null) =>
  target instanceof Element &&
  target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !==
    null;

const reducedMotion = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Contenedor que se desplaza (en la app, `.fd-main`); si no hay ninguno, el documento. */
function scrollParent(el: HTMLElement | null): HTMLElement | null {
  for (let node = el?.parentElement ?? null; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === 'auto' || overflowY === 'scroll') return node;
  }
  return null;
}

/**
 * Lleva el título arriba del contenedor que se desplaza (respetando su `scroll-margin-top`). No usa
 * `scrollIntoView`, que también desplazaría el documento y otros antepasados.
 */
function scrollToHeading(heading: HTMLElement, behavior: ScrollBehavior) {
  const margin = parseFloat(getComputedStyle(heading).scrollMarginTop) || 0;
  const scroller = scrollParent(heading);
  const offset = heading.getBoundingClientRect().top - margin;
  if (scroller) {
    const top = scroller.scrollTop + offset - scroller.getBoundingClientRect().top;
    scroller.scrollTo?.({ top, behavior });
  } else {
    window.scrollTo({ top: window.scrollY + offset, behavior });
  }
}

/** Sección activa según la posición actual (lecturas de layout, solo tras un aviso del observador). */
function activeFromLayout(content: HTMLElement): string {
  const scroller = scrollParent(content);
  const viewTop = scroller ? Math.max(0, scroller.getBoundingClientRect().top) : 0;
  const viewBottom = scroller
    ? Math.min(window.innerHeight, scroller.getBoundingClientRect().bottom)
    : window.innerHeight;
  const scrolled = scroller
    ? scroller.scrollTop > 0 && scroller.scrollHeight > scroller.clientHeight + 1
    : window.scrollY > 0;
  // Al final de la página (el final del contenido ya está a la vista), la última sección.
  const end = content.querySelector('[data-admin-end]');
  if (scrolled && end && end.getBoundingClientRect().top <= viewBottom + 2) return LAST;
  // Tercio superior de lo que se ve del contenedor (en la app, `.fd-main` bajo la barra).
  const line = viewTop + (viewBottom - viewTop) / 3;
  let active = FIRST;
  for (const s of ADMIN_SECTIONS) {
    const h = document.getElementById(s.heading);
    if (h && h.getBoundingClientRect().top <= line) active = s.slug;
  }
  return active;
}

/**
 * Llama a `onInteract` cuando el usuario se desplaza por su cuenta (rueda, dedo, teclas fuera de un
 * campo, barra) y a `onPointer` cuando toca o pulsa dentro del contenido (deja de realinear).
 */
function useUserScrollIntent(
  onInteract: () => void,
  onPointer: () => void,
  content: HTMLElement | null,
) {
  useEffect(() => {
    const scroller = scrollParent(content);
    const opts = { capture: true, passive: true } as const;
    const key = (e: KeyboardEvent) => {
      if (SCROLL_KEYS.has(e.key) && !isEditable(e.target)) onInteract();
    };
    // Arrastrar la barra de desplazamiento: el destino del puntero es el propio contenedor. Pulsar
    // dentro del contenido (un botón, un campo) solo detiene el realineado del enlace profundo.
    const pointer = (e: PointerEvent) => {
      if (e.target === scroller) onInteract();
      else if (e.target instanceof Node && content?.contains(e.target)) onPointer();
    };
    window.addEventListener('wheel', onInteract, opts);
    window.addEventListener('touchmove', onInteract, opts);
    window.addEventListener('keydown', key, opts);
    window.addEventListener('pointerdown', pointer, opts);
    return () => {
      window.removeEventListener('wheel', onInteract, opts);
      window.removeEventListener('touchmove', onInteract, opts);
      window.removeEventListener('keydown', key, opts);
      window.removeEventListener('pointerdown', pointer, opts);
    };
  }, [onInteract, onPointer, content]);
}

export function AdminIndex({ content }: { content: HTMLElement | null }) {
  const { t } = useTranslation();
  const signals = useAdminSignals();
  const hash = useExternalHash();
  const [active, setActive] = useState(FIRST);
  /** Sección elegida (clic o enlace profundo): manda sobre el cálculo hasta que el usuario se mueva. */
  const pinned = useRef<string | null>(null);
  /** Fin de la alineación del enlace profundo (si está en curso). */
  const stopAlign = useRef<(() => void) | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const frame = useRef(0);

  const recompute = useCallback(() => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      if (pinned.current || !content) return;
      setActive(activeFromLayout(content));
    });
  }, [content]);

  const release = useCallback(() => {
    stopAlign.current?.();
    if (!pinned.current) return;
    pinned.current = null;
    recompute();
  }, [recompute]);
  const stopAligning = useCallback(() => stopAlign.current?.(), []);
  useUserScrollIntent(release, stopAligning, content);

  // Observadores: uno con la vista entera (títulos o el final que entran o salen, también en
  // saltos grandes) y otro con el tercio superior (un título que cruza la línea).
  useEffect(() => {
    const root = content;
    if (!root || typeof IntersectionObserver !== 'function') return;
    const targets = [
      ...ADMIN_SECTIONS.map((s) => document.getElementById(s.heading)),
      root.querySelector('[data-admin-end]'),
    ].filter((el): el is HTMLElement => el !== null);
    // Raíz explícita: el contenedor que se desplaza (el margen se aplica a él, también en iframes).
    const scroller = scrollParent(root);
    const view = new IntersectionObserver(recompute, { root: scroller });
    const third = new IntersectionObserver(recompute, {
      root: scroller,
      rootMargin: '0px 0px -66.6% 0px',
    });
    for (const el of targets) {
      view.observe(el);
      third.observe(el);
    }
    return () => {
      view.disconnect();
      third.disconnect();
      cancelAnimationFrame(frame.current);
    };
  }, [content, recompute]);

  const goTo = useCallback((section: AdminSection, behavior: ScrollBehavior) => {
    const heading = document.getElementById(section.heading);
    if (!heading) return null;
    pinned.current = section.slug;
    setActive(section.slug);
    heading.focus({ preventScroll: true });
    scrollToHeading(heading, behavior);
    return heading;
  }, []);

  // Enlace profundo (al cargar o si cambia el hash desde fuera): ir a la sección tras pintar y
  // mantenerla alineada mientras crece el contenido de arriba (secciones que cargan tarde).
  useEffect(() => {
    // Los slugs son ASCII: basta comparar el hash tal cual (sin `decodeURIComponent`, que lanza
    // con un hash mal formado).
    const slug = hash.replace(/^#/, '');
    const section = ADMIN_SECTIONS.find((s) => s.slug === slug);
    const root = content;
    if (!section || !root) return;
    let done = false;
    let observer: ResizeObserver | null = null;
    const start = requestAnimationFrame(() => {
      const heading = goTo(section, 'auto');
      if (!heading || done || typeof ResizeObserver !== 'function') return;
      observer = new ResizeObserver(() => {
        if (!done) scrollToHeading(heading, 'auto');
      });
      observer.observe(root);
    });
    const timer = setTimeout(() => stop(), DEEP_LINK_MS);
    function stop() {
      done = true;
      cancelAnimationFrame(start);
      observer?.disconnect();
      clearTimeout(timer);
      if (stopAlign.current === stop) stopAlign.current = null;
    }
    stopAlign.current?.();
    stopAlign.current = stop;
    return stop;
  }, [hash, content, goTo]);

  // La pestaña o el elemento activo, siempre a la vista dentro del índice (centrado). Solo se
  // desplaza el propio índice, nunca la página. También cuando aparece un punto (cambia el ancho).
  useEffect(() => {
    const ul = list.current;
    const link = ul?.querySelector<HTMLElement>(`[data-slug="${active}"]`);
    if (!ul || !link) return;
    const behavior: ScrollBehavior = reducedMotion() ? 'auto' : 'smooth';
    if (ul.scrollWidth > ul.clientWidth + 1) {
      ul.scrollTo?.({ left: link.offsetLeft - (ul.clientWidth - link.offsetWidth) / 2, behavior });
    } else if (ul.scrollHeight > ul.clientHeight + 1) {
      ul.scrollTo?.({ top: link.offsetTop - (ul.clientHeight - link.offsetHeight) / 2, behavior });
    }
  }, [active, signals]);

  const onClick = (e: MouseEvent<HTMLAnchorElement>, section: AdminSection) => {
    // Abrir en otra pestaña o ventana sigue funcionando como un enlace normal.
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    stopAlign.current?.();
    if (!goTo(section, reducedMotion() ? 'auto' : 'smooth')) return;
    // Sin pasar por el router: cambia solo el hash (sin otra entrada en el historial ni recargas).
    window.history.replaceState(window.history.state, '', `#${section.slug}`);
  };

  return (
    <nav className="fd-admin-index" aria-label={t('admin.index.label')} data-testid="admin-index">
      <ul className="fd-admin-index__list" ref={list}>
        {ADMIN_SECTIONS.map((section) => {
          const Icon = section.icon;
          const level = section.signal ? signals[section.signal] : null;
          const current = active === section.slug;
          return (
            <li key={section.slug}>
              <a
                href={`#${section.slug}`}
                className={`fd-sidebar__link fd-admin-index__link${current ? ' fd-sidebar__link--active' : ''}`}
                aria-current={current ? 'location' : undefined}
                data-slug={section.slug}
                data-testid={`admin-index-${section.slug}`}
                onClick={(e) => onClick(e, section)}
              >
                <Icon size={20} aria-hidden="true" />
                <span className="fd-admin-index__label">{t(`admin.index.${section.label}`)}</span>
                {level && (
                  <>
                    <span
                      className="fd-admin-index__dot"
                      data-level={level}
                      data-testid={`admin-index-dot-${section.slug}`}
                      aria-hidden="true"
                    />
                    <span className="fd-visually-hidden">
                      {' '}
                      {t(`admin.index.dot.${section.signal}.${level}`)}
                    </span>
                  </>
                )}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

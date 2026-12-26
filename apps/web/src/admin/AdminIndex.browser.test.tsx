/**
 * Índice de secciones del panel (change 23, D-042) en un navegador real: IntersectionObserver,
 * ResizeObserver, desplazamiento y foco de verdad. Un contenedor con `overflow: auto` hace de
 * `.fd-main` y ocho secciones altas con los mismos `id` de título que el panel.
 */
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createI18n } from '../i18n';
import { ADMIN_SECTIONS, AdminIndex } from './AdminIndex';
import { AdminSignalsProvider, type SignalKey, type SignalLevel, useReportSignal } from './signals';

function Reporter({ signal, level }: { signal: SignalKey; level: SignalLevel }) {
  useReportSignal(signal, level);
  return null;
}

/** Panel de prueba: índice a la izquierda y secciones altas en un contenedor que se desplaza. */
function Harness({
  levels = {},
  short = false,
  extraTop = 0,
}: {
  levels?: Partial<Record<SignalKey, SignalLevel>>;
  short?: boolean;
  extraTop?: number;
}) {
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  return (
    <AdminSignalsProvider>
      <Reporter signal="status" level={levels.status ?? null} />
      <Reporter signal="backups" level={levels.backups ?? null} />
      <AdminIndex content={content} />
      {/* Hace de `.fd-main`: ocupa la vista entera y se desplaza. */}
      <div
        data-testid="scroller"
        ref={(el) => {
          if (el) {
            el.style.position = 'fixed';
            el.style.inset = '0';
            el.style.overflow = 'auto';
            // Sin el anclaje de desplazamiento del navegador: así se ve quién realinea (o no).
            el.style.overflowAnchor = 'none';
          }
        }}
      >
        <div ref={setContent}>
          <div
            data-testid="grow"
            ref={(el) => {
              if (el) el.style.height = `${extraTop}px`;
            }}
          />
          {ADMIN_SECTIONS.map((s, i) => (
            <section
              key={s.slug}
              ref={(el) => {
                // La última, corta: su título no puede llegar arriba; cuenta como activa al final.
                if (el)
                  el.style.height = short && i === ADMIN_SECTIONS.length - 1 ? '80px' : '700px';
              }}
            >
              <h2 id={s.heading} tabIndex={-1}>
                {s.slug}
              </h2>
            </section>
          ))}
          <div data-admin-end />
        </div>
      </div>
    </AdminSignalsProvider>
  );
}

function setup(props: Parameters<typeof Harness>[0] = {}, hash = '') {
  history.replaceState(null, '', `${location.pathname}${hash}`);
  const i18n = createI18n('es');
  return render(
    <I18nextProvider i18n={i18n}>
      <Harness {...props} />
    </I18nextProvider>,
  );
}

const current = () =>
  document.querySelector('[aria-current="location"]')?.getAttribute('data-slug') ?? null;
const link = (slug: string) =>
  document.querySelector<HTMLAnchorElement>(`[data-testid="admin-index-${slug}"]`)!;
const scroller = () => document.querySelector<HTMLElement>('[data-testid="scroller"]')!;
/** Posición del título respecto al borde superior del contenedor. */
const headingTop = (id: string) =>
  document.getElementById(id)!.getBoundingClientRect().top - scroller().getBoundingClientRect().top;

function reduceMotion(on: boolean) {
  const real = window.matchMedia.bind(window);
  vi.spyOn(window, 'matchMedia').mockImplementation((q: string) =>
    q.includes('prefers-reduced-motion') ? ({ matches: on } as MediaQueryList) : real(q),
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  history.replaceState(null, '', location.pathname);
});

describe('índice del panel de administración', () => {
  it('ocho enlaces reales con nombre accesible e icono, el primero activo', () => {
    setup();
    const links = document.querySelectorAll('[data-testid="admin-index"] a');
    expect(links).toHaveLength(8);
    expect([...links].map((a) => a.getAttribute('href'))).toEqual(
      ADMIN_SECTIONS.map((s) => `#${s.slug}`),
    );
    expect(link('estado').textContent).toBe('Estado y seguridad');
    expect(link('importar').textContent).toBe('Importar desde USB');
    expect(link('estado').querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(current()).toBe('estado');
    expect(link('estado').classList).toContain('fd-sidebar__link--active');
  });

  it('clic: hash, foco en el título, sección activa y desplazamiento (instantáneo con movimiento reducido)', async () => {
    reduceMotion(true);
    setup();
    act(() => link('respaldos').click());
    expect(location.hash).toBe('#respaldos');
    expect(document.activeElement?.id).toBe('backups-title');
    expect(current()).toBe('respaldos');
    expect(link('respaldos').getAttribute('aria-current')).toBe('location');
    expect(link('estado').hasAttribute('aria-current')).toBe(false);
    // Sin animación: ya está arriba en el mismo instante.
    expect(Math.abs(headingTop('backups-title'))).toBeLessThan(2);
  });

  it('clic con animación: desplazamiento suave hasta el título', async () => {
    reduceMotion(false);
    setup();
    act(() => link('usuarios').click());
    expect(document.activeElement?.id).toBe('users-title');
    await waitFor(() => expect(Math.abs(headingTop('users-title'))).toBeLessThan(2), {
      timeout: 3000,
    });
    expect(current()).toBe('usuarios');
  });

  it('clic suave: el hash nuevo no vuelve a disparar el enlace profundo (ni salto ni realineado)', async () => {
    reduceMotion(false);
    const view = setup();
    const scrollTo = vi.spyOn(scroller(), 'scrollTo');
    act(() => link('almacenamiento').click());
    expect(location.hash).toBe('#almacenamiento');
    await waitFor(() => expect(Math.abs(headingTop('storage-title'))).toBeLessThan(2), {
      timeout: 3000,
    });
    // Un único desplazamiento y suave: el enlace profundo habría añadido un salto (`auto`). Se miran
    // las llamadas y no la posición a medio camino, que depende de la velocidad de la máquina.
    expect(scrollTo.mock.calls.map(([o]) => (o as ScrollToOptions).behavior)).toEqual(['smooth']);
    expect(document.activeElement?.id).toBe('storage-title');
    // Lo de arriba crece: sin enlace profundo en marcha, nadie vuelve a alinear el título.
    view.rerender(
      <I18nextProvider i18n={createI18n('es')}>
        <Harness extraTop={900} />
      </I18nextProvider>,
    );
    await new Promise((r) => setTimeout(r, 200));
    expect(headingTop('storage-title')).toBeGreaterThan(800);
  });

  it('las teclas dentro de un campo no sueltan la sección elegida', async () => {
    reduceMotion(true);
    setup({ short: true });
    act(() => link('importar').click());
    act(() => {
      scroller().scrollTop = scroller().scrollHeight;
    });
    const input = document.createElement('input');
    document.body.append(input);
    input.focus();
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(current()).toBe('importar');
    input.remove();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'End' }));
    });
    await waitFor(() => expect(current()).toBe('aviso'));
  });

  it('pulsar dentro del contenido detiene el realineado del enlace profundo', async () => {
    const view = setup({}, '#respaldos');
    await waitFor(() => expect(Math.abs(headingTop('backups-title'))).toBeLessThan(2));
    act(() => {
      document
        .getElementById('users-title')!
        .dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    });
    view.rerender(
      <I18nextProvider i18n={createI18n('es')}>
        <Harness extraTop={900} />
      </I18nextProvider>,
    );
    await new Promise((r) => setTimeout(r, 200));
    expect(headingTop('backups-title')).toBeGreaterThan(800);
  });

  it('Intro sobre un enlace del índice navega igual que el clic', async () => {
    reduceMotion(true);
    setup();
    // Un enlace real: se enfoca con Tab y la tecla Intro lo activa como un `click` (la tecla de
    // verdad se prueba en el e2e; `vitest/browser` choca con los tipos de jest-dom).
    link('aviso').focus();
    expect(document.activeElement).toBe(link('aviso'));
    act(() => link('aviso').click());
    expect(document.activeElement?.id).toBe('notice-edit-title');
    expect(location.hash).toBe('#aviso');
  });

  it('desplazarse cambia la activa: título en el tercio superior; al final, la última', async () => {
    setup({ short: true });
    // El título de «usuarios» (1400 px) entra en el tercio superior del contenedor.
    act(() => {
      scroller().scrollTop = 1400 - window.innerHeight / 4;
    });
    await waitFor(() => expect(current()).toBe('usuarios'));
    // Aún por debajo del tercio: sigue la anterior.
    act(() => {
      scroller().scrollTop = 2100 - window.innerHeight / 2;
    });
    await waitFor(() => expect(current()).toBe('usuarios'));
    // Al final, la última (corta) aunque su título no llegue al tercio superior.
    act(() => {
      scroller().scrollTop = scroller().scrollHeight;
    });
    await waitFor(() => expect(current()).toBe('aviso'));
    // Volver arriba.
    act(() => {
      scroller().scrollTop = 0;
    });
    await waitFor(() => expect(current()).toBe('estado'));
  });

  it('la sección elegida manda hasta que el usuario se desplaza por su cuenta', async () => {
    reduceMotion(true);
    setup({ short: true });
    act(() => link('importar').click());
    // Aunque la página llegue al final (sin gesto del usuario), sigue la elegida.
    act(() => {
      scroller().scrollTop = scroller().scrollHeight;
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(current()).toBe('importar');
    // La rueda suelta la elección y vuelve a mandar la posición.
    act(() => {
      window.dispatchEvent(new WheelEvent('wheel', { deltaY: 10 }));
    });
    await waitFor(() => expect(current()).toBe('aviso'));
  });

  it('puntos rojo y ámbar con texto para lectores de pantalla', () => {
    setup({ levels: { status: 'error', backups: 'warn' } });
    const status = document.querySelector('[data-testid="admin-index-dot-estado"]')!;
    const backups = document.querySelector('[data-testid="admin-index-dot-respaldos"]')!;
    expect(status.getAttribute('data-level')).toBe('error');
    expect(status.getAttribute('aria-hidden')).toBe('true');
    expect(backups.getAttribute('data-level')).toBe('warn');
    expect(link('estado').querySelector('.fd-visually-hidden')?.textContent).toBe(
      ' (hay comprobaciones con errores)',
    );
    expect(link('respaldos').querySelector('.fd-visually-hidden')?.textContent).toBe(
      ' (no hay ningún destino de respaldo activo)',
    );
    expect(document.querySelectorAll('.fd-admin-index__dot')).toHaveLength(2);
  });

  it('sin señales, sin puntos; avisos de estado en ámbar', () => {
    const { unmount } = setup();
    expect(document.querySelectorAll('.fd-admin-index__dot')).toHaveLength(0);
    unmount();
    setup({ levels: { status: 'warn' } });
    expect(link('estado').querySelector('.fd-visually-hidden')?.textContent).toBe(
      ' (hay comprobaciones con avisos)',
    );
  });

  it('enlace profundo: va a la sección y la mantiene alineada mientras crece lo de arriba', async () => {
    const view = setup({}, '#respaldos');
    await waitFor(() => expect(current()).toBe('respaldos'));
    await waitFor(() => expect(Math.abs(headingTop('backups-title'))).toBeLessThan(2));
    expect(document.activeElement?.id).toBe('backups-title');
    // Una sección de arriba termina de cargar y crece 900 px: el título sigue en su sitio.
    view.rerender(
      <I18nextProvider i18n={createI18n('es')}>
        <Harness extraTop={900} />
      </I18nextProvider>,
    );
    await waitFor(() => expect(Math.abs(headingTop('backups-title'))).toBeLessThan(2));
    expect(current()).toBe('respaldos');
  });

  it('un cambio de hash desde fuera (hashchange) lleva a esa sección', async () => {
    setup();
    act(() => {
      location.hash = '#almacenamiento';
    });
    await waitFor(() => expect(current()).toBe('almacenamiento'));
    await waitFor(() => expect(Math.abs(headingTop('storage-title'))).toBeLessThan(2));
  });

  it('un hash desconocido o mal formado no mueve nada ni rompe', async () => {
    setup({}, '#%E0%A4%A');
    await new Promise((r) => setTimeout(r, 100));
    expect(scroller().scrollTop).toBe(0);
    expect(current()).toBe('estado');
  });
});

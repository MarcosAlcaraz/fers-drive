/** Margen tras levantar el dedo para que llegue el `click` de ese mismo gesto. */
export const RELEASE_CLICK_MS = 400;

/**
 * Descarta el `click` que el navegador lanza al soltar una pulsación larga, caiga donde caiga: si el
 * menú recién abierto quedó bajo el dedo, soltar no debe elegir una opción. Deja de actuar con ese
 * clic, con la siguiente pulsación o poco después de levantar el dedo, así que un toque posterior
 * siempre funciona. Los clics de teclado (`detail` 0) nunca se descartan.
 */
export function ignoreReleaseClick(onDone: () => void): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = () => {
    clearTimeout(timer);
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('pointerdown', done, true);
    window.removeEventListener('pointerup', onRelease, true);
    window.removeEventListener('touchend', onRelease, true);
    window.removeEventListener('touchcancel', onRelease, true);
    onDone();
  };
  const onClick = (e: MouseEvent) => {
    if (e.detail === 0) return;
    e.preventDefault();
    e.stopPropagation();
    done();
  };
  const onRelease = () => {
    clearTimeout(timer);
    timer = setTimeout(done, RELEASE_CLICK_MS);
  };
  window.addEventListener('click', onClick, true);
  window.addEventListener('pointerdown', done, true);
  // `pointerup` cubre que el elemento pulsado ya no esté en el DOM (su `touchend` no llega aquí).
  // `pointercancel` no: puede llegar con el dedo aún apoyado.
  window.addEventListener('pointerup', onRelease, true);
  window.addEventListener('touchend', onRelease, true);
  window.addEventListener('touchcancel', onRelease, true);
}

/** Nombres de archivo en el navegador (descargas, zip). */

/**
 * Nombre seguro como componente de ruta (zip y descargas): sin separadores, sin `.`/`..` ni
 * caracteres de control. El nombre real (cifrado) no cambia.
 */
export function safeName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[/\\\u0000-\u001f\u007f]/g, '_').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return '_';
  return cleaned.slice(0, 255);
}

/** «nombre (1).ext», «nombre (2).ext»… el primero libre. */
export function keepBothName(name: string, taken: ReadonlySet<string>): string {
  const dot = name.lastIndexOf('.');
  const hasExt = dot > 0 && dot < name.length - 1;
  const base = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : '';
  for (let n = 1; ; n++) {
    const candidate = `${base} (${n})${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
}

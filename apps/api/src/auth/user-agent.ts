/**
 * Etiqueta aproximada de un dispositivo a partir de `User-Agent` («Firefox · Linux»), para la
 * lista de sesiones activas (change 15). Solo se guarda la etiqueta, nunca la cabecera completa.
 */
export function userAgentLabel(ua: string | undefined): string | null {
  if (!ua) return null;
  const s = ua.slice(0, 512);
  const browser = /Edg(e|A|iOS)?\//.test(s)
    ? 'Edge'
    : /OPR\/|Opera/.test(s)
      ? 'Opera'
      : /Firefox\/|FxiOS\//.test(s)
        ? 'Firefox'
        : /Chrome\/|CriOS\/|Chromium\//.test(s)
          ? 'Chrome'
          : /Safari\//.test(s)
            ? 'Safari'
            : null;
  const os = /Windows/.test(s)
    ? 'Windows'
    : /Android/.test(s)
      ? 'Android'
      : /iPhone|iPad|iPod/.test(s)
        ? 'iOS'
        : /Mac OS X|Macintosh/.test(s)
          ? 'macOS'
          : /CrOS/.test(s)
            ? 'ChromeOS'
            : /Linux/.test(s)
              ? 'Linux'
              : null;
  const label = [browser, os].filter(Boolean).join(' · ');
  return label || null;
}

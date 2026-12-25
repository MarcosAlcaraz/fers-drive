/**
 * Trusted Types (CSP `require-trusted-types-for 'script'`, docs/criptografia.md §5). La política
 * `default` solo deja pasar URL de scripts del propio origen (el worker de cripto que crea Vite y el
 * service worker de la PWA). No define `createHTML` ni `createScript`: cualquier `innerHTML`,
 * `eval` o similar sigue bloqueado por el navegador.
 */
interface TrustedTypePolicyFactoryLike {
  createPolicy(name: string, rules: { createScriptURL?: (input: string) => string }): unknown;
  defaultPolicy?: unknown;
}

export function isAllowedScriptUrl(input: string, origin: string): boolean {
  let url: URL;
  try {
    url = new URL(input, origin);
  } catch {
    return false;
  }
  if (url.origin !== origin || url.search || url.hash) return false;
  return url.pathname === '/sw.js' || /^\/(assets|src)\/[\w./-]+\.(js|ts|mjs)$/.test(url.pathname);
}

export function installTrustedTypesPolicy(): void {
  const factory = (globalThis as { trustedTypes?: TrustedTypePolicyFactoryLike }).trustedTypes;
  if (!factory || factory.defaultPolicy) return;
  factory.createPolicy('default', {
    createScriptURL: (input) => {
      if (isAllowedScriptUrl(input, location.origin)) return input;
      throw new TypeError('script URL not allowed by Trusted Types policy');
    },
  });
}

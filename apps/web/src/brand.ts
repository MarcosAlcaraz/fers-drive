import {
  ATTRIBUTION,
  type Brand,
  type InstanceInfo,
  SUPPORTED_LANGUAGES,
  brandSchema,
  instanceInfoSchema,
} from '@fers-drive/shared';
import { assertNotGatewayRedirect } from './api';

/** Marca compilada en el build (por defecto la de Fer's Drive); se usa hasta que responde la API. */
export const BUILD_BRAND: Brand = brandSchema.parse({
  name: __FD_DEFAULT_BRAND_NAME__,
  color: __FD_DEFAULT_BRAND_COLOR__,
  logoUrl: null,
});

export const FALLBACK_INSTANCE: InstanceInfo = {
  brand: BUILD_BRAND,
  languages: [...SUPPORTED_LANGUAGES],
  attribution: { ...ATTRIBUTION },
};

export async function fetchInstance(signal?: AbortSignal): Promise<InstanceInfo> {
  const res = await fetch('/api/instance', {
    signal,
    headers: { accept: 'application/json' },
    redirect: 'manual',
  });
  assertNotGatewayRedirect(res);
  if (!res.ok) throw new Error(`instance request failed: ${res.status}`);
  return instanceInfoSchema.parse(await res.json());
}

/** Aplica el color de marca (ya validado como #rrggbb) a la variable CSS `--fd-brand`. */
export function applyBrand(brand: Brand, root: HTMLElement = document.documentElement): void {
  root.style.setProperty('--fd-brand', brand.color);
  document.title = brand.name;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = brand.color;
}

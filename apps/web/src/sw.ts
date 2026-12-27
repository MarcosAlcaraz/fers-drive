/// <reference lib="webworker" />
/**
 * Service Worker de la PWA. Cachea solo el shell (la API nunca; las navegaciones van primero a la
 * red, ver sw-navigation.ts) y sirve `/_stream/<id>`
 * (vídeo/audio con Range y descargas en streaming, ver transfer/sw-stream.ts). Se registra desde
 * main.tsx a través de la política de Trusted Types.
 */
import { clientsClaim } from 'workbox-core';
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute,
} from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { networkFirstNavigation } from './sw-navigation';
import { StreamRegistry } from './transfer/sw-stream';

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: (string | { url: string; revision: string | null })[];
};

const streams = new StreamRegistry({
  fetch: (input, init) => self.fetch(input, init),
  now: () => Date.now(),
});

self.addEventListener('message', (event) => {
  // Solo clientes de este origen pueden enviar mensajes al SW; aun así se valida la forma.
  // Confirmación por el puerto del mensaje: la página no navega a `/_stream/<id>` hasta saber que
  // el stream está registrado (si no, la navegación podría llegar antes y dar 404).
  const ok = streams.message(event.data);
  event.ports[0]?.postMessage({ ok });
});

// Antes que las rutas de Workbox: `/_stream/` nunca va a la red ni a la caché.
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith('/_stream/')) return;
  event.respondWith(
    streams
      .respond(event.request, self.location.origin)
      .then((r) => r ?? new Response('', { status: 404 }))
      .catch(() => new Response('', { status: 502 })),
  );
});

// Sin `directoryIndex` ni `cleanURLs`: `/` y las rutas de la SPA no deben salir del precache, sino
// pasar por la navegación de red primero (sw-navigation.ts, pasarelas de acceso como Cloudflare
// Access). Los recursos con hash siguen saliendo del precache.
precacheAndRoute(self.__WB_MANIFEST, { directoryIndex: '', cleanURLs: false });
cleanupOutdatedCaches();
const shell = createHandlerBoundToURL('/index.html');
registerRoute(
  new NavigationRoute(
    networkFirstNavigation((request) => self.fetch(request), shell),
    { denylist: [/^\/api\//, /^\/_stream\//, /^\/turnstile\.html/] },
  ),
);

void self.skipWaiting();
clientsClaim();

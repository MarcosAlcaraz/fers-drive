## Why

El visor ya reproduce vídeo descifrándolo por rangos en el Service Worker, pero solo cuando todo va bien. Si el navegador no puede con el formato se ve un recuadro negro sin explicación, un archivo subido sin tipo no se abre, una pausa larga corta la reproducción y en la app Android no hay pantalla completa. El usuario quiere abrir sus vídeos y verlos, en el navegador y en el teléfono, sin descargarlos.

## What Changes

- El visor intenta reproducir cualquier vídeo reconocido por su nombre, también MKV, 3GP, AVI y WMV, y deduce el tipo por la extensión si falta en los metadatos.
- Si el dispositivo no puede reproducirlo (o solo suena, sin imagen), lo dice y ofrece descargar; en la app, también «Abrir con otra app».
- Mientras carga se ve el fotograma de la vista previa cifrada, con un indicador de espera.
- La reproducción sigue donde estaba tras una pausa larga o si el navegador detiene el Service Worker.
- La app Android permite pantalla completa, con giro, atrás para salir y el bloqueo de la app por encima.

## Fuera de alcance

- **Convertir vídeos en el servidor**: es imposible sin romper el cifrado de extremo a extremo.
- Convertirlos en el navegador, elegir calidad y subtítulos.
- Reproducir desde enlaces públicos: el Service Worker tendría que manejar la credencial del enlace y el tope de descargas. Será otro change; hoy se ofrece descargar.
- Reproductor nativo: llega con la fase 3 de la app nativa (`docs/app-nativa.md`) y debe cumplir los mismos requisitos.

## Impact

- Specs: `vistas-previas`, `app-android`.
- Código: `apps/web` (`drive/Preview.tsx`, `drive/fileTypes.ts`, `drive/MediaView.tsx`, `transfer/sw-bridge.ts`) y `apps/android` (`web/Fullscreen.kt`, `web/AccountSession.kt`, `ui/MainScreen.kt`).
- Sin cambios en la API, la base de datos, los formatos cifrados ni la CSP.
- La pantalla completa necesita una APK nueva; el resto llega al actualizar el servidor.

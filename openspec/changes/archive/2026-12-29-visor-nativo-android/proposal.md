## Why

Fase 3 de la app nativa (`docs/app-nativa.md`). Abrir una foto, un vídeo, un PDF o un texto desde el explorador nativo todavía lleva a la página del servidor, dentro de un WebView: se nota el salto, y lo que se ve lo descifra y lo pinta código que sirve el servidor.

## What Changes

- Visor nativo a pantalla completa para fotos (también animadas y HEIC), vídeo, audio, PDF y texto o código. Se pasa de un archivo a otro deslizando, en el orden de la lista desde la que se abrió, y tiene las mismas acciones que esa lista.
- Vídeo y audio con Media3 ExoPlayer sobre un lector propio que pide rangos y comprueba cada trozo: sin bajar el archivo entero y sin nada en claro en disco.
- Imágenes y PDF se decodifican en un proceso aislado, uno por archivo, que muere al dejar de verlo.
- Lo que no tiene vista previa enseña una ficha con sus acciones. La web queda a un toque: «Ver en la web».

## Impact

- Specs: `app-android`.
- Código: `apps/android` (`explorer/Viewer.kt`, `explorer/ContentReader.kt`, `viewer/`, `ui/ViewerScreen.kt`).
- Dependencia nueva: `androidx.media3:media3-exoplayer` (Apache-2.0), solo el reproductor.
- Sin cambios en el servidor, la web, la base de datos ni los formatos guardados.

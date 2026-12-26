## Why

Fase 2b de la app nativa (`docs/app-nativa.md`). El explorador nativo solo lee: para crear, mover o subir hay que pasar a la web, y una descarga larga puede morir en segundo plano. Una subida desde la web, además, no continúa si Android cierra la app.

## What Changes

- **Cambios en «Mi unidad»**: carpeta nueva, renombrar, mover (selector propio), copiar, papelera con «Deshacer», destacar y selección múltiple, con las mismas comprobaciones, peticiones y textos que la web.
- **Subidas nativas**: archivos y carpetas del selector del sistema y lo compartido desde otras apps. Cola con progreso, pausa, reintento, cancelación, duplicados y reanudación, también si Android cerró la app y el permiso sobre el archivo sigue vivo.
- **Un solo servicio en primer plano** y una sola notificación, sin nombres, para subidas de la web, subidas nativas y descargas nativas largas, con los límites de Android 14 y 15.
- Lo que exige rotar claves no se hace en nativo: se avisa y se abre la web.

Sigue detrás del ajuste «Explorador nativo (en pruebas)», apagado por defecto. Apagado, la app no cambia. Papelera, versiones y compartir siguen en la web; lo compartido por otros llega en 2c.

## Impact

- Specs: `app-android`.
- Código: `apps/android` (`explorer/`, `files/`, `upload/`, `ui/`, `AppController`, `MainActivity`), vectores `packages/crypto/test-vectors`.
- Sin cambios en el servidor, la base de datos ni los formatos del servidor. Un registro local nuevo, cifrado con `K_local`. Sin dependencias nuevas.

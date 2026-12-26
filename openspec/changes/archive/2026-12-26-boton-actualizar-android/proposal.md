## Why

La app Android avisa de una versión nueva solo dentro del selector de cuentas y de Ajustes, y como mucho una vez al día: es fácil no enterarse.

## What Changes

- Botón de actualización en la cabecera de la web, solo dentro de la app y solo con una versión nueva publicada. Abre la página de la versión y sigue visible hasta instalarla.
- La app comprueba al abrirse y al volver a primer plano, como mucho cada 15 minutos; solo cuentan las releases con una APK adjunta. Los fallos son silenciosos.
- La comprobación se puede desactivar en Ajustes.
- Puente: evento `update.available` y petición `update.open` (función opcional `update`, compatible con versiones anteriores de la app y del servidor).

## Impact

- Specs: `app-android`, `puente-nativo`.
- Código: `apps/android` (necesita una APK nueva), `apps/web/src/native`, cabecera.
- Sin cambios en el servidor, el cifrado ni los permisos de Android. La app no descarga ni instala nada.

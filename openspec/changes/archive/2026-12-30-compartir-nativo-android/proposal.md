## Why

Entrega 4b de la app nativa (`docs/app-nativa.md`). Compartir, los enlaces, las solicitudes de archivos y todo cambio de claves todavía llevan a la página del servidor. Son las operaciones en las que un servidor manipulado puede hacer más daño: decide qué código da acceso a quién. Además, mover algo fuera de una carpeta compartida no se puede hacer en la app.

## What Changes

- Rotación de claves nativa, con el mismo formato que la web, que se retoma tras un corte y convive con otros dispositivos. Mover fuera de una carpeta compartida pasa a ser nativo.
- Diálogo «Compartir» desde el menú de un elemento y desde el visor: personas (buscar, comprobar la huella, papel, quitar el acceso), enlaces públicos y, en carpetas, solicitudes de archivos.
- «Compartido conmigo»: aceptar a quien comparte por primera vez o cambió de claves, y quitar algo de la lista.
- Aceptar los archivos recibidos por una solicitud, solos al sincronizar o al tocarlos.
- Las importaciones desde USB siguen en la web (fase 5).

## Impact

- Specs: `app-android`, `cripto-android`.
- Código: `apps/android` (`crypto/Rotation.kt`; `explorer/Keyring.kt`, `Rotations.kt`, `SharingApi.kt`, `LinksApi.kt`, `ShareOps.kt`, `Sharing.kt`; `ui/ShareScreen.kt`) y vectores nuevos en `packages/crypto/test-vectors`.
- Sin cambios en el servidor, la web, la base de datos ni los formatos guardados.

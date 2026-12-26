## Why

Fase 1c de la app nativa (`docs/app-nativa.md`). El alta, la primera configuración y la recuperación todavía escriben la contraseña nueva y enseñan la clave de recuperación en una página que sirve el servidor.

## What Changes

- Pantallas nativas de alta con invitación, primera configuración (con TOTP obligatorio para el admin) y recuperación, con el mismo orden, reglas y textos que la web.
- Clave de recuperación: se muestra una vez, se guarda con el selector de documentos del sistema y se confirma tecleando un grupo al azar.
- La misma regla de contraseñas que la web, con el mismo código (zxcvbn-ts) dentro de la APK, en un proceso aislado.
- «Añadir servidor» acepta el enlace de invitación o de configuración.
- El formulario web sigue siendo la reserva para lo que la app no pueda hacer igual.

El cambio de contraseña queda para la fase 4 (motivo en `design.md`).

## Impact

- Specs: `app-android`, `puente-nativo`.
- Código: `apps/android` (`login/`, `ui/AccountScreen.kt`, puente, añadir servidor), `apps/web` (`AccountSetup`, `Recover`, `NativeLogin`, medidor para la app).
- Dependencias de la app: `androidx.javascriptengine` y `zxing-core` (QR), ambas Apache-2.0.
- Sin cambios en la API, la base de datos ni los formatos guardados.

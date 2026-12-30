## Why

Entrega 4c de la app nativa (`docs/app-nativa.md`). Cambiar la contraseña, activar la verificación en dos pasos, renovar la clave de recuperación o cerrar sesiones todavía lleva a la página del servidor: la contraseña se escribe en código que sirve él. Además, un cambio de contraseña cuya respuesta se pierde deja al usuario sin saber cuál vale.

## What Changes

- «Ajustes de la cuenta» del menú lateral es nativo: contraseña, verificación en dos pasos, clave de recuperación, sesiones, datos de este dispositivo y «Acerca de este servidor».
- Un cambio de contraseña o de clave de recuperación sin respuesta se comprueba, se repite sin riesgo y, si sigue sin saberse, se dice, también tras cerrarse la app.
- El aviso de intentos fallidos de entrar se ve en el explorador y en los ajustes.
- Los ajustes de la app pasan a llamarse «Ajustes de la app» y ganan el tema (sistema, claro, oscuro). «Olvidar las referencias de claves» pasa a los de la cuenta y afecta solo a ella.

## Impact

- Specs: `app-android`.
- Código: `apps/android` (`account/`, `ui/AccountSettingsScreen.kt`; piezas de `login/` y `ui/AccountScreen.kt` compartidas).
- Sin cambios en el servidor, la web, la base de datos ni los formatos guardados.

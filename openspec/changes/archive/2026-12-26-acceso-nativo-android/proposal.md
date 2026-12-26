## Why

Fase 1b de la app nativa (`docs/app-nativa.md`). Hoy la contraseña se escribe en una página que sirve el servidor; con el inicio de sesión nativo se escribe en la app firmada y la derivación ocurre en ella.

## What Changes

- Pantallas nativas de usuario y contraseña y de código TOTP. Al servidor solo llega `authKey`, como hoy.
- La app instala la cookie de sesión en el perfil de WebView de la cuenta y entrega la MK al worker de la web **una sola vez**, sellada a una clave efímera del worker, justo después del inicio de sesión.
- Las claves quedan guardadas en el teléfono envueltas con Android Keystore y con el secreto de la sesión, para las pantallas nativas de la fase 2.
- Turnstile en un recuadro web propio, en un perfil aparte, que solo devuelve el token.
- El formulario web sigue disponible: servidores o apps sin esta función, Turnstile sin perfiles de WebView y cualquier fallo.

Registro, configuración y recuperación siguen en la web (fase 1c).

## Impact

- Specs: `app-android`, `puente-nativo`.
- Código: `apps/android` (`login/`, `crypto/Handoff.kt`, puente), `packages/crypto` (`handoff.ts` y su vector), `apps/web` (worker, `flows`, `Login`).
- Sin cambios en la API, la base de datos ni los formatos guardados.

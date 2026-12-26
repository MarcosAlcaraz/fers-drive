## Why

La app Android pasará a ser nativa por fases (`docs/app-nativa.md`). Lo primero que necesita es cifrar y descifrar sin la web, con exactamente el mismo formato: un error aquí deja archivos que no se pueden abrir.

## What Changes

- Paquete Kotlin `crypto` en `apps/android`, equivalente a `packages/crypto`: claves, sobres, identidad, metadatos, preferencias, enlaces, solicitudes y formato de archivo, con los mismos códigos de error.
- libsodium 1.0.20 mediante lazysodium y JNA; AES-GCM y HMAC del sistema.
- Las pruebas de la app leen los vectores de `packages/crypto`, sin copias. Vectores nuevos (`account.json`) para lo que no tenía: preferencias, datos locales, copias del dueño, solicitudes, huella y derivados.
- Plan de la app nativa en `docs/app-nativa.md`.

Ninguna pantalla usa todavía el paquete: la app se comporta igual que antes.

## Impact

- Specs: `cripto-android` (nueva).
- Código: `apps/android`, vectores y pruebas de `packages/crypto` (sin cambios en su código), CI de Android.
- La APK crece por las bibliotecas nativas. Sin cambios en el servidor, la web, los formatos ni los permisos de Android.

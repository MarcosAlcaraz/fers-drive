## Context

`packages/crypto` define el formato v1 (docs/criptografia.md) sobre WebCrypto y libsodium. La app debe leer y escribir lo mismo.

## Decisions

- **libsodium por JNA (lazysodium), no Tink ni BouncyCastle**: es la misma biblioteca que usa la web, y Tink no ofrece Argon2id ni sealed box con este formato. Se llama directamente a las funciones de libsodium, sin la capa de conveniencia, que trabaja con cadenas.
- **AES-GCM y HMAC con `javax.crypto`**: disponibles en todo Android 8+, con aceleración.
- **JNA fijada por separado** en su versión para Android, alineada a páginas de 16 KB. Solo se empaquetan `arm64-v8a`, `armeabi-v7a` y `x86_64`.
- **RNG sustituible solo en pruebas**: la función es interna y falla si no encuentra JUnit, igual que en la web.
- **Un trozo se entrega solo después de autenticarse**. En streaming, un truncado se detecta como muy tarde al final: quien llama descarta la salida parcial.
- **JSON propio y pequeño** con la salida de `JSON.stringify`, comprobado contra vectores.

## Risks / Trade-offs

- La JVM no garantiza el borrado de secretos: se borran los buffers propios.
- Las pruebas usan la compilación de escritorio de libsodium; la de Android se comprueba dentro de la APK, pero no se ha ejecutado en un teléfono hasta que 1b la use.

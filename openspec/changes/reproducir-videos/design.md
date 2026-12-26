## Context

`openMedia` registra en el Service Worker las claves derivadas de un archivo y devuelve `/_stream/<id>`; el `<video>` pide rangos y recibe 206 en claro. Lo observado en el código:

| Hueco | Dónde |
| --- | --- |
| El `<video>` no atiende `error` | `Preview.tsx` |
| `openMedia` exige `meta.mime` y falla con `not_media` si falta | `sw-bridge.ts` |
| MKV, AVI, WMV y 3GP se reconocen como vídeo, pero no abren el reproductor | `fileTypes.ts` |
| Los streams viven en la memoria del Service Worker y se olvidan a los 10 minutos sin uso | `sw-stream.ts` |
| La app no implementa `onShowCustomView`, sin el cual un WebView no ofrece pantalla completa | `AccountSession.kt` |

Además, el navegador puede detener un Service Worker inactivo y con él se pierden los streams. Que ocurra durante una reproducción normal es una **hipótesis**: la tarea 1.1 la comprueba.

## Decisions

- **Probar y explicar, no adivinar.** Los códecs dependen del dispositivo y `canPlayType` no conoce el contenido. Se intenta y se atiende el resultado: `error` o, con los metadatos cargados, un vídeo sin dimensiones (solo suena).
- **Tipo por extensión solo si falta** o es `application/octet-stream`. Sale de una tabla fija de tipos `audio/*` y `video/*`; el Service Worker sigue rechazando los demás.
- **Reanudar registrando otra vez.** Si falla la red del `<video>`, la página abre un stream nuevo, restaura posición, velocidad, volumen y pausa. No se alargan los 10 minutos ni se guardan claves fuera de memoria. Como mucho dos intentos seguidos sin avanzar, para no entrar en bucle con un blob dañado o un acceso revocado.
- **La versión no cambia a mitad.** Al reanudar se exige la misma versión que se estaba viendo; si hay otra, se avisa en vez de saltar a otro contenido.
- **Sin caer a `Blob` en silencio.** El límite actual de 256 MiB sin Service Worker se mantiene, con un mensaje claro por encima.
- **Pantalla completa en la ventana de la actividad**, para conservar `FLAG_SECURE` y el bloqueo. Al bloquear, cambiar de cuenta o cerrarse el proceso web se sale y se retira la vista.

## Risks

- Safari pide rangos de otra forma y puede no pasar el vídeo por el Service Worker. Se prueba en WebKit; si falla, se muestra la salida normal de «no se puede reproducir».
- HEVC (habitual en iPhone) depende del dispositivo. No tiene arreglo sin convertir: se explica y se ofrece descargar.
- Un vídeo es contenido no confiable para el decodificador. No se añade superficie nueva: decodifica el navegador, como hasta ahora.

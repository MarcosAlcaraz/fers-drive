## Context

La web cierra la sesión si no tiene claves en el dispositivo, así que mientras el explorador sea web hay que dárselas. Es el punto delicado: abrir un camino por el que salen claves de la app.

## Decisions

- **La web pide mostrar la pantalla; la app decide lo demás.** Al quedar sin sesión, `/login` envía `login.open`. Eso solo muestra la pantalla nativa. Una web anterior nunca lo envía y sigue con su formulario; una app anterior no anuncia `native-login`.
- **Todo o nada.** El inicio de sesión ocurre fuera del WebView, con las cookies en memoria. La cookie se instala en el perfil solo después de abrir la MK y comprobar la identidad (`sk` ↔ `pk` y firma). Si falla después, la app cierra la sesión en el servidor, borra la cookie y olvida las claves. Si el proceso muere a medias, la web encuentra una cookie sin claves de esa sesión y la cierra, como ya hacía.
- **Solo se entrega la MK.** El plan hablaba de MK e identidad, pero el worker abre la identidad con la MK y las copias envueltas del servidor, y comprueba que cuadra: menos material en tránsito y una MK falsa se rechaza.
- **Flujo**: `login.completed {nonce, remember}` (app→web) → el worker genera un par X25519 → `login.claim {nonce, pk}` → `{sealed}` → el worker lo abre, carga la identidad y guarda la sesión → `login.finish {nonce, ok}`.
- **Carga sellada**: `"fd/v1/app-handoff" ‖ 0 ‖ nonce(32) ‖ pk(32) ‖ BLAKE2b-256(origen) ‖ userId(16) ‖ MK(32)`, en sealed box (`[1][2]…`). El worker compara todo el prefijo con lo suyo: su nonce, su clave, su propio origen y el usuario.
- **Vale de la app**: ligado a la cuenta, al origen (lo comprueba el puente), al documento que pidió la pantalla (si cambia en cualquier paso, el intento se anula), al nonce y a 60 s de reloj monotónico. Se consume en el primer intento, también si falla, y la MK del vale se borra. Tras entregarla hay otros 60 s para `login.finish`.
- **Confirmación con respuesta**: `login.finish {ok: true}` es una petición. Si la app ya deshizo la entrega responde `no_handoff` y la web cierra la sesión: no puede quedar abierta en un solo lado.
- **Deshacer solo lo propio**: la app borra la cookie del perfil únicamente si es la de la sesión de ese intento.
- **El código TOTP se ve al escribirlo**, como en la web: vale unos segundos y una sola vez, y ocultarlo provoca errores.
- **Clave efímera del worker**: 60 s, un solo uso; se borra al abrir, al fallar y en `wipe`.
- **Claves guardadas**: `XChaCha(sessionSecret, AES-GCM(clave de Keystore de la cuenta, MK ‖ sk_enc ‖ semilla))`, con AAD de cuenta, origen y usuario. Es la doble envoltura que ya usa la web (§2.3): revocar la sesión inutiliza el archivo. Se guardan solo tras `login.finish` correcto y se borran al cerrar o caducar la sesión, o al quitar la cuenta. Si Keystore falla, el inicio de sesión vale igual y la fase 2 pedirá la contraseña.
- **Sin pantalla de desbloqueo todavía.** Con la web abriéndose sola, no hay nada que desbloquear en la app. Las claves quedan listas y probadas; la pantalla llega con la fase 2, que es quien las lee.
- **Sin exigir autenticación por uso en Keystore**: rompería subidas en segundo plano. El bloqueo de la app sigue siendo control de acceso.
- **Turnstile**: un WebView sin puente, en el perfil `fd-turnstile` (sin sesión ni claves de ninguna cuenta). La página contenedora la pone la app interceptando una ruta del origen de la cuenta, porque el widget exige ese origen como ancestro. Solo carga el documento del widget y Cloudflare. Sin perfiles de WebView se usa el formulario web: el service worker de la cuenta podría responder en lugar de la app.
- **Cookies del perfil en las peticiones nativas**: se envían (la de «dispositivo conocido» evita el bloqueo por nombre) y se devuelven tal como llegan.

## Amenazas

| Quién | Qué intenta | Resultado |
| --- | --- | --- |
| Web pidiendo claves en otro momento | `login.claim` sin inicio de sesión reciente | Sin vale: `no_handoff` |
| Web repitiendo o adivinando | Segundo `login.claim` o nonce distinto | El vale ya se consumió o se consume sin entregar |
| Otra cuenta, otro origen o un iframe | Usar el vale ajeno | El vale es de una cuenta; el puente descarta otros orígenes e iframes |
| Quien vea los mensajes o el hilo principal de una web íntegra | Leer la MK | Solo ve la caja sellada; la clave privada no sale del worker |
| Servidor que cambia los parámetros o las claves públicas | Rebajar Argon2id o suplantar la identidad | Suelo y techo en la app; identidad comprobada antes de instalar la cookie |
| Servidor que sirve una web maliciosa | Poner su propia `pk` en `login.claim`, o imitar el formulario | **Puede obtener la MK**, igual que hoy con la contraseña. No empeora: antes obtenía además la contraseña. Termina cuando no quede web con claves |
| Recuadro de Turnstile o Cloudflare | Leer contraseña o sesión | Otro WebView, otro perfil, sin puente; solo se acepta un texto acotado como token |
| Copia de los archivos de la app | Abrir las claves guardadas | Falta la clave de Keystore y el secreto de una sesión viva |

## Risks / Trade-offs

- La contraseña pasa por cadenas inmutables de Compose y Java: no se pueden borrar. Los buffers propios sí.
- `HttpURLConnection` usa otra conexión que el WebView: un límite por IP cuenta igual, pero una pasarela con reto propio puede rechazarla. Queda el formulario web.
- Nada de esto se ha ejecutado en un teléfono: ver la lista de `docs/android.md`.

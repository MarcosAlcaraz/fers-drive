# Puente con la app nativa (Android)

La app Android de Fer's Drive es una capa nativa fina: por cada cuenta (servidor + usuario) abre la propia web del servidor en un WebView con un perfil aislado. La web es, por tanto, la interfaz móvil. Para lo que un WebView no hace bien solo (guardar o compartir archivos con otras apps, recibir archivos compartidos, la notificación de subidas, cambiar de cuenta), la web y la app hablan por un puente de mensajes. Este documento es el contrato de ese puente (versión 1); la implementación web está en `apps/web/src/native/`.

En un navegador normal el puente no existe y la web se comporta exactamente igual que sin él.

## Detección

La web usa el puente solo si se cumplen las tres condiciones:

1. El user agent del WebView **termina** en ` FersDriveAndroid/<semver>` (p. ej. ` FersDriveAndroid/1.4.0` o ` FersDriveAndroid/1.4.0-beta.2`).
2. Existe `window.fersDriveNative`, con `postMessage(string)` y un manejador `onmessage` que recibe `{ data: string }`. La app lo inyecta con `WebViewCompat.addWebMessageListener` y `allowedOriginRules` igual al origen del servidor de la cuenta, de modo que solo existe en ese origen.
3. El documento es el de **nivel superior** (`window.top === window`). Un iframe nunca usa el puente y la web nunca le reenvía nada.

Al cargar, la web envía `hello`. Si la respuesta no llega o no es válida, la web sigue como en un navegador.

## Mensajes

Todos los mensajes son cadenas JSON.

- Petición web→nativo: `{ "v": 1, "id": "…", "type": "…", …campos }`. El `id` lo genera la web y es único en la página (≤ 64 caracteres).
- Respuesta nativo→web: `{ "v": 1, "id": "…", "ok": true, "result": … }` o `{ "v": 1, "id": "…", "ok": false, "error": … }`. `error` puede ser un código (`"cancelled"`) o un objeto `{ "code": "cancelled", "message": "…" }`; la web solo usa el código (letras, cifras, `_ . -`, ≤ 64 caracteres; otro valor se trata como `native_error`).
- Evento nativo→web: `{ "v": 1, "type": "event", "event": "…", …campos }`.

La web valida cada mensaje recibido (zod) e **ignora** lo que no entiende: JSON inválido, otra versión, `id` desconocido o ya caducado, eventos desconocidos o campos fuera de los límites. Un resultado con forma inválida hace fallar la petición (`invalid_message`).

### Peticiones con respuesta

La web espera respuesta a estas peticiones, como mucho **8 a la vez**. Cada una caduca a los **30 s**, salvo `save.begin` e `incoming.read`, que esperan **120 s** porque pueden depender de un diálogo de permisos o de que un proveedor en la nube descargue el archivo. Tras caducar, la petición falla con `timeout` y una respuesta tardía se ignora; la excepción es un `save.begin` correcto que llega tarde: la web responde enseguida con `save.abort` para ese `handle`, así la app libera lo reservado (la web sigue esperando como mucho 16 respuestas tardías, durante 10 minutos).

| `type` | Campos | `result` esperado |
| --- | --- | --- |
| `hello` | — | `{ appVersion: string (≤ 64), platform: "android", features: string[] (≤ 64 × ≤ 64) }` |
| `save.begin` | `name`, `mime` (tipo/subtipo sin parámetros; `application/octet-stream` si no se conoce), `size` (bytes, entero), `mode`: `"download" \| "open" \| "share"` | `{ handle: string (≤ 128) }` |
| `save.chunk` | `handle`, `seq` (0, 1, 2…), `dataB64` | cualquiera (basta `ok: true`) |
| `save.end` | `handle` | `{ ok: true }` |
| `accounts.open` | — | cualquiera |
| `update.open` | — | cualquiera (`no_update` si ya no hay versión nueva) |
| `incoming.read` | `token`, `offset`, `length` (≤ 524 288) | `{ dataB64: string, eof: boolean }` |
| `external.open` | `url` (https, ≤ 2048) | cualquiera |
| `login.open` | `expired`: boolean | cualquiera |
| `account.open` | `mode`: `invite` \| `setup` \| `recover`; `token` del enlace (43 caracteres) solo en `invite` y `setup` | cualquiera, o `not_available` |
| `login.claim` | `nonce`, `pk` (32 bytes en base64url sin relleno, 43 caracteres) | `{ sealed: string }` (212 bytes en base64url, 283 caracteres) o `no_handoff` |
| `login.finish` | `nonce`, `ok: true` | cualquiera, o `no_handoff` si la app ya había anulado la entrega |

`features` es informativo en la versión 1: la web no exige ningún valor concreto; toda app que responda `hello` con `v: 1` debe implementar todos los mensajes de este documento. Las funciones opcionales se anuncian ahí: `update` (evento `update.available` y petición `update.open`, que la web solo envía tras recibir el evento) y `native-login` (los mensajes `login.*`; sin ella la web muestra su formulario) y `native-account` (`account.open`; requiere `native-login`).

### Avisos sin respuesta

La web envía estos mensajes con el mismo sobre (llevan `id`) pero **no espera** respuesta; si la app responde, se ignora:

| `type` | Campos |
| --- | --- |
| `save.abort` | `handle` |
| `session.changed` | `state`: `"signed_in" \| "signed_out"`, y con `signed_in` también `username` y `serverName` (el nombre de la instancia) |
| `upload.activity` | `active`: boolean, `done`, `total` (número de archivos) |
| `incoming.done` | `batch` |
| `login.finish` | `nonce`, `ok: false` (la web no pudo abrir la cuenta) |

### Eventos

| `event` | Campos |
| --- | --- |
| `incoming.files` | `batch` (≤ 128), `files`: de 1 a 200 × `{ token (≤ 256), name (≤ 1024), mime (≤ 255), size (entero ≥ 0, exacto) }` |
| `update.available` | `version`: `"X.Y.Z"`, o `null` si ya no hay ninguna |
| `login.completed` | `nonce` (43 caracteres), `remember`: boolean |
| `login.dismissed` | — |

Un mensaje recibido de más de 1 000 000 de caracteres se descarta.

## Flujos

### Guardar, abrir o compartir un archivo

Solo tras una acción explícita del usuario: «Descargar» (`mode: "download"`), «Abrir con…» (`"open"`) o «Enviar a otra app…» (`"share"`).

1. La web descifra en el navegador como siempre y verifica la cabecera del archivo antes de enviar nada.
2. `save.begin` → `{ handle }`. Si el usuario cancela en la app, la app responde `ok: false` con `error: "cancelled"` y la web no envía nada más.
3. `save.chunk` con el claro en trozos de **512 KiB** (el último puede ser menor; un archivo vacío no lleva trozos), en orden (`seq` desde 0) y **uno a uno**: la web espera la confirmación de cada trozo antes de enviar el siguiente.
4. `save.end` → `{ ok: true }`. La app escribe en Descargas, abre el selector de apps o la hoja de compartir según `mode`.
5. Si algo falla a mitad (descifrado, red, un trozo rechazado o caducado), la web envía `save.abort` y la app debe descartar lo recibido.

Varios archivos o una carpeta se guardan como un único zip (`mime: "application/zip"`).

### Archivos compartidos con la app

1. La app envía el evento `incoming.files`. La web los guarda en cola (como mucho 4 lotes sin atender; uno más se libera enseguida con `incoming.done`).
2. Con el explorador abierto y la sesión iniciada, la web muestra «Subir a…» con el selector de carpetas (por defecto la carpeta actual, solo carpetas donde se puede escribir). Cancelar envía `incoming.done`.
3. Al confirmar, cada archivo entra en la cola normal de subidas: duplicados, cuota, cifrado por trozos, reanudación tras errores y avisos funcionan igual que con un archivo elegido en el navegador. El nombre se limpia (sin `/`, `\`, caracteres de control ni caracteres de formato invisibles, ≤ 255 caracteres).
4. La web lee el contenido con `incoming.read` en piezas de 512 KiB **cuando cifra cada grupo de trozos** (hasta 32 MiB seguidos), sin cargar el archivo entero en memoria. Las lecturas van de una en una y cada grupo se lee seguido, pero la app debe admitir lecturas en **cualquier desplazamiento**: con dos subidas a la vez se alternan archivos entre grupos, un grupo puede volver a leerse tras un error y, tras pausar y reanudar, la lectura puede saltar a otro punto. `dataB64` nunca puede traer más bytes de los pedidos; `eof: true` indica el final del archivo (con menos bytes de los pedidos solo al final). Si el archivo termina antes de su `size`, la subida falla con «el archivo cambió».
5. Cuando todas las subidas del lote terminan (completadas o canceladas), la web envía `incoming.done { batch }` y la app puede liberar los tokens. Mientras alguna está en error, el lote sigue abierto para poder reintentarla. Al cerrar sesión, la web libera todos los lotes abiertos.

### Inicio de sesión en la app

Solo si la app anuncia `native-login`.

1. Sin sesión, la página de inicio de sesión envía `login.open` y ofrece también «Usar el formulario web». Si la app lo rechaza, no responde o envía `login.dismissed`, muestra el formulario.
2. El usuario inicia sesión en la app. Esta comprueba sus claves, instala la cookie en el perfil del WebView y envía `login.completed` con un nonce nuevo.
3. La web pide `/api/me/keys`, el worker genera un par X25519 efímero y la web envía `login.claim` con su clave pública. La app responde **una sola vez** con la clave maestra sellada; cualquier intento que no corresponda anula la entrega y cierra la sesión.
4. El worker abre la caja, comprueba nonce, clave, origen y usuario, y que las claves de identidad del servidor cuadran (formato en [criptografia.md](criptografia.md) §2.2). Después guarda la sesión del dispositivo como en un inicio de sesión web.
5. `login.finish` con `ok: true` es una petición: la web solo da la sesión por abierta si la app responde `ok`; si la app ya la había anulado responde `no_handoff` y la web la cierra. Con `ok: false`, o sin él a los 60 segundos, no queda sesión: la web y la app la cierran, cada una por su lado.

Con `native-account`, las páginas `/invite`, `/setup` y `/recover` hacen lo mismo con `account.open` en lugar de `login.open`. La web se queda con el token del enlace para poder mostrar su formulario si llega `login.dismissed`. Si la cuenta se creó pero la entrega falló, la app abre `/login` por su cuenta.

La web no puede pedir claves en ningún otro momento: sin un `login.completed` reciente, `login.claim` responde `no_handoff`.

### Sesión y cuentas

- `session.changed` se envía cuando la sesión queda abierta (inicio de sesión, recarga con sesión) y cuando se cierra o caduca (o la página carga sin sesión), una vez por cambio. Nunca lleva claves, tokens ni nombres de archivos.
- Con la app presente, el menú de la cuenta muestra «Cuentas», que envía `accounts.open` para que la app muestre su selector de cuentas.

### Actividad de subidas

`upload.activity` permite a la app mostrar u ocultar la notificación de progreso en primer plano. La web lo envía como mucho **una vez por segundo**, sin repetir el mismo estado y entregando siempre el último (al terminar, `active: false`). `done` y `total` cuentan archivos de la bandeja de subidas (sin los cancelados).

### Versión nueva de la app

La app busca versiones nuevas al abrirse y al volver a primer plano. Si hay una, envía `update.available` tras `hello` (y cuando cambie). La web muestra un botón en la cabecera, «Actualización disponible: vX.Y.Z», que envía `update.open`; la app abre la página de la versión en el navegador. La web nunca recibe ni envía la dirección. El botón sigue visible hasta instalar la versión.

### Enlaces externos

Dentro de la app, un enlace https a otro origen (p. ej. «Código fuente») no navega el WebView: la web envía `external.open { url }` y la app lo abre en el navegador del sistema. Si la app rechaza la URL (p. ej. `url_not_allowed`, porque la analiza de forma más estricta) o no responde, el toque no se queda sin efecto: la web la abre con `window.open(url, '_blank', 'noopener')` y decide la política de navegación de la app. Un enlace `http:` no se intercepta: sigue la navegación normal y la app decide (abrirlo fuera o bloquearlo).

## Instancias usadas desde la app

Si la instancia usa Turnstile, se recomienda configurar su origen dedicado (`FD_TURNSTILE_ORIGIN`, ver `docs/despliegue.md`). En el modo compatible, el iframe de Turnstile es del mismo origen que la web: la app lo admite solo como subdocumento y descarta los mensajes del puente que no vengan del documento de nivel superior, pero con un origen dedicado el widget queda fuera del origen al que la app concede el puente.

## Seguridad

- El puente solo existe en el origen del servidor de la cuenta y solo lo usa el documento de nivel superior; nada se reenvía a iframes.
- Todo mensaje entrante se valida y se acota (tamaño, número de archivos, peticiones en vuelo, caducidad).
- La detección no acepta como puerto un elemento del DOM ni una ventana (protección contra «DOM clobbering»): solo un objeto con `postMessage` invocable.
- Los nombres de archivos compartidos se limpian: sin `/`, `\`, caracteres de control ni caracteres de formato invisibles (categoría Cf, incluidos los de anulación y aislamiento bidireccional U+202A–U+202E y U+2066–U+2069, que permiten disfrazar una extensión).
- El claro solo sale hacia la app tras una acción explícita del usuario (descargar, abrir, compartir). Subir lo compartido también exige confirmar el destino.
- La web no registra nombres ni contenidos de archivos en la consola ni en errores. `session.changed` solo lleva el nombre de usuario y el nombre de la instancia.
- Las claves solo cruzan el puente en `login.claim`, selladas para el worker: ni el puente ni el hilo principal pueden abrirlas. Una web manipulada por el servidor sí podría pedirlas para sí misma en ese momento, igual que hoy puede leer la contraseña en su formulario.
- El cifrado de extremo a extremo no cambia: lo que se sube desde la app se cifra en la web antes de salir hacia el servidor, igual que cualquier otra subida.

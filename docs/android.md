# App Android

Cliente Android de Fer's Drive (`apps/android/`). Es una **capa nativa fina** en Kotlin: para cada cuenta (servidor + usuario) abre la propia interfaz web del servidor en un WebView. La web es el producto: la misma experiencia, las mismas funciones y el mismo cifrado de extremo a extremo. El inicio de sesión sí es nativo: la contraseña se escribe en la app, que entrega la clave maestra a la web una sola vez. También lo es el explorador, que es la pantalla por defecto y se puede apagar. Lo nativo añade lo que un navegador no da:

- elegir servidor y tener **varias cuentas** (incluso en el mismo servidor) con cambio instantáneo, sin cerrar sesión;
- **compartir hacia la app** desde otras apps (fotos, documentos, texto);
- **guardar, abrir con y compartir** archivos descifrados;
- **bloqueo** con huella, cara o credencial del dispositivo;
- **notificación de subida** en primer plano para subidas largas con la pantalla apagada;
- **aviso de versiones nuevas** (nunca se instala nada en silencio).

Requisitos: Android 8.0 (API 26) o posterior y un Android System WebView reciente. El proyecto Gradle no forma parte del workspace de pnpm.

## Arquitectura

| Pieza | Dónde | Qué hace |
| --- | --- | --- |
| Cuentas | `account/`, `settings/AppSettings.kt` | DataStore con id, origen, nombre, último estado de sesión (`session.changed`), fechas. Nunca contraseñas ni cookies; las claves, solo envueltas (`login/KeyVault.kt`). |
| Inicio de sesión | `login/`, `ui/LoginScreen.kt` | Usuario, contraseña y TOTP nativos, encima del WebView de la cuenta. Ver «Inicio de sesión nativo». |
| Ajustes de la cuenta | `account/AccountPanel.kt`, `account/KeyChanges.kt`, `ui/AccountSettingsScreen.kt` | Contraseña, dos pasos, clave de recuperación, sesiones y datos locales, con la sesión del explorador. Ver «Ajustes de la cuenta». |
| Añadir servidor | `ui/AddServerScreen.kt`, `core/ServerUrl.kt`, `core/ServerProbe.kt` | Normaliza la URL a un origen `https://` (sin ruta, usuario ni puerto 443) y comprueba `GET /api/health` → `{status:'ok', version}`; avisa si el servidor es anterior a la versión mínima. También acepta un enlace de invitación o configuración. Lee el origen dedicado de Turnstile de `/api/auth/config`. |
| Perfiles aislados | `web/AccountSession.kt` | Un perfil de WebView por cuenta (`ProfileStore`, `WebViewFeature.MULTI_PROFILE`), con su nombre `acct-<id>`: cookies, localStorage e IndexedDB separados. Quitar una cuenta borra su perfil. |
| Cambio instantáneo | `web/WebViewPool.kt` | LRU de 3 WebViews vivos; el resto se recrea al volver (la sesión sigue en su perfil). No se expulsa la cuenta activa ni una con una subida en curso. |
| Puente | `bridge/` | `WebViewCompat.addWebMessageListener` con el objeto `fersDriveNative`, expuesto solo al origen exacto de la cuenta y atendido solo desde el documento de nivel superior. |
| Bloqueo | `lock/AppLock.kt` | BiometricPrompt (biometría débil o credencial del dispositivo). Al abrir y tras 1/5/15 min en segundo plano (o solo al abrir). Mientras está bloqueada no se muestran los WebViews ni las pantallas nativas, no pasa ningún toque, la web no puede abrir diálogos ni empezar guardados, los selectores de «Abrir con»/«Compartir» y lo compartido esperan al desbloqueo, y Recientes no guarda miniatura (Android 13+; en Android 12 y anteriores se activa `FLAG_SECURE` mientras el bloqueo esté activado); el contenido sigue en memoria: es un control de acceso, no cifrado. |
| Subidas y descargas | `upload/UploadService.kt`, `upload/Transfers.kt` | Servicio en primer plano `dataSync` con una sola notificación, sin nombres, mientras la web informa de `upload.activity` o el explorador nativo sube o descarga (8 MiB o más). Se para al acabar, con «Detener» o tras 2 minutos sin progreso. «Detener» no corta lo de la web, que sigue mientras la app esté viva; en el explorador deja las subidas en pausa y las descargas detenidas. Android 15 limita `dataSync` a unas 6 horas al día: al llegar, lo del explorador se detiene igual y las subidas siguen al volver a abrir la app. También se pausa si Android no deja arrancar el servicio en segundo plano. |
| Actualizaciones | `update/UpdateChecker.kt` | Al abrir la app y al volver a ella, como mucho cada 15 minutos, lista las releases del repositorio público y toma la más reciente con etiqueta `android-v*` y una APK adjunta. La anuncia con un botón en la cabecera de la web (`update.available`), en el selector de cuentas y en Ajustes, y abre su página en el navegador; no descarga ni instala nada. Se desactiva en Ajustes. |

Sin perfiles (WebView antiguo) la app usa un único perfil compartido: las cuentas de servidores distintos siguen separadas por origen, y no deja añadir una segunda cuenta del mismo servidor (compartirían la sesión). La app lo explica y propone actualizar Android System WebView. Quitar una cuenta vacía primero sus cookies y su almacenamiento y después borra su perfil (con reintentos; si sigue en uso, se borra al siguiente arranque). No cierra la sesión en el servidor: queda caducar o revocarla desde «Sesiones activas» de la web.

### Endurecimiento del WebView

- JavaScript y DOM storage activados; sin acceso a `file://` ni `content://` desde la web; contenido mixto prohibido; sin `addJavascriptInterface`; sin ventanas nuevas ni geolocalización; permisos de cámara/micrófono denegados.
- **Navegación**: solo el origen de la cuenta en el nivel superior. El origen del widget de Turnstile y `https://challenges.cloudflare.com` solo dentro de iframes. Cualquier otra navegación de nivel superior (https, http, mailto) se abre en el navegador del sistema; `intent:`, `javascript:`, `file:` y similares se bloquean. Toda petición a otro origen se corta en `shouldInterceptRequest` y, para el service worker, en un `ServiceWorkerClient` por perfil (defensa en profundidad además de la CSP del servidor).
- Safe Browsing activado; sin métricas del WebView; solo HTTPS con las autoridades del sistema (`network_security_config.xml`); sin copia de seguridad en la nube ni transferencia entre dispositivos.
- User agent con el sufijo ` FersDriveAndroid/<versionName>` (semver), que la web usa para detectar la app.
- `<input type=file>` abre el selector del sistema (varios archivos si la web lo pide). Una descarga que no pase por el puente muestra un aviso.
- Atrás: historial de la web y luego salir. Rotación sin recargar (`configChanges`) y, tras la muerte del proceso, se vuelve a la cuenta activa.
- Opción «Impedir capturas de pantalla» (`FLAG_SECURE`, desactivada por defecto).

## Puente nativo (contrato v1)

Contrato fijo compartido con la web (lado web: `apps/web/src/native/`, descrito en [puente-nativo.md](puente-nativo.md)). Mensajes JSON en cadenas:

- petición web→nativo: `{v:1, id, type, ...}`; respuesta: `{v:1, id, ok:true, result}` o `{v:1, id, ok:false, error:{code}}`;
- evento nativo→web: `{v:1, type:'event', event, ...}`.

La app valida todo de forma estricta (tipo conocido, solo los campos esperados, tamaños acotados; un mensaje de más de 1 000 000 caracteres o sin `id` válido se descarta; anidamiento JSON de más de 4 niveles, como mucho 8 peticiones de archivos en curso por cuenta) y nunca registra nombres, usuarios ni contenidos.

| Tipo | Campos | Respuesta / efecto |
| --- | --- | --- |
| `hello` | — | `{appVersion, platform:'android', features:[...]}`; desde aquí la app puede mandar eventos |
| `save.begin` | `name`, `mime`, `size`, `mode: download\|open\|share` | `{handle}` |
| `save.chunk` | `handle`, `seq`, `dataB64` (≤ 512 KiB de claro) | acuse; rechaza huecos en `seq` o pasar de `size` |
| `save.end` / `save.abort` | `handle` | `{ok:true}` / borra lo parcial |
| `accounts.open` | — | muestra el selector de cuentas |
| `update.open` | — | abre la página de la versión nueva que encontró la app |
| `session.changed` | `state: signed_in\|signed_out`, `username?`, `serverName?` | actualiza la tarjeta de la cuenta |
| `upload.activity` | `active`, `done`, `total` | inicia, actualiza o para la notificación de subida |
| `incoming.read` | `token`, `offset`, `length ≤ 512 KiB` | `{dataB64, eof}` |
| `incoming.done` | `batch` | libera el lote compartido |
| `external.open` | `url` (solo https) | abre el navegador del sistema |
| `login.open` | `expired` | muestra el inicio de sesión nativo |
| `account.open` | `mode: invite\|setup\|recover`, `token?` | muestra el alta, la configuración o la recuperación nativas; `not_available` si aquí no se puede |
| `login.claim` | `nonce`, `pk` (32 bytes en base64url) | `{sealed}` una sola vez, tras un inicio de sesión nativo; si no, `no_handoff` |
| `login.finish` | `nonce`, `ok` | la web quedó abierta (se guardan las claves) o no (se cierra la sesión) |
| evento `incoming.files` | `batch`, `files:[{token, name, mime, size}]` | lote compartido desde otra app (tras `hello`) |
| evento `update.available` | `version` (`X.Y.Z` o `null`) | hay (o ya no hay) una versión nueva de la app |
| evento `login.completed` | `nonce`, `remember` | sesión iniciada en la app: la web puede pedir las claves (60 s) |
| evento `login.dismissed` | — | usar el formulario web (también en alta, configuración y recuperación) |

`download` escribe en Descargas (MediaStore en Android 10+, carpeta pública con permiso en 8-9) con el nombre saneado. En Android 8-9, si falta el permiso, `save.begin` responde `permission_required` al momento y la app lo pide aparte (ninguna petición espera a un diálogo); `save.begin` sin respuesta en 25 s se aborta. Peticiones que abren cosas (`external.open`, `accounts.open`, `update.open`) y las navegaciones externas: como mucho una por segundo (`rate_limited`); `session.changed` se aplica como mucho una vez por segundo, siempre el último estado. `open` y `share` escriben en la caché y lanzan `ACTION_VIEW`/`ACTION_SEND` con un `FileProvider` y un selector; esos temporales se borran al arrancar y a los 10 minutos. Como mucho 4 guardados a la vez por cuenta; uno inactivo 5 minutos o interrumpido por una recarga se aborta.

Compartir hacia la app: `ACTION_SEND` y `ACTION_SEND_MULTIPLE` de cualquier tipo (hasta 200 archivos; un texto se sube como `.txt`). Si hay varias cuentas se pregunta a cuál (por defecto, la activa); la app cambia a ella y manda `incoming.files` cuando la web ha dicho `hello`. Tokens y lotes aleatorios, de un solo lote; el permiso sobre las URI dura lo que la actividad que recibió el intent. Un lote solo se vuelve a mandar (tras una recarga) si la web aún no ha leído nada de él. Si el tamaño que declara el proveedor no coincide con lo que hay, la lectura falla con `size_mismatch` en vez de truncar el archivo. Nunca se aceptan URI del propio `FileProvider` de la app.

## Inicio de sesión nativo

Cuando la web se queda sin sesión pide la pantalla nativa (`login.open`). La app habla con la API por su cuenta (`LoginHttp`, cookies en memoria), deriva la contraseña con Argon2id fuera del hilo principal, abre las claves y comprueba la identidad. Solo entonces instala la cookie en el perfil de la cuenta y entrega la clave maestra al worker de la web, sellada para su clave efímera ([criptografia.md](criptografia.md) §2.2). El vale de entrega (`HandoffTicket`) es de un solo uso, caduca a los 60 segundos y está ligado a la cuenta, su origen, el documento que pidió la pantalla y un nonce: si la página cambia a mitad, el intento se anula. Deshacer un intento solo borra la cookie de su propia sesión.

Es todo o nada: si la web no confirma, cambia de página o algo falla, la app cierra la sesión en el servidor y borra la cookie y las claves. «Usar el formulario web» está siempre a mano.

- **Claves en el teléfono** (`KeyVault`): tras una entrega confirmada, en `files/keys/<cuenta>`, envueltas con una clave AES-GCM de Android Keystore y con el secreto de la sesión. Se borran al cerrar o caducar la sesión y al quitar la cuenta. Las usa el explorador nativo; no reabren la web por sí solas.
- **Turnstile** (`TurnstileBox`): un WebView pequeño en el perfil `fd-turnstile`, sin puente ni datos de ninguna cuenta, que solo puede cargar el documento del widget y `challenges.cloudflare.com`. Sin perfiles de WebView se usa el formulario web.
- **Límite conocido**: la contraseña pasa por cadenas de Java, que no se pueden borrar de la memoria; las claves propias sí se borran.

## Alta, configuración y recuperación nativas

Las páginas `/invite`, `/setup` y `/recover` piden su pantalla con `account.open`. La lleva la misma máquina que el inicio de sesión (`NativeLogin`, con `AccountFlow`), así que valen las mismas reglas de anulación y entrega. Para usar una invitación en la app, se pega el enlace en «Añadir servidor».

- **Nada se envía hasta confirmar la clave de recuperación.** Antes de eso, recargar o cerrar no crea nada ni gasta el enlace.
- **Si la cuenta se creó pero no se pudo abrir**, o se perdió la respuesta, la app abre el inicio de sesión y lo explica. Un reintento usa las mismas claves.
- **Clave de recuperación**: solo en memoria, con `FLAG_SECURE` toda la pantalla. «Copiar» la marca como sensible y «Guardar kit de emergencia» usa el selector del sistema; el archivo guardado es texto normal, como el de la web.
- **Medidor de contraseñas** (`PasswordStrength`): `assets/strength.js` es el medidor de la web en un solo archivo, que corre en `JavaScriptSandbox` (proceso aislado, sin red). Se regenera con `pnpm --filter @fers-drive/web build:strength` al actualizar zxcvbn-ts; una prueba web falla si no coincide. Sin soporte en el WebView se usa el formulario web.

## Ajustes de la cuenta

«Ajustes de la cuenta», en el menú lateral, tiene lo mismo que la página de la web: contraseña, verificación en dos pasos, clave de recuperación, sesiones y datos de este dispositivo, además de la versión, la licencia y el aviso del servidor (`account/`, `ui/AccountSettingsScreen.kt`). Los **ajustes de la app** (selector de cuentas) valen para todas las cuentas: bloqueo, capturas, explorador, idioma, tema y créditos. La web guarda su propio idioma y tema en cada navegador.

- **Contraseña actual**: se comprueba en el teléfono, abriendo con ella las claves de la cuenta. Una equivocada no se envía.
- **Cambio de contraseña**: la clave maestra es la misma, así que siguen valiendo esta sesión, las claves guardadas y la web de debajo; las demás sesiones se cierran. Después de enviar se mira qué contraseña quedó. Si se perdió la respuesta se repite el mismo envío, que siempre acaba en la contraseña nueva; si no se puede saber, la app pide conservar las dos y lo comprueba al volver la conexión, también tras cerrarse. Leer la anterior solo dice cuál vale ahora: la nota sigue hasta comprobar la nueva o un cambio posterior, o hasta que el usuario lo da por resuelto.
- **Nota de duda** (`files/doubts/<cuenta>`, sin secretos): se escribe antes de cada envío que cambia claves o los dos pasos. Si no se puede escribir, no se envía. Si no se puede leer, se avisa de que no se sabe qué quedó a medias.
- **Clave de recuperación**: no se envía hasta confirmarla. Si no llega respuesta, se conservan las dos y se reintenta. Límite que comparte con la web: una petición retenida puede llegar más tarde y sustituir a una clave posterior. Se resuelve cambiando la contraseña y generando otra después: la retenida lleva la contraseña anterior y ya no vale.
- **Dos pasos**: la app usa solo el secreto que manda el servidor y construye ella la dirección `otpauth` (SHA-1, 6 cifras, 30 s), también al configurar el administrador. Si la activación queda sin respuesta, la cuenta dice si está activada, pero no con qué clave: no se borra ninguna hasta comprobar cuál funciona.
- **Sesiones**: se dan por cerradas las que el servidor deja de listar. «En todos los dispositivos» exige la confirmación del servidor y que deje de aceptar esta sesión; si no consta, se puede cerrar solo en este teléfono. Al terminar la sesión se borran también las claves que guardó la web, desde una página de la propia app. Sin perfiles de WebView, las cuentas de un mismo servidor comparten ese almacén, que guarda un solo registro con su usuario: se borra únicamente si es el de esta cuenta. Si el explorador no llegó a saber qué usuario es, o si el borrado falla, el registro se queda; está cifrado y sin su sesión no se abre.
- **Datos de este dispositivo**: borra la copia del árbol, los recientes, las miniaturas y los datos locales de la web de esa cuenta; no toca las subidas ni lo de otras cuentas, y avisa si algo no se pudo borrar. Aquí se olvidan también las referencias de claves tras restaurar un respaldo.
- Salir, bloquear, cambiar de cuenta o perder la sesión borra lo que esté a medias. La pantalla impide capturas.
- **Portapapeles**: la clave de recuperación y la de dos pasos se borran al minuto, al salir de su pantalla o al bloquear, solo si siguen siendo lo último copiado. En segundo plano Android no deja mirarlo: se borran al volver a la app. Un gestor de portapapeles puede haberlas guardado antes.
- **Límites**: sin medidor de contraseñas en el WebView, ese cambio se hace en la web. Con el explorador apagado, todos los ajustes de la cuenta siguen en la web.

## Explorador nativo

Es la pantalla por defecto. Se apaga en Ajustes de la app → «Explorador nativo», por dispositivo; quien lo apagó en una versión anterior lo sigue teniendo apagado. Muestra «Mi unidad», «Compartido conmigo», «Recientes», «Destacados», la papelera y la búsqueda sin usar la página del servidor: la app sincroniza, descifra, cambia, sube y descarga con su propio código (`explorer/`, `ui/ExplorerScreen.kt`). Lo demás se abre en la web.

- **Sesión**: usa la cookie del perfil de la cuenta, fijada al abrir. Si cambia, se abre de nuevo; si el servidor la rechaza, borra claves y datos y la web pide iniciar sesión.
- **Claves**: las de `KeyVault`. Si no hay, pide la contraseña, la deriva en el teléfono y comprueba la identidad; no envía nada derivado de ella ni inicia otra sesión. Es lo que ve quien actualiza con la sesión ya abierta, con una explicación y «Seguir en la web», que se recuerda en esa cuenta. Para volver: selector de cuentas → «Usar el explorador nativo», o encender el ajuste.
- **Árbol** (`DriveTree`): el propio y lo recibido, en memoria y en un solo hilo de trabajo. No se fía del servidor: aplica el camino de claves y los suelos de epoch de [criptografia.md](criptografia.md) §2.18, y acota ciclos, profundidad y tamaños. Tope de 100 000 elementos entre los dos; por encima, la web.
- **Marcas** (`files/floors/<cuenta>`): la mayor epoch abierta de cada nodo y el último llavero visto, solo ids y números. Sobreviven al cierre de sesión y se borran al quitar la cuenta. Si el administrador restaura un respaldo de la base de datos, se olvidan desde los ajustes de la cuenta.
- **Copia del árbol** (`files/trees/<cuenta>`, `TreeFile.kt`): lo último sincronizado, con nombres y sin claves, cifrado ([criptografia.md](criptografia.md) §2.3). Se enseña al abrir, antes que la red, y sin conexión permite recorrer y buscar. Hasta sincronizar no se cambia, sube ni descarga nada. No toca las marcas: lo que quede por debajo de ellas, o cuelgue de algo que lo esté, sale como revertido y sin nombre. Se borra al cerrar la sesión, si el servidor la rechaza, al quitar la cuenta y al apagar el explorador (si la app muere antes, al arrancar). Si se revoca la sesión desde otro sitio, los nombres siguen a la vista sin conexión, tras el bloqueo de la app, hasta que esta conecta: el servidor la rechaza y se borra todo; si está dañada o es de otra sesión, se descarta. Máximo, 64 MiB. Con 100 000 elementos ocupa unos 32 MiB; en la JVM de un ordenador se abre en medio segundo y buscar tarda unas décimas, medio segundo la primera vez.
- **Compartido conmigo** (`SharedFetch.kt`): solo de dueños cuyas claves ya aceptó la cuenta y no han cambiado. A quien comparte por primera vez, o cambió de claves, se le acepta ahí mismo, viendo su huella. Con permiso de editor valen los mismos cambios y subidas; entre raíces distintas no se mueve, se copia, y todo se puede copiar a «Mi unidad». Lo que se tira solo lo restaura su dueño. Los contenidos se vuelven a pedir si cambia la lista, al entrar, al tirar para actualizar, tras un cambio o cada cinco minutos. Si uno no cabe en memoria se queda fuera y se ofrece la web; los demás siguen. Si un grant cambia, lo suyo deja de verse hasta bajarlo de nuevo. Antes de escribir se piden el grant y la cadena vigentes, sin bajar árboles; si cambiaron, no sale nada con lo anterior.
- **Búsqueda** (`Search.kt`): solo en nombres y solo en el teléfono, con las reglas y filtros de la web. Ver los resultados no pide nada al servidor. Se enseñan los 2000 mejores.
- **Recientes** (`Recents.kt`): lo abierto, descargado y subido desde el explorador de este teléfono, cifrado en `files/recents/<cuenta>`, junto con la fecha de lo propio. La web lleva su propia lista en cada navegador.
- **Miniaturas** (`Derivatives.kt`): en la cuadrícula, las que ya existen, cifradas. Antes de decodificarlas se comprueban la versión, el tamaño, la estructura y las dimensiones, y el decodificador confirma estas antes de reservar memoria. En disco (`cache/thumbs/<cuenta>`, 64 MiB) quedan cifradas. Al subir una foto de hasta 64 MiB y 50 megapíxeles la app genera su miniatura y su vista previa, sin EXIF; vídeos, PDF y las que fallen las genera la web al verlos.
- **Descargas**: en streaming, dos a la vez, comprobando cada trozo antes de escribirlo. Un corte de red se reanuda con `Range`. Si falla o se cancela no queda nada. Solo baja la versión que el árbol da por actual. Al bloquear la app siguen, y «Abrir con» espera al desbloqueo; si antes se cierra o cambia la sesión, el archivo se borra sin abrirse. Las de 8 MiB o más usan el servicio en primer plano. En Android 8 y 9 un cierre forzado puede dejar el archivo parcial.
- **Cambios** (`Changes.kt`): crear carpeta, renombrar, mover, copiar, mandar a la papelera, destacar y selección múltiple (pulsación larga); mover y tirar se pueden deshacer. Los ids los elige el teléfono: si una respuesta se pierde, se sincroniza y se mira si el cambio ya ocurrió antes de repetirlo. Un lote que falla dice cuántos hizo y «Reintentar» sigue con el resto. Lo que quita acceso a alguien cambia las claves en la app (ver [Compartir](#compartir-y-rotar-claves)). Antes de cada movimiento se sincroniza siempre; si alguien comparte la carpeta en ese último instante, el servidor marca que hay que cambiar las claves, la app lo avisa y se termina en «Compartir». Copiar archivos necesita un servidor que compruebe la versión de origen (`sourceVersionId`); con uno anterior se ofrece la web.
- **Papelera** (`Changes.kt`, `ui/TrashScreen.kt`): lo propio que se tiró, con los días que le quedan según el servidor. Restaurar lo devuelve a su carpeta o, si ya no está, a «Mi unidad»; si con eso alguien pierde el acceso, se cambian las claves. Eliminar y vaciar piden confirmación y solo tocan lo que se enseñó al confirmar y que siga en la papelera; lo que otro dispositivo restauró se conserva. Tras eliminar se quitan del llavero, y después del teléfono, los permisos, las rotaciones anotadas y los suelos de lo eliminado, como en la web. Antes de pedirlo se apunta en el teléfono qué se eliminará; si no se puede guardar, no se elimina. Solo se olvida lo que tras pedirlo ya no está. Si se pierde la respuesta, la nota se queda por si la petición llega más tarde y se termina al sincronizar, pero nunca se vuelve a pedir sola; un rechazo del servidor la retira, y lo restaurado conserva lo suyo. Las revocaciones de enlaces se conservan. Una rotación anotada sobre algo que el servidor no enseña no impide eliminar: se avisa, se retoma sola si vuelve a verse y se puede «Descartar».
- **Detalles y versiones** (`Details.kt`, `ui/DetailsScreen.kt`): desde el menú de un elemento, la selección, el botón de la carpeta y el visor. Una versión antigua se ve, descarga y restaura solo si es justo la elegida y se abren su clave y sus metadatos. Restaurar no descarga el contenido: si estuviera dañado, la anterior sigue en la lista y se puede volver a ella. Las fechas y quién subió una versión los dice el servidor, sin firmar. Para subir una versión nueva se sube un archivo con el mismo nombre y se elige reemplazar, como en la web. De lo propio enseña también las personas con acceso, los enlaces y las solicitudes, con las comprobaciones de «Compartir», y abre ese diálogo para cambiarlos.
- **Almacenamiento**: al pie del menú. Se mide al abrirlo y tras eliminar; con el 90 % ocupado dice qué se puede liberar y lleva a la papelera.
- **Subidas** (`Uploads.kt`): archivos y carpetas con el selector del sistema, y lo compartido desde otras apps si el explorador está encendido y abierto (si no, lo sube la web). Dos a la vez, en grupos de hasta 8 trozos de 1 MiB según la red; como mucho unos 32 MiB en memoria. Se pausan, cancelan y reanudan con los trozos que faltan. Hasta 10 000 archivos y 64 niveles por carpeta. Si la app donde está el archivo deja de responder (2 minutos sin entregar nada, 10 al abrirlo), la subida falla y se puede reintentar.
- **Reanudar tras cerrarse la app**: la cola queda en `files/uploads/<cuenta>`, cifrada con una clave derivada de la clave maestra y sin claves de contenido. Continúa al volver a abrir el explorador si se conserva el permiso sobre el archivo y no ha cambiado (tamaño y fecha). Sin fecha se empieza de cero. Lo que vino de otra app no conserva el permiso: la app lo avisa y pide elegirlo de nuevo. Se borra al cerrar la sesión, si caduca y al quitar la cuenta; con el explorador apagado se conserva. Un permiso se suelta cuando ninguna cuenta lo usa; si hay subidas pendientes en una cuenta sin abrir, se espera a abrirla. La web del mismo teléfono ve esas subidas como interrumpidas: no hay que cancelarlas allí.
- **Ir a la web**: llevan a ella la administración (en el menú, solo a administradores), las importaciones desde USB sin aceptar, «Ver en la web» en el visor, copiar con un servidor anterior y lo compartido que no cabe en el teléfono. Se va con sus rutas, y `/folders/<carpeta>#item=<id>` (abre el elemento) o `#select=<id>` (lo selecciona). Si la página ya está cargada se navega con `history.pushState`, sin recargarla; si aún no está lista, espera hasta 8 segundos. Atrás vuelve al explorador al llegar al punto de entrada. Un servidor anterior a esto abre la carpeta sin más.
- **Visor**: al tocar un archivo; ver [abajo](#visor-nativo).
- **Recibido sin aceptar**: lo de una solicitud propia se acepta solo al sincronizar, o al tocarlo. Las importaciones desde USB se aceptan en la web.

## Compartir y rotar claves

«Compartir» se abre desde el menú de un elemento propio y desde el visor (`ui/ShareScreen.kt`, `explorer/Sharing.kt`, `explorer/ShareOps.kt`): personas, enlaces públicos y, en carpetas, solicitudes de archivos, con las reglas y textos de la web. Cerrar el diálogo no corta lo que esté en marcha; si acaba mal, sale un aviso.

- **Personas**: la primera clave vista se fija y el diálogo enseña su huella para compararla. Si cambia, hay que aceptar justo la que se ve; si no lleva una firma válida, no se puede aceptar.
- **Rotación** (`crypto/Rotation.kt`, `explorer/Rotations.kt`): quitar un acceso, revocar un enlace o sacar algo de una carpeta compartida pone claves nuevas. Antes se anota en el llavero cifrado, así que un corte se retoma al volver a sincronizar, también desde la web. El plan del servidor se comprueba entero: suelos, que no falte nada de lo que el teléfono conoce y quién recibe la clave. Con cualquiera de las dos claves de una persona cambiada, su permiso no se renueva. Lo que no se mantiene se avisa siempre con su motivo, también si la rotación la disparó escribir, mover o restaurar. Lo que no se puede abrir la bloquea hasta que el dueño acepte la lista: qué va a la papelera y qué se queda con un nombre provisional, sin perder el remitente declarado si aún se lee. Se da por hecha solo si, al releer, está todo como se mandó. Con un plan de más de 32 MiB se hace en la web.
- **Si falla al retomarla**: lo pasajero (red, servidor ocupado, otro dispositivo a la vez) se reintenta entre 15 segundos y 15 minutos; lo demás espera a «Reintentar».
- **Límite**: que el servidor oculte o pierda datos después de confirmarla no se puede detectar aquí.
- **Marcas contra reversiones**: si no caben en el disco, se avisa, se reintenta y no se escribe en lo afectado; leer sí. Al salir de algo compartido se conserva la suya. Con 5000 enlaces y solicitudes revocados solo se olvidan los que consta que ya no abren nada: su carpeta tiene claves posteriores comprobadas, o la eliminó el usuario para siempre desde este teléfono. De qué carpeta eran cuenta solo si coincide con lo anotado al crearlos o si su copia cifrada abre con ella. Que el servidor diga que no existe no basta. Si no hay ninguno, no se revoca más y se dice.
- **Rotación que solo pide el servidor**: no se hace sola; la inicia el dueño en «Compartir».
- **Enlaces y solicitudes**: la clave va tras `#` y no sale en ninguna petición. Direcciones y contraseñas están solo en memoria y se olvidan al cerrar el diálogo o bloquear. «Copiar» las marca como sensibles y, a diferencia de los secretos de los ajustes, no las borra después; «Enviar…» las da a la app que se elija.
- **Para otras pantallas** que puedan quitar acceso, como restaurar de la papelera: `Rotations.withAccessCheck(id, to, onPending) { … }`, dentro de `Changes.exclusive`.

## Visor nativo

Fotos, vídeo, audio, PDF y texto a pantalla completa, sin la página del servidor (`explorer/Viewer.kt`, `viewer/`, `ui/ViewerScreen.kt`). Se desliza de un archivo a otro en el orden de la lista. Vive con el explorador: girar no lo cierra; bloquear la app, cambiar de cuenta o perder la sesión, sí, y borra sus claves.

- **Contenido**: se abre como una descarga, con la versión vigente y las mismas comprobaciones. Fotos y texto se bajan enteros a memoria. Vídeo y PDF se leen por rangos con `ContentReader`: bloques de 1 MiB (4 si el archivo usa trozos mayores), 8 MiB en memoria y ningún byte sin comprobar. Nada en claro en disco.
- **Proceso aislado** (`DecoderService`): decodifica imágenes y PDF sin permisos ni claves, uno por archivo, y muere con él. La app comprueba las medidas de lo que devuelve, y lo mata si la hace esperar 20 segundos, sin contar la red. Antes de Android 10 solo puede haber uno: hasta que consta que murió el anterior no se abre otro archivo.
- **PDF**: `PdfRenderer` lee un descriptor de `openProxyFileDescriptor`, respaldado por `ContentReader`. La política de AOSP permite que un proceso aislado lo lea (Android 8 a 16); si un fabricante lo impidiera, se vería «está dañado o este dispositivo no sabe mostrarlo».
- **Vídeo y audio**: Media3 ExoPlayer, solo el reproductor, con un `DataSource` propio. Sin caché, sin métricas y con sus registros apagados. Los formatos dependen de los códecs del teléfono.
- **Riesgo residual del vídeo y el audio**: sus contenedores (MP4, MKV, Ogg…) se analizan dentro de la app, que tiene claves, y no en el proceso aislado. Es código Java con topes de memoria y de vueltas (`viewer/Containers.kt`), y los códecs van en el proceso de Android, pero un archivo preparado aún podría gastar memoria o CPU de la app. Conviene mantener Media3 al día.
- **Permiso retirado**: el visor cierra el archivo en cuanto la app se entera, al sincronizar o si el servidor niega una lectura. Un servidor malicioso puede ocultárselo.
- **Topes**: imagen de 32 MiB, 50 megapíxeles y 30 000 px de lado; PDF de 64 MiB; texto de 1 MiB. Un SVG solo enseña su vista previa cifrada, si la tiene. Las animaciones necesitan Android 9.
- **Texto**: UTF-8, UTF-16 o Windows-1252; nunca se interpreta como HTML ni Markdown.

## Cifrado nativo

`crypto/` es la versión Kotlin de `packages/crypto` (formato v1 de [criptografia.md](criptografia.md)): claves, sobres, identidad, metadatos, enlaces, solicitudes y formato de archivo. Es la base de la app nativa ([plan](app-nativa.md)). Lo usan el inicio de sesión y el explorador nativo; en la web, los archivos se siguen cifrando y descifrando en la página.

- libsodium 1.0.20 con lazysodium y JNA; AES-GCM y HMAC con `javax.crypto`. La APK lleva las bibliotecas nativas para `arm64-v8a`, `armeabi-v7a` y `x86_64`.
- `proguard-rules.pro` conserva JNA y lazysodium: el código nativo busca sus clases por el nombre.
- Las pruebas JVM usan la libsodium de escritorio y leen `packages/crypto/test-vectors/*.json` directamente. Si cambia el formato, se regeneran allí (`pnpm --filter @fers-drive/crypto vectors:generate`) y se adapta la app en el mismo cambio.
- La primera llamada carga la biblioteca y Argon2id tarda: nunca en el hilo principal.

## Compilar

Requisitos: JDK 17 o posterior (probado con 21) y el SDK de Android (plataforma `android-37.2`, build-tools 37). Con `ANDROID_HOME` definido o un `local.properties` con `sdk.dir=…`:

```bash
cd apps/android
./gradlew :app:testDebugUnitTest :app:lintDebug   # pruebas JVM y lint
./gradlew :app:assembleDebug                      # app/build/outputs/apk/debug/app-debug.apk
./gradlew :app:assembleRelease                    # app/build/outputs/apk/release/
```

La versión se fija con `-PfdVersionName=x.y.z -PfdVersionCode=N` (por defecto `0.2.0`/1). El build de depuración usa el id `io.github.marcosalcaraz.fersdrive.debug`, así que convive con el de release.

### Firma

El release se firma solo si se indica un archivo de propiedades con `storeFile`, `storePassword`, `keyAlias` y `keyPassword`, por la variable de entorno `FD_ANDROID_KEYSTORE_PROPERTIES` o por la propiedad de Gradle `fdKeystoreProperties` (por ejemplo en el `gradle.properties` de tu usuario, fuera del repositorio). El build no tiene ninguna ruta por defecto: sin ninguna de las dos sale sin firmar. El almacén de claves y sus contraseñas **nunca** van al repositorio (`.gitignore` excluye `*.jks`, `*.keystore` y `keystore.properties`).

Quien distribuya su propia compilación debe usar su propia clave y su propio `applicationId`: una APK firmada con otra clave no puede actualizar la app instalada.

## CI y publicación

- `.github/workflows/android.yml`: en PR y push que toquen `apps/android/` o los vectores de `packages/crypto`, verifica el `gradle-wrapper.jar`, ejecuta las pruebas, la lint y construye debug y release sin firmar; sube la APK de depuración como artefacto.
- `.github/workflows/android-release.yml`: con una etiqueta `android-v<x.y.z>` y solo si la variable del repositorio `FD_PUBLISH_ANDROID` es `true`, construye la release firmada con los secretos `ANDROID_KEYSTORE_B64` (el `.jks` en base64), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` y `ANDROID_KEY_PASSWORD`, y la adjunta (con su SHA-256) a una GitHub Release. `versionCode = mayor·100000 + menor·100 + parche`.

El aviso de actualizaciones de la app consulta las releases `android-v*` del repositorio de referencia (`UPDATE_REPO` en `app/build.gradle.kts`); una distribución propia debe cambiarlo o dejarlo vacío para desactivarlo.

## Prueba manual en un teléfono

Las pruebas automáticas cubren la lógica sin dispositivo (validación del puente, URLs, trozos, navegación, versiones, cuentas). Lo que depende del WebView y del sistema se prueba a mano con la APK instalada (el servidor necesita la web con el puente, change `21-web-movil`):

1. **Añadir servidor**: escribir el dominio sin `https://` → muestra «Fer's Drive x.y.z»; probar también `http://…` (rechazado) y un dominio que no sea Fer's Drive (aviso).
2. **Inicio de sesión nativo**, con la APK de release (R8 podría haber quitado algo que JNA necesita):
   - usuario, contraseña y TOTP → se abre la unidad sin volver a pedir la contraseña; cerrar la app del todo y volver: la sesión sigue. Anotar cuánto tarda «Comprobando…» (Argon2id, 64 MiB) en un teléfono modesto;
   - contraseña mala, código malo, sin red y modo avión a mitad → mensaje claro y se puede repetir;
   - con Turnstile (origen dedicado y sin él): el recuadro se resuelve en la pantalla nativa, y tras un intento fallido se renueva;
   - «Usar el formulario web» y «¿Olvidaste tu contraseña?»; atrás desde el código vuelve a la contraseña;
   - cerrar la app a la fuerza en «Abriendo tu unidad…» → al volver pide iniciar sesión;
   - revocar la sesión desde otro dispositivo → vuelve la pantalla nativa con el aviso de sesión caducada;
   - gestor de contraseñas, teclado sobre los campos, lector de pantalla y tema oscuro;
   - servidor anterior a esta función: aparece su formulario web, como antes.
3. **Alta, configuración y recuperación nativas**, también con la APK de release:
   - pegar un enlace de invitación en «Añadir servidor» → alta en la app → primeros pasos con la sesión abierta; anotar cuánto tarda el medidor la primera vez y «Generando tus claves…»;
   - el medidor da la misma nota que la web con contraseñas malas y buenas; con un WebView antiguo aparece el formulario web;
   - guardar el kit en el teléfono y en un proveedor en la nube, cancelar el selector, y volver con el bloqueo de la app activado: la clave sigue ahí y el archivo está completo;
   - la captura y Recientes salen en negro; al copiar la clave, Android 13+ no la enseña;
   - configuración del admin: leer el QR desde otro teléfono, copiar el secreto, código malo y código bueno;
   - recuperación con y sin TOTP: las demás sesiones se cierran y la clave anterior deja de valer;
   - atrás, recargar, cambiar de cuenta y cerrar la app en cada paso; modo avión justo al confirmar → «Reintentar», y si se había creado, el inicio de sesión lo explica;
   - Turnstile en alta, configuración y recuperación, con «Reintentar la comprobación» a los 15 segundos;
   - lector de pantalla con la clave, teclado sobre los campos, texto grande y tema oscuro.
4. **Cuentas**: añadir una segunda cuenta en el mismo servidor y otra en un servidor distinto; cambiar entre ellas desde el selector (y desde el botón de cuentas de la web) sin cerrar sesión; cada una ve solo sus archivos; renombrar y quitar una (pide confirmación; al volver a añadirla pide login).
5. **Compartir una foto hacia la app**: desde la galería, Compartir → Fer's Drive → elegir cuenta → la web sube la foto; probar también varias fotos y un texto.
6. **Descargar**: guardar un archivo → aparece en Descargas con su nombre y se abre bien.
7. **Abrir con / Compartir**: abrir un PDF con otra app y compartir una imagen por otra app; a los 10 minutos (o al reiniciar la app) no quedan temporales.
8. **Subir desde la web**: botón de subir → selector del sistema con varios archivos.
9. **Bloqueo**: activado por defecto; al abrir pide huella o PIN; con 1 minuto, salir 2 minutos y volver → bloqueada y sin contenido visible; cancelar el diálogo deja la pantalla de bloqueo.
10. **Subida larga con la pantalla apagada**: subir un archivo de varios GB, apagar la pantalla 10 minutos → la notificación «Subiendo a Fer's Drive» sigue y la subida termina.
11. **Enlaces externos**: «Código fuente» del pie abre el navegador; atrás vuelve por el historial de la web y luego sale.
12. **Ajustes de la app**: idioma inglés/español, tema claro y oscuro distinto del del sistema (también los iconos de las barras), «Impedir capturas» (la captura sale negra), acerca de con licencia, atribución y código fuente.
13. **Vídeos** (mejor con uno MP4, uno MOV de iPhone, uno MKV y uno grabado en HEVC):
    - abrir, saltar a la mitad, pausar más de 10 minutos y seguir: continúa en el mismo punto;
    - pantalla completa: girar, atrás (vuelve al visor en la misma posición), la pantalla no se apaga y, con «Impedir capturas», la captura sale negra;
    - con un vídeo a pantalla completa, dejar que la app se bloquee y cambiar de cuenta: deja de verse y de oírse;
    - uno que el teléfono no admita: mensaje, «Descargar» y «Abrir con…»;
    - los mismos archivos en Safari (Mac y iPhone), que las pruebas automáticas no cubren.
14. **Explorador nativo**, también con la APK de release:
    - instalación nueva: encendido. Actualizar sin haber tocado el ajuste: encendido; habiéndolo apagado: sigue apagado;
    - apagado: nada cambia. Encendido tras un inicio de sesión nativo: abre sin pedir nada; con una cuenta que entró por el formulario web: pide la contraseña una vez, explica por qué y deja seguir en la web; al volver a abrir no pregunta, y el selector de cuentas ofrece activarlo. Contraseña mala y sin red: mensaje claro;
    - una carpeta con miles de archivos: desplazarse sin tirones mientras aparecen los nombres; orden, lista y cuadrícula se conservan al reabrir;
    - tirar para actualizar; cambiar algo desde otro dispositivo y verlo; modo avión con la lista a la vista;
    - modo avión, cerrar la app del todo y abrirla: se ve lo último y se puede buscar, con el aviso y sin acciones de cambio; al volver la red, todo vuelve sin perder el sitio;
    - buscar con acentos y sin ellos, con cada filtro y con un intervalo de fechas; abrir un resultado y volver a la búsqueda;
    - «Compartido conmigo»: con alguien sin aceptar (su huella y el botón de aceptar), aceptado, de solo lectura y con permiso de editor (crear, subir, mover dentro, copiar a «Mi unidad»); dejar de compartir y tirar para actualizar; quitar el permiso de editor durante una subida larga (no se completa);
    - miniaturas en cuadrícula con muchas fotos y desplazamiento rápido; subir una foto en vertical, una HEIC y una de 50 megapíxeles, y ver su miniatura en la app y en la web;
    - con TalkBack: buscador, filtros, avisos, resultados y secciones de Recientes;
    - atrás por varias carpetas (vuelve a la misma posición) y salir desde «Mi unidad»;
    - abrir el menú lateral → al pie, lo usado y lo que queda (con cuota, de la cuenta; un administrador sin cuota, del servidor);
    - abrir la web con «Ver en la web» del visor → atrás vuelve al visor. Repetir con «Administración» del menú lateral (solo la ve un administrador), una importación desde USB sin aceptar y un vídeo a pantalla completa (al volver, deja de sonar);
    - empezar una subida en la web, volver al explorador y abrir otra cosa en la web: la subida sigue;
    - descargar, abrir con y enviar: uno grande cortando la wifi a mitad (continúa), cancelar (no queda nada en Descargas), llenar el teléfono, y en Android 8 o 9 el permiso;
    - bloquear la app durante «Abrir con»: el selector sale al desbloquear y no se ve ningún nombre, tampoco en Recientes;
    - revocar la sesión desde otro dispositivo: desaparece la lista y se pide iniciar sesión; al entrar, vuelve el explorador;
    - dos cuentas: cambiar entre ellas, y compartir una foto desde la galería (pide la carpeta y la sube el explorador; con él apagado, la web);
    - crear, renombrar, mover, copiar, destacar y tirar, uno y varios (pulsación larga), y deshacer; mover algo fuera de una carpeta compartida: se mueve, y quien tenía acceso deja de verlo;
    - subir varios archivos y una carpeta con subcarpetas y nombres repetidos; pausar, reanudar, cancelar, y cortar la wifi a mitad; abrir lo subido en la web;
    - una subida de varios GB con la pantalla apagada 10 minutos: la notificación sigue, con porcentaje y sin nombres; «Detener» la deja en pausa;
    - forzar el cierre de la app a mitad y volver: continúa. Repetir con algo compartido desde otra app (pide elegirlo) y editando el archivo entre medias (empieza de cero);
    - bloquear la app durante una subida y con el selector de archivos abierto: la subida sigue y lo elegido se añade al desbloquear;
    - cerrar sesión con una subida a medias: se para, y al entrar otra vez no aparece;
    - en Android 15 o posterior, agotar el tiempo del servicio (`adb shell device_config put activity_manager data_sync_fgs_timeout_duration 60000`): la subida queda en pausa y sigue al volver a la app;
    - subir un archivo grande que esté solo en la nube (Drive u otra app con documentos): lento, pero termina; pausarlo mientras se baja responde al momento;
    - elegir archivos y cancelar en la pregunta de duplicados: `adb shell dumpsys activity permissions` no conserva esos permisos;
    - con dos cuentas, subir el mismo archivo en las dos y cerrar la sesión de una: la otra continúa tras cerrar la app;
    - lector de pantalla (cada fila dice nombre, tipo, fecha y tamaño), texto grande, tema oscuro, inglés y girar.
15. **Visor nativo**, con la APK de release (en ella actúa R8) y, si se puede, en un Android 8 o 9 y en uno reciente de otra marca:
    - tocar una foto en una carpeta, una búsqueda, Recientes, Destacados y «Compartido conmigo»; deslizar varias; atrás vuelve al mismo sitio. Lo mismo al ir a otra foto y volver;
    - fotos: vertical con EXIF, HEIC, AVIF, PNG con transparencia, GIF y WebP animados, SVG (vista previa reducida o ficha) y una de 50 megapíxeles; pellizcar, doble toque y arrastrar; ampliada, no se pasa a otra al arrastrar;
    - PDF: **que se abra** (es lo que comprueba el descriptor en el proceso aislado), uno de más de 200 páginas, ampliar y desplazarse en diagonal, uno con contraseña, uno roto y uno de más de 64 MiB;
    - vídeo: uno grande, saltar a la mitad, pantalla completa, girar, atrás, sonido solo, uno no admitido, y con «Impedir capturas» una captura sale negra. Cortar la wifi: sigue al volver, o avisa y «Reintentar» continúa donde iba;
    - audio: que ceda ante una llamada u otra app y pause al desconectar los auriculares;
    - texto con acentos en varias codificaciones, código, un `.html` con `<script>` (se ve el código), seleccionar entre líneas y «Copiar todo»;
    - bloquear la app y cambiar de cuenta con un vídeo sonando: se calla, y al volver se ve la lista. Lo mismo con la red muy lenta, justo al abrirlo: sin tirones;
    - dejar de compartir desde otra cuenta un vídeo que se está viendo: se para en la siguiente sincronización;
    - desde el visor: descargar, abrir con, enviar, destacar, renombrar y tirar (pasa al siguiente, y «Deshacer»);
    - deslizar deprisa por 50 fotos: `adb shell ps -A | grep decoder` acaba con uno o ninguno, y la memoria no crece sin fin. En Android 8 y 9, además, que todas acaben abriéndose, sin quedarse en un error que «Reintentar» no quite;
    - con la red muy lenta, una foto de 20 MB que tarde más de 20 segundos en bajar: se abre;
    - pasar deprisa las páginas de un PDF pesado: las que quedan a la vista salen sin esperar a todas las anteriores;
    - modo avión: la ficha dice que no hay conexión, y al volver la red se abre;
    - TalkBack: nombre al pasar de archivo, acciones «Acercar» y «Alejar», páginas del PDF, controles del vídeo que no se esconden; texto grande e inglés.
16. **Papelera, detalles y versiones**, con la APK de release:
    - actualizar desde la versión anterior sin conexión: se ve la última copia; al volver la red aparecen las fechas de la papelera;
    - papelera desde el menú: fecha, días que quedan, orden por «Eliminado», lista y cuadrícula; tocar un archivo y una carpeta: aviso de que hay que restaurarlos;
    - restaurar uno y varios; uno cuya carpeta también está en la papelera (vuelve a «Mi unidad»); uno de una carpeta compartida que ya no existe (vuelve a «Mi unidad», cambia las claves y la otra persona deja de poder abrirlo);
    - eliminar uno, varios y vaciar: la confirmación dice cuántos. Con ella abierta, restaurar uno desde otro dispositivo: ese se conserva. Cortar la wifi a mitad y «Reintentar»;
    - el almacenamiento del menú baja después; con más del 90 % ocupado, «Ir a la papelera»;
    - detalles de un archivo, una carpeta, «Mi unidad», varios elegidos, algo recibido y uno que llegó por una solicitud (remitente); desde el visor con un vídeo sonando: se calla, y atrás vuelve a él;
    - versiones: ver una antigua (foto, PDF, vídeo y texto), descargarla, restaurarla y eliminarla; en algo compartido, como lector y como editor; en la papelera, solo descargar;
    - con una versión antigua a la vista: girar, bloquear la app (al volver están los detalles, sin ella), cambiar de cuenta y atrás paso a paso;
    - detalles de algo compartido: personas, enlaces y solicitudes; «Gestionar el acceso», quitar a alguien y volver: ya no sale;
    - eliminar una carpeta compartida con un cambio de claves a medias: no queda ningún aviso después;
    - modo avión con los detalles abiertos: avisa, y al volver la red salen las versiones;
    - TalkBack en la papelera, los detalles y los botones de cada versión; texto grande, teléfono estrecho, tema oscuro e inglés.
17. **Compartir**, con la APK de release, dos cuentas y la web abierta con una de ellas:
    - compartir una carpeta como lector y como editor, desde el menú y desde el visor; la otra cuenta ve tu huella, acepta y abre los archivos, en la app y en la web. Comparar las huellas de los dos lados;
    - cambiar el papel; quitar el acceso: pide confirmación, dice que actualiza las claves, la otra cuenta deja de ver la carpeta y tú abres todo, también en la web. Repetir con una carpeta de miles de archivos y anotar cuánto tarda;
    - quitar un acceso y, mientras actualiza, cortar la red o cerrar la app a la fuerza: al volver se termina solo y lo avisa;
    - quitar un acceso en la app y otro en la web a la vez;
    - enlace sin contraseña y con ella, con caducidad y con límite: copiar (Android 13 o posterior no enseña el texto), enviar por otra app y abrirlo en un navegador sin sesión. Editar cada cosa; revocar;
    - solicitud de archivos: crear, subir algo desde un navegador sin sesión, sincronizar y ver el archivo con su nombre; cerrar y borrar;
    - «Quitar de compartido conmigo»;
    - con el diálogo abierto y un enlace a la vista: girar (sigue), bloquear y cambiar de cuenta (se cierra), captura con «Impedir capturas» (negra), modo avión (mensaje claro);
    - TalkBack en todo el diálogo, texto grande, teclado sobre los campos, tema oscuro e inglés.
18. **Ajustes de la cuenta**, con una cuenta de pruebas y otro dispositivo con la sesión abierta:
    - cambiar la contraseña: el otro dispositivo sale, este no; abrir algo en la web desde el explorador y cerrar la app del todo: no se pide entrar de nuevo. Entrar en otro sitio con la nueva;
    - repetirlo cortando la red justo al pulsar «Cambiar contraseña», y otra vez cerrando la app a la fuerza: al volver dice qué contraseña vale, y es verdad;
    - contraseña actual mala y contraseña nueva débil: mensaje claro;
    - clave de recuperación: guardar el kit, copiar, un grupo mal, confirmar y recuperar la cuenta con ella. Bloquear la app con la clave a la vista: se descarta y lo dice;
    - dos pasos: escanear el QR desde otro teléfono, «Abrir en la app de códigos» en este (con una instalada y sin ninguna), activar, entrar con código y desactivar. Con el administrador, no se puede desactivar;
    - sesiones: cerrar una, las demás y todas; tras cerrarlas todas se pide entrar y no queda nada a la vista;
    - fallar la contraseña a propósito desde otro sitio: el aviso sale en el explorador, y «Entendido» lo quita también en la web;
    - borrar los datos locales con una subida en marcha: la subida sigue; «Olvidar las referencias de claves» pide confirmación y vuelve a abrir la unidad;
    - cortar la red justo al activar los dos pasos: no dice que se activó ni que no, y el aviso sigue al volver a abrir la app. Con la red cortada, «Cerrar sesión solo en este teléfono» pide entrar y no deja claves;
    - copiar la clave de recuperación y la de dos pasos: desaparecen del portapapeles al minuto, al salir y al volver de otra app; lo copiado después en otra app no se toca;
    - una captura sale negra, también en el alta y en la recuperación; gestor de contraseñas, TalkBack, texto grande, inglés y girar a mitad de un formulario (no se pierde).
19. **Rotación**: girar el teléfono durante una subida o un login no recarga la página.

## Licencia

AGPLv3 o posterior con el término 7(b): los ajustes muestran la licencia, la atribución «Fer's Drive, por Fernando Alcaraz» (enlazada a <https://github.com/MarcosAlcaraz>) y el enlace al código fuente. El icono es propio (derivado del logo de la web); no hay recursos de Google más allá de los componentes Material.

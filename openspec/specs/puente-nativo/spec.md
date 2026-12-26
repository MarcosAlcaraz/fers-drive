# puente-nativo Specification

## Purpose

Lado web del puente entre la web y la app Android de Fer's Drive: detección, sobre de los mensajes, límites, guardar o compartir por la app, archivos compartidos con la app, sesión, cuentas, actividad de subidas y enlaces externos. Contrato completo en `docs/puente-nativo.md`.

## Requirements

### Requirement: Detección de la app nativa
La web SHALL usar el puente solo si el user agent termina en ` FersDriveAndroid/<semver>`, existe `window.fersDriveNative` con `postMessage` y el documento es el de nivel superior. Sin esas tres condiciones la web MUST comportarse exactamente igual que en un navegador y MUST NOT reenviar nada a un iframe.

#### Scenario: Navegador normal
- **WHEN** la web se abre en un navegador sin `window.fersDriveNative`
- **THEN** no envía ningún mensaje, no muestra «Cuentas» y descarga como antes

#### Scenario: Iframe
- **WHEN** un documento del mismo origen dentro de un iframe tiene el objeto del puente
- **THEN** no lo usa

### Requirement: Saludo inicial
Al arrancar dentro de la app la web SHALL enviar `hello` y solo con una respuesta válida (`{appVersion, platform: 'android', features}`) SHALL activar las funciones nativas. `features` es informativo en la versión 1: toda app v1 implementa todos los mensajes.

#### Scenario: Resultado inválido
- **WHEN** la app responde a `hello` con `platform: 'ios'`
- **THEN** la web sigue como en un navegador

### Requirement: Sobre de los mensajes
Toda petición web→nativo SHALL ser la cadena JSON `{v:1, id, type, …}`; las respuestas `{v:1, id, ok, result?|error?}`, con `error` como código o `{code, message?}`; los eventos `{v:1, type:'event', event, …}`. `session.changed`, `upload.activity`, `incoming.done` y `save.abort` son avisos cuya respuesta la web no espera.

#### Scenario: Error de la app
- **WHEN** la app responde `{ok: false, error: {code: 'cancelled'}}`
- **THEN** la petición falla con el código `cancelled`

### Requirement: Correlación y límites de las peticiones
La web SHALL correlacionar respuestas por `id`, MUST admitir como mucho 8 peticiones esperando respuesta y MUST hacer fallar una petición sin respuesta a los 30 s (120 s para `save.begin` e `incoming.read`), ignorando la respuesta tardía salvo un `handle` de `save.begin`, que MUST liberarse con `save.abort`.

#### Scenario: Respuestas desordenadas
- **WHEN** la web envía dos peticiones y la app responde primero a la segunda
- **THEN** cada promesa recibe su resultado

#### Scenario: Sin respuesta
- **WHEN** la app no responde a una petición
- **THEN** falla con `timeout` a los 30 s y una respuesta tardía se ignora

#### Scenario: Handle tardío
- **WHEN** `save.begin` caduca a los 120 s y después la app responde con un `handle`
- **THEN** la web envía `save.abort` con ese `handle`

### Requirement: Validación de lo recibido
La web MUST validar cada mensaje recibido con zod e ignorar los desconocidos, mal formados, de otra versión, de un `id` desconocido o de más de 1 000 000 de caracteres; un resultado con forma inválida MUST hacer fallar su petición. Nunca SHALL registrar nombres ni contenidos de archivos.

#### Scenario: Basura
- **WHEN** la app envía JSON inválido, `v: 2` o un evento desconocido
- **THEN** la web lo ignora y sus peticiones siguen esperando

### Requirement: Guardar por la app
Dentro de la app, «Descargar» SHALL descifrar en la web, verificar la cabecera y enviar el claro con `save.begin` (`mode: 'download'`) → `save.chunk` (512 KiB, en orden desde `seq` 0, cada uno confirmado antes del siguiente) → `save.end`, en lugar de la descarga del navegador. Un fallo a mitad MUST enviar `save.abort`; `cancelled` en `save.begin` MUST tratarse como descarga cancelada.

#### Scenario: Descarga por la app
- **WHEN** el usuario descarga un archivo de 1,3 MB dentro de la app
- **THEN** la app recibe `save.begin` con nombre, tipo, tamaño y `mode: 'download'`, trozos que juntos son el archivo original y `save.end`, y el navegador no descarga nada

### Requirement: Abrir con otra app y compartir
Dentro de la app el menú de un archivo SHALL ofrecer «Abrir con…» (`mode: 'open'`) y «Enviar a otra app…» (`mode: 'share'`) por el mismo camino de guardado. El claro MUST NOT llegar a la app sin descargar, abrir o compartir explícitamente.

#### Scenario: Compartir con otra app
- **WHEN** el usuario elige «Enviar a otra app…» en el menú de un archivo
- **THEN** `save.begin` lleva `mode: 'share'`

### Requirement: Destino de los archivos compartidos
Con el evento `incoming.files` (lote de 1 a 200 archivos con `token`, nombre, tipo y tamaño), la web SHALL mostrar «Subir a…» con el selector de carpetas (por defecto la carpeta actual, solo carpetas con permiso de escritura). Cancelar MUST enviar `incoming.done`; con más de 4 lotes sin atender, el siguiente MUST liberarse enseguida.

#### Scenario: Cancelar
- **WHEN** el usuario cierra «Subir a…»
- **THEN** no se sube nada y la app recibe `incoming.done` del lote

### Requirement: Subida de los archivos compartidos
Al confirmar el destino, cada archivo SHALL subirse por la cola normal (duplicados, cuota, cifrado, reanudación y errores como siempre) leyendo su contenido con `incoming.read` en piezas de 512 KiB al cifrar cada grupo, en serie y sin cargarlo entero en memoria. Más bytes de los pedidos MUST rechazarse y un archivo más corto que su tamaño MUST fallar como «el archivo cambió».

#### Scenario: Subir lo compartido
- **WHEN** la app comparte un texto y un binario de 1,3 MB y el usuario elige la carpeta «Viajes»
- **THEN** ambos se suben cifrados a «Viajes», el binario se lee en piezas de 512 KiB como mucho y se descarga idéntico

#### Scenario: Cuota
- **WHEN** lo compartido supera la cuota del usuario
- **THEN** la subida falla con el aviso de cuota de siempre

### Requirement: Fin de un lote compartido
La web MUST enviar `incoming.done {batch}` cuando todas las subidas del lote estén completadas o canceladas, y al cerrar sesión. Mientras alguna esté en error, el lote SHALL seguir abierto para poder reintentarla.

#### Scenario: Lote terminado
- **WHEN** las dos subidas de un lote compartido terminan
- **THEN** la app recibe `incoming.done` con ese lote

### Requirement: Estado de la sesión para la app
Dentro de la app la web SHALL enviar `session.changed` (`signed_in` con `username` y `serverName`, o `signed_out`) al abrirse, cerrarse o caducar la sesión, una vez por cambio, y MUST NOT incluir claves, tokens ni nombres de archivos.

#### Scenario: Inicio y cierre de sesión
- **WHEN** el usuario inicia sesión y luego la cierra dentro de la app
- **THEN** la app recibe `session.changed` `signed_in` con solo estado, usuario y servidor, y después `signed_out`

### Requirement: Selector de cuentas
Dentro de la app el menú de la cuenta SHALL mostrar «Cuentas», que envía `accounts.open`; en un navegador MUST NOT aparecer.

#### Scenario: Cuentas
- **WHEN** el usuario toca «Cuentas» en el menú de la cuenta dentro de la app
- **THEN** la app recibe `accounts.open`

### Requirement: Actividad de subidas
Dentro de la app la web SHALL enviar `upload.activity {active, done, total}` (archivos de la bandeja sin los cancelados) como mucho una vez por segundo, sin repetir un estado y entregando siempre el último.

#### Scenario: Notificación de subidas
- **WHEN** se suben dos archivos
- **THEN** la app recibe `upload.activity` activo y, al terminar, `{active: false, done: 2, total: 2}`

### Requirement: Enlaces externos
Dentro de la app un enlace https a otro origen SHALL abrirse con `external.open {url}` en vez de navegar el WebView; si la app lo rechaza o no responde, MUST abrirse con `window.open`. Los enlaces del mismo origen y los que no son https MUST seguir su camino normal.

#### Scenario: Código fuente
- **WHEN** el usuario toca el enlace al repositorio en «Acerca de»
- **THEN** la app recibe `external.open` con esa URL y el WebView sigue en el servidor

### Requirement: Botón de versión nueva
Cuando la app envía `update.available` con una `version` válida, la web SHALL mostrar en la cabecera un botón «Actualización disponible: vX.Y.Z» que envía `update.open`, y MUST mantenerlo hasta que la app envíe `version: null` o se instale la versión. La dirección de la página la pone siempre la app: la web MUST NOT enviarla. Fuera de la app el botón MUST NOT existir.

#### Scenario: Tocar el botón
- **WHEN** la app anuncia la versión 0.3.0 y el usuario toca el botón
- **THEN** la web envía `update.open` sin dirección, la app abre la página de la versión en el navegador y el botón sigue visible

#### Scenario: App anterior
- **WHEN** la app no envía `update.available`
- **THEN** la web no muestra el botón ni envía `update.open`

### Requirement: Inicio de sesión por la app
Si la app anuncia `native-login`, la página de inicio de sesión SHALL enviar `login.open` y ofrecer también el formulario web; MUST mostrarlo si la app rechaza la petición, no responde o envía `login.dismissed`. Sin `native-login` la página MUST comportarse como en un navegador.

#### Scenario: App con la función
- **WHEN** la web carga sin sesión en una app que anuncia `native-login`
- **THEN** envía `login.open` y muestra un aviso con «Usar el formulario web»

#### Scenario: App anterior
- **WHEN** la app no anuncia `native-login`
- **THEN** la web muestra su formulario y no envía `login.open`

### Requirement: Recepción única de claves
Tras `login.completed` el worker SHALL generar un par X25519 efímero, válido 60 segundos y para una sola apertura; el hilo principal MUST ver solo la clave pública y la caja sellada. El worker MUST comprobar nonce, clave pública, origen propio y usuario, y que la identidad cuadra con la MK recibida, antes de dejar la cuenta abierta. Ante cualquier fallo la web MUST cerrar la sesión en el servidor, borrar las claves y el registro del dispositivo, y enviar `login.finish` con `ok: false`.

#### Scenario: Entrega correcta
- **WHEN** la app responde a `login.claim` con la caja sellada de esta sesión
- **THEN** la web abre el explorador sin pedir la contraseña cuando la app acepta `login.finish` con `ok: true`

#### Scenario: Confirmación tardía
- **WHEN** la app ya había anulado la entrega y responde `no_handoff` a `login.finish`
- **THEN** la web cierra la sesión y borra las claves y el registro del dispositivo

#### Scenario: Caja de otro origen o repetida
- **WHEN** la caja se selló para otro origen, otro nonce u otro usuario, o se intenta abrir por segunda vez
- **THEN** el worker la rechaza y la web queda sin sesión, en el inicio de sesión

### Requirement: Alta y recuperación por la app
Si la app anuncia `native-account`, las páginas de invitación, configuración y recuperación SHALL enviar `account.open` con el modo y, si lo hay, el token del enlace, y ofrecer también su formulario; MUST mostrarlo si la app lo rechaza, no responde o envía `login.dismissed`, con el mismo enlace. La sesión MUST recibirse como en un inicio de sesión por la app.

#### Scenario: Vuelta al formulario
- **WHEN** la app envía `login.dismissed` en la página de invitación
- **THEN** la web muestra su formulario de alta y el enlace sigue sirviendo

#### Scenario: App sin la función
- **WHEN** la app no anuncia `native-account`
- **THEN** las páginas funcionan como en un navegador y no envían `account.open`

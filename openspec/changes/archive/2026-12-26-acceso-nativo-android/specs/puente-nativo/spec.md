## ADDED Requirements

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

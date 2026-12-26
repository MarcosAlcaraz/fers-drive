## ADDED Requirements

### Requirement: Inicio de sesión nativo
La app SHALL pedir usuario, contraseña y, si la cuenta lo tiene, el código TOTP en pantallas propias. MUST derivar la contraseña en el teléfono con el suelo y el techo de Argon2id y enviar solo `authKey`. MUST instalar la cookie en el perfil de la cuenta solo después de abrir la MK y comprobar la identidad. Un fallo en cualquier paso MUST dejar la cuenta sin sesión. Registro, configuración y recuperación SHALL abrirse en la web.

#### Scenario: Cuenta con TOTP
- **WHEN** el usuario escribe su contraseña y después un código válido
- **THEN** la web de la cuenta se abre con la sesión iniciada y la contraseña no llega ni al servidor ni a la web

#### Scenario: Parámetros rebajados
- **WHEN** el servidor responde con parámetros de Argon2id por debajo del suelo
- **THEN** la app no envía nada derivado de la contraseña y muestra un error

#### Scenario: Fallo tras autenticarse
- **WHEN** las claves públicas del servidor no cuadran con las privadas
- **THEN** la app cierra la sesión en el servidor y no instala ninguna cookie

### Requirement: Entrega única de claves a la web
La app SHALL entregar la MK a la web solo después de un inicio de sesión que el usuario acaba de completar en la app, sellada a la clave pública que envía la web. La entrega MUST estar ligada a la cuenta, el origen, el documento que pidió la pantalla, el usuario y un nonce, caducar a los 60 segundos y consumirse en el primer intento. MUST NOT existir otra forma de que la web obtenga claves de la app. Si la página cambia o la web no confirma, el intento MUST anularse.

#### Scenario: Petición sin inicio de sesión
- **WHEN** la web envía `login.claim` sin un inicio de sesión nativo recién completado
- **THEN** la app responde `no_handoff` y no entrega nada

#### Scenario: Segundo intento
- **WHEN** la web repite `login.claim` con el mismo nonce
- **THEN** la app responde `no_handoff`

#### Scenario: Intento anulado
- **WHEN** la web no confirma o el intento se cancela a mitad
- **THEN** la app cierra esa sesión en el servidor y borra su cookie, pero no la de una sesión posterior

#### Scenario: La página se recarga
- **WHEN** el documento cambia antes de recibir las claves
- **THEN** el vale se anula, la sesión se cierra y se vuelve a pedir el inicio de sesión

### Requirement: Claves guardadas con Android Keystore
Tras una entrega confirmada la app SHALL guardar las claves envueltas con una clave no exportable de Android Keystore propia de la cuenta y con el secreto de la sesión, ligadas a cuenta, origen y usuario. MUST borrarlas al cerrar o caducar la sesión y al quitar la cuenta. Si Keystore no funciona, el inicio de sesión MUST completarse sin guardarlas.

#### Scenario: Sesión revocada
- **WHEN** la sesión se revoca en el servidor
- **THEN** las claves guardadas no se pueden abrir sin iniciar sesión de nuevo

### Requirement: Recuadro de Turnstile
En servidores con Turnstile el inicio de sesión nativo SHALL mostrar la comprobación en un WebView aparte, con un perfil sin datos de ninguna cuenta y sin el puente. Ese WebView MUST NOT recibir la contraseña, claves ni cookies de la cuenta, y MUST cargar solo el documento del widget y Cloudflare. Sin perfiles de WebView la app MUST usar el formulario web.

#### Scenario: Servidor sin Turnstile
- **WHEN** el servidor no tiene Turnstile
- **THEN** no se crea ningún recuadro web

## MODIFIED Requirements

### Requirement: Cuentas aisladas sin secretos
La app MUST guardar por cuenta solo id, origen, nombre visible, último estado de sesión, fechas y sus claves envueltas; MUST NOT guardar contraseñas, claves sin envolver ni cookies fuera del perfil de WebView. Cada cuenta SHALL usar un perfil de WebView propio si el WebView admite perfiles: cookies, localStorage e IndexedDB de una cuenta MUST NOT ser visibles desde otra, también en el mismo servidor. Quitar una cuenta MUST pedir confirmación y borrar su perfil y sus claves.

#### Scenario: Dos cuentas en el mismo servidor
- **WHEN** el usuario inicia sesión como `ana` en una cuenta y como `luis` en otra del mismo servidor
- **THEN** cambiar entre ellas no cierra ninguna sesión y cada una ve solo sus archivos

#### Scenario: Quitar una cuenta
- **WHEN** el usuario confirma quitar una cuenta
- **THEN** su WebView se destruye, su perfil y sus claves se borran y la cuenta desaparece de la lista; los archivos siguen en el servidor

#### Scenario: WebView sin perfiles
- **WHEN** el WebView del sistema no admite perfiles
- **THEN** la app usa un perfil compartido, explica que las cuentas del mismo servidor requieren cerrar sesión para cambiar y propone actualizar Android System WebView

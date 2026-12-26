# cuentas Specification

## Purpose

Ciclo de vida de las cuentas con cifrado de extremo a extremo: alta del admin y registro por invitación con claves generadas en el navegador, login con TOTP, cambio de contraseña y recuperación con la clave de recuperación, sin que el servidor reciba nunca la contraseña ni la clave.

## Requirements

### Requirement: Claves de la cuenta generadas en el navegador
El navegador SHALL generar la MK, la clave de recuperación, los pares X25519/Ed25519 y la NK de la raíz en el worker de cripto, y el servidor MUST recibir únicamente `authKey`, `recAuth`, parámetros de KDF, sobres (`wrapped_mk_pw`, `wrapped_mk_rec`, `wrapped_sk_*`, `wrapped_key` y `enc_meta` de la raíz), las claves públicas y la firma `pk_sig`. El servidor MUST guardar `argon2id(authKey)` y `sha256(recAuth)` y nunca genera claves de usuario.

#### Scenario: Canarios en registro, login, cambio y recuperación
- **WHEN** un usuario se registra, inicia sesión, cambia la contraseña y recupera la cuenta con su clave
- **THEN** ni la contraseña ni la clave de recuperación (con o sin guiones, en minúsculas) aparecen en ninguna petición, en ninguna tabla de la base de datos ni en el log de la API

#### Scenario: Firma de identidad incoherente
- **WHEN** el registro envía una `pk_sig` que no corresponde a `pk_sign`, `pk_enc` y el userId
- **THEN** el servidor responde 400 y la cuenta no se crea

### Requirement: Registro por invitación
Un visitante con un enlace de invitación vigente SHALL poder crear una cuenta eligiendo usuario y contraseña (≥ 12 caracteres y zxcvbn ≥ 3) y aceptando el aviso de privacidad vigente. La web MUST mostrar la clave de recuperación una sola vez, ofrecer la descarga del kit de emergencia y exigir que se teclee un grupo al azar antes de enviar nada. El registro MUST ser atómico: usuario, raíz, consumo del enlace y sesión en una transacción.

#### Scenario: Cerrar la pestaña antes de confirmar
- **WHEN** el usuario cierra la pestaña tras ver la clave de recuperación sin confirmarla
- **THEN** no se ha enviado nada al servidor y la invitación sigue activa

#### Scenario: Invitación usada, caducada o revocada
- **WHEN** se intenta registrar con una invitación ya usada, con más de 7 días o revocada por el admin
- **THEN** el servidor responde `invalid_link` y no crea la cuenta

#### Scenario: Nombre ocupado
- **WHEN** el nombre de usuario ya existe
- **THEN** el servidor responde `username_taken` y la invitación no se consume

#### Scenario: Aviso cambiado durante el registro
- **WHEN** el admin publica una versión nueva del aviso mientras alguien se registra
- **THEN** el registro con la versión anterior falla con `conflict`

### Requirement: Alta del admin con TOTP obligatorio
La CLI SHALL crear el admin inicial en estado `pending_setup`, sin claves, e imprimir un enlace de configuración de un solo uso (7 días). El admin MUST completar el mismo flujo del registro y activar TOTP (QR generado localmente) antes de terminar; sin un código TOTP válido la configuración falla.

#### Scenario: Configuración sin TOTP
- **WHEN** el admin envía la configuración sin código TOTP o con uno incorrecto
- **THEN** el servidor responde `totp_required` o `invalid_totp` y la cuenta sigue `pending_setup`

#### Scenario: Segundo admin
- **WHEN** se ejecuta `create-admin` y ya existe un admin
- **THEN** la CLI termina con error sin crear nada

### Requirement: Login en dos pasos sin revelar cuentas
`POST /api/auth/prelogin` SHALL devolver el salt y los parámetros del usuario, o un salt determinista `HMAC(FD_SERVER_SECRET, usuario)` y los parámetros v1 si no existe o está pendiente. El login MUST verificar `authKey` con tiempo uniforme y responder igual a usuario inexistente y a contraseña incorrecta. Con TOTP activo, la sesión queda `pending_totp` hasta un código válido, y cada código MUST aceptarse una sola vez.

#### Scenario: Usuario inexistente
- **WHEN** se consulta el prelogin de un usuario que no existe
- **THEN** la respuesta tiene la misma forma que la de un usuario real y es idéntica en cada consulta

#### Scenario: Reutilizar un código TOTP
- **WHEN** se usa en un segundo login un código TOTP ya aceptado
- **THEN** el servidor responde `invalid_totp`

#### Scenario: Servidor que rebaja el KDF
- **WHEN** el prelogin devuelve parámetros por debajo de 64 MiB / t = 3
- **THEN** el navegador no calcula ni envía authKey

### Requirement: Cambio de contraseña
Un usuario con sesión `full` SHALL poder cambiar su contraseña enviando el authKey actual, el nuevo, los parámetros nuevos y la MK re-envuelta, en una operación atómica que MUST revocar sus demás sesiones y conservar la actual.

#### Scenario: Contraseña actual incorrecta
- **WHEN** el authKey actual no es válido
- **THEN** el servidor responde `invalid_credentials` y nada cambia

#### Scenario: Otras sesiones
- **WHEN** el usuario cambia la contraseña con otra sesión abierta en otro dispositivo
- **THEN** la otra sesión deja de ser válida, la actual sigue y solo la contraseña nueva permite entrar

### Requirement: Recuperación con la clave
La web SHALL normalizar y validar el checksum de la clave de recuperación antes de contactar con el servidor. `recover/start` MUST exigir `recAuth` correcto (y TOTP si está activo), responder igual a usuario inexistente y a clave incorrecta, y devolver `wrapped_mk_rec` con un token de 10 minutos. `recover/finish` MUST guardar contraseña nueva y clave de recuperación nueva, revocar todas las sesiones y abrir una nueva.

#### Scenario: Recuperación con TOTP
- **WHEN** un usuario con TOTP envía una clave correcta sin código
- **THEN** el servidor responde `totp_required` y con el código correcto continúa

#### Scenario: Clave anterior tras recuperar
- **WHEN** se intenta recuperar con la clave usada en una recuperación ya completada
- **THEN** el servidor responde `invalid_recovery`

#### Scenario: Token reutilizado
- **WHEN** se envía dos veces el mismo `recover/finish`
- **THEN** el segundo falla con `invalid_link`

### Requirement: TOTP opcional para usuarios
Un usuario SHALL poder activar TOTP con su contraseña y confirmando un primer código, y desactivarlo con su contraseña y un código. El admin MUST NOT poder desactivar su TOTP desde la web.

#### Scenario: Activar sin contraseña
- **WHEN** una sesión pide empezar a activar TOTP sin authKey o con uno incorrecto
- **THEN** el servidor responde 400 o `invalid_credentials` y no guarda ningún secreto

#### Scenario: Desactivar sin contraseña
- **WHEN** se pide desactivar TOTP con un authKey incorrecto
- **THEN** el servidor responde `invalid_credentials` y el TOTP sigue activo

#### Scenario: Admin
- **WHEN** el admin intenta desactivar su TOTP
- **THEN** el servidor responde 403

### Requirement: Confirmación tolerante del grupo de la clave de recuperación
Al confirmar la clave de recuperación, la web MUST normalizar el grupo tecleado igual que la clave al usarla (mayúsculas, sin espacios, guiones, guiones bajos ni puntos, y O→0, I/L→1) y MUST indicar en la etiqueta que el prefijo `FDRK` no cuenta como grupo.

#### Scenario: Letra O en lugar de cero
- **WHEN** el grupo pedido contiene un `0` y el usuario teclea una `o` (o `l`/`I` por `1`, con espacios o guiones)
- **THEN** la confirmación se acepta

#### Scenario: Grupo equivocado
- **WHEN** el usuario teclea otro grupo
- **THEN** la web muestra que no coincide y no continúa

#### Scenario: Numeración de grupos
- **WHEN** la web pide el grupo n.º 1
- **THEN** la etiqueta aclara que se cuenta sin el prefijo `FDRK`

## ADDED Requirements

### Requirement: Alta, configuración y recuperación nativas
La app SHALL ofrecer en pantallas propias el alta con invitación, la primera configuración y la recuperación, con los pasos y reglas de la web, incluido el TOTP obligatorio del admin. MUST NOT enviar la cuenta ni la contraseña nueva antes de que el usuario confirme su clave de recuperación. La contraseña y esa clave MUST NOT salir de la app salvo que el usuario copie o guarde la clave.

#### Scenario: Alta con invitación
- **WHEN** el usuario elige usuario y contraseña, acepta el aviso y confirma su clave
- **THEN** la cuenta se crea en una sola petición y la web se abre con la sesión iniciada

#### Scenario: Abandono antes de confirmar
- **WHEN** la página cambia o la app se cierra con la clave a la vista
- **THEN** no se ha creado nada y el enlace sigue sirviendo

#### Scenario: Recuperación
- **WHEN** el usuario recupera su cuenta y confirma la clave nueva
- **THEN** el servidor cierra las demás sesiones y solo valen la contraseña y la clave nuevas

### Requirement: Cuenta creada sin poder abrirse
Si el servidor aplicó el alta o la recuperación pero la entrega a la web falla, o si no se sabe si las aplicó y el enlace ya no vale, la app MUST cerrar la sesión de ese intento y SHALL llevar al inicio de sesión explicando qué hacer. Un reintento tras una respuesta perdida MUST usar las mismas claves que el usuario confirmó.

#### Scenario: Respuesta perdida
- **WHEN** el envío se aplicó sin que llegara la respuesta y el usuario reintenta
- **THEN** la app pide iniciar sesión en lugar de decir que el enlace no es válido

### Requirement: Clave de recuperación en pantalla
La app SHALL mostrar la clave de recuperación una sola vez y exigir que se teclee un grupo al azar. MUST NOT registrarla ni guardarla, tampoco en el estado de la actividad, y MUST impedir capturas mientras dure la pantalla. Al copiarla MUST marcarla como sensible. El kit de emergencia SHALL guardarse donde elija el usuario con el selector del sistema.

#### Scenario: Intento anulado con el selector abierto
- **WHEN** el intento se anula antes de elegir dónde guardar el kit
- **THEN** la app no escribe la clave y borra el documento vacío

### Requirement: Regla de contraseñas en la app
La app SHALL aplicar a una contraseña nueva la misma regla que la web, con el mismo medidor incluido en la APK y ejecutado en un proceso aislado sin red. Si el teléfono no puede ejecutarlo, la app MUST dejar el formulario web.

#### Scenario: WebView sin proceso aislado
- **WHEN** la web pide el alta en un teléfono que no admite el medidor
- **THEN** la app rechaza la petición y la web muestra su formulario

### Requirement: Enlace de alta en la app
«Añadir servidor» SHALL aceptar un enlace de invitación o de configuración y abrir su página al añadir la cuenta. El token MUST quedarse en memoria y usarse una sola vez.

#### Scenario: Enlace pegado
- **WHEN** el usuario pega un enlace de invitación y añade el servidor
- **THEN** la cuenta nueva se abre en el alta

## MODIFIED Requirements

### Requirement: Inicio de sesión nativo
La app SHALL pedir usuario, contraseña y, si la cuenta lo tiene, el código TOTP en pantallas propias. MUST derivar la contraseña en el teléfono con el suelo y el techo de Argon2id y enviar solo `authKey`. MUST instalar la cookie en el perfil de la cuenta solo después de abrir la MK y comprobar la identidad. Un fallo en cualquier paso MUST dejar la cuenta sin sesión.

#### Scenario: Cuenta con TOTP
- **WHEN** el usuario escribe su contraseña y después un código válido
- **THEN** la web de la cuenta se abre con la sesión iniciada y la contraseña no llega ni al servidor ni a la web

#### Scenario: Parámetros rebajados
- **WHEN** el servidor responde con parámetros de Argon2id por debajo del suelo
- **THEN** la app no envía nada derivado de la contraseña y muestra un error

#### Scenario: Fallo tras autenticarse
- **WHEN** las claves públicas del servidor no cuadran con las privadas
- **THEN** la app cierra la sesión en el servidor y no instala ninguna cookie

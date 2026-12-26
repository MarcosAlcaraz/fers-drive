# administracion-usuarios Specification

## Purpose

Administración de la instancia sin acceso al contenido: panel aislado, invitaciones de un solo uso, gestión y reinicio de cuentas, aviso de privacidad editable, auditoría sin datos sensibles y CLI de administración.

## Requirements

### Requirement: Panel de admin aislado
Todas las rutas `/api/admin/*` SHALL exigir una sesión `full` de un usuario con rol admin y TOTP activo; un usuario normal MUST recibir 403 y una petición sin sesión 401, sea cual sea la forma de la URL.

#### Scenario: Usuario normal
- **WHEN** un usuario normal pide la lista de usuarios, crea una invitación o reinicia una cuenta
- **THEN** recibe 403 y no se ejecuta nada

#### Scenario: Admin sin TOTP
- **WHEN** el admin ha perdido el TOTP (`reset-admin-totp`) e inicia sesión con su contraseña
- **THEN** el panel responde `totp_required` hasta que lo reactiva desde Ajustes

#### Scenario: Claves ajenas
- **WHEN** cualquier usuario pide `/api/me/keys`
- **THEN** recibe solo su propio material envuelto; no existe ninguna ruta que devuelva el de otro usuario

### Requirement: Invitaciones de un solo uso
El admin SHALL poder crear invitaciones de un solo uso que caducan a los 7 días, listarlas con su estado (activa, usada, revocada, caducada) y revocarlas. El enlace MUST mostrarse una sola vez (llevando el token en el fragmento de la URL) y el servidor MUST guardar solo su hash.

#### Scenario: Lista sin tokens
- **WHEN** el admin lista las invitaciones
- **THEN** ve estado y fechas pero ningún token ni enlace

### Requirement: Gestión de usuarios sin datos privados
El admin SHALL ver usuario, rol, estado, si tiene TOTP y fecha de alta de cada cuenta, y MUST NOT recibir hashes, claves ni material envuelto. Puede deshabilitar (cerrando sus sesiones) y habilitar usuarios y quitarles el TOTP; no puede aplicarse estas acciones a sí mismo.

#### Scenario: Campos de la lista
- **WHEN** el admin pide la lista de usuarios
- **THEN** cada entrada tiene exactamente `id`, `username`, `role`, `status`, `totpEnabled` y `createdAt`

### Requirement: Reinicio de cuenta con doble confirmación
El admin SHALL poder reiniciar la cuenta de otro usuario tecleando su nombre y reautenticándose con su contraseña y su TOTP. El reinicio MUST borrar en una transacción sus nodos y sesiones, revocar sus enlaces pendientes, anular claves, hashes y TOTP, dejar la cuenta `pending_setup` y devolver un enlace de configuración nuevo que se muestra una sola vez. El admin MUST NOT poder recuperar los datos del usuario.

#### Scenario: Nombre mal tecleado
- **WHEN** el nombre de confirmación no coincide
- **THEN** el servidor responde `confirmation_mismatch` y no borra nada

#### Scenario: Sin reautenticación
- **WHEN** la contraseña o el TOTP del admin no son válidos
- **THEN** el servidor responde `invalid_credentials` o `invalid_totp` y no borra nada

#### Scenario: Reinicio completado
- **WHEN** el reinicio se completa
- **THEN** las sesiones del usuario dejan de valer, su contraseña anterior no sirve, no le queda ningún nodo y con el enlace nuevo puede configurar la cuenta (TOTP opcional)

### Requirement: Aviso de privacidad editable
El aviso de privacidad y uso SHALL tener texto en español e inglés editable por el admin en `instance_settings`, con una versión que sube en cada cambio; el registro MUST guardar la versión aceptada y su fecha. Sin texto guardado se usa el aviso por defecto (cifrado que el admin no puede leer, clave de recuperación, servicio de pruebas sin garantías, uso aceptable).

#### Scenario: Edición
- **WHEN** el admin guarda un texto nuevo
- **THEN** `GET /api/notice` devuelve el texto nuevo con la versión incrementada

### Requirement: Auditoría sin datos sensibles
El servidor SHALL registrar en `audit_log` los eventos de seguridad (logins correctos y fallidos, TOTP fallido, cierres de sesión, cambios de contraseña, recuperaciones, registros, invitaciones, acciones del admin, CLI) con actor, usuario afectado y como mucho identificadores, y MUST NOT guardar contraseñas, claves, tokens, authKey, recAuth ni IP.

#### Scenario: Volcado de la auditoría
- **WHEN** se vuelca `audit_log` tras registros, logins y fallos
- **THEN** no contiene ningún authKey, token ni campo con contraseñas

### Requirement: CLI de administración
La CLI SHALL ofrecer `create-admin <usuario>` y `reset-admin-totp <usuario>` en desarrollo (`pnpm --filter @fers-drive/api cli …`) y en la imagen Docker (`node dist/cli.js …`), aplicando las migraciones antes, y MUST NOT generar ni mostrar claves de usuario.

#### Scenario: Enlace de configuración
- **WHEN** se ejecuta `create-admin admin` con `FD_PUBLIC_URL=https://drive.example.org`
- **THEN** imprime `https://drive.example.org/setup#<token>` y el usuario queda `pending_setup`

### Requirement: Índice de secciones del panel
El panel de administración SHALL mostrar un índice de sus secciones en el orden de la página (Estado y seguridad, Invitaciones, Usuarios, Uso y límites, Almacenamiento, Respaldos, Importar desde USB y Aviso de privacidad), hecho de enlaces `#slug` con nombre accesible y un icono por sección. Un admin sin TOTP MUST NOT ver el índice.

#### Scenario: Admin sin TOTP
- **WHEN** un admin sin TOTP abre `/admin`
- **THEN** ve solo el aviso de activar TOTP, sin índice

### Requirement: Navegación por el índice
Elegir una sección del índice SHALL desplazar hasta ella (sin animación si el usuario pide movimiento reducido), poner su slug en el hash y mover el foco a su título. Abrir `/admin#slug` SHALL llevar a esa sección cuando el contenido ya se pintó, aunque las secciones anteriores carguen después.

#### Scenario: Clic en una sección
- **WHEN** el admin pulsa «Respaldos» en el índice
- **THEN** la página se desplaza hasta «Respaldos», la URL pasa a `/admin#respaldos`, el foco queda en el título «Respaldos» y ese elemento del índice tiene `aria-current`

#### Scenario: Enlace profundo
- **WHEN** el admin abre `/admin#respaldos` y las secciones de arriba terminan de cargar después
- **THEN** la sección «Respaldos» queda a la vista y marcada como activa

### Requirement: Sección activa
La sección activa SHALL ser la última cuyo título ya entró en el tercio superior de la vista o, al llegar al final de la página, la última sección. El elemento activo MUST llevar `aria-current` y el estilo activo del menú lateral.

#### Scenario: Desplazamiento
- **WHEN** el admin se desplaza hasta que el título «Usuarios» entra en el tercio superior
- **THEN** «Usuarios» pasa a ser el elemento activo; al llegar al final de la página lo es «Aviso de privacidad»

### Requirement: Puntos de estado en el índice
«Estado y seguridad» SHALL mostrar un punto rojo con comprobaciones de error y ámbar con avisos; «Respaldos», rojo si el último respaldo falló y ámbar sin destino activo. Cada punto MUST tener texto para lectores de pantalla y MUST calcularse con los datos que el panel ya carga, sin peticiones adicionales.

#### Scenario: Avisos sin errores
- **WHEN** la comprobación de estado devuelve un aviso y ningún error, y no hay destino de respaldo activo
- **THEN** «Estado y seguridad» y «Respaldos» muestran un punto ámbar con su texto accesible, y el índice no hace ninguna petición

### Requirement: Índice en el teléfono
En pantallas estrechas el índice SHALL ser una fila de pestañas fija bajo la barra de la app, desplazable en horizontal, con la pestaña activa centrada, objetivos de 44 px y áreas seguras, sin desplazamiento horizontal de la página.

#### Scenario: Teléfono
- **WHEN** el admin usa el panel en un teléfono y se desplaza hasta una sección cuya pestaña estaba fuera de la fila
- **THEN** la pestaña activa se centra en la fila, cada pestaña mide al menos 44 px y la página no se desplaza en horizontal

# apertura-testers Specification

## Purpose

Preparación de la instancia para abrirla a testers invitados sin Cloudflare Access: Turnstile aislado en un origen dedicado, cabeceras de seguridad y CSRF en todas las respuestas y mutaciones, bloqueo progresivo por intentos fallidos con aviso al usuario y al admin, sesiones activas, modo «solo admin» para cerrar rápido, invitaciones con nota y cuota, primeros pasos, «Acerca de», comprobación del navegador, estado de la instancia, aviso por defecto con marcadores y registros sin datos sensibles.

## Requirements

### Requirement: Turnstile en un origen dedicado
Con `FD_TURNSTILE_ORIGIN`, la app SHALL servir el widget solo en ese origen (según `Host`): allí MUST existir solo `/turnstile.html|js|css` (lo demás, `404`), con `frame-ancestors` igual al origen de `FD_PUBLIC_URL`. El origen principal MUST dar `404` a `/turnstile.html` y limitar `frame-src` a ese origen. Sin la variable SHALL mantenerse el modo de compatibilidad.

#### Scenario: Solo el widget en el origen dedicado
- **WHEN** se pide `/`, `/api/health` o `/sw.js` con el `Host` del origen dedicado
- **THEN** responde `404`, y `/turnstile.html` responde `200` con `frame-ancestors` limitado al origen de la app

### Requirement: Mensajes del widget y configuración del origen
La página MUST aceptar el token solo de mensajes cuyo `source` sea la ventana del iframe y cuyo `origin` sea el del widget, y el documento del widget MUST enviarlo solo al origen de la app. La configuración MUST rechazar un `FD_TURNSTILE_ORIGIN` con ruta, igual al público, en http con URL pública https o sin claves de Turnstile.

#### Scenario: Origen mal configurado
- **WHEN** `FD_TURNSTILE_ORIGIN` es el mismo origen que `FD_PUBLIC_URL`
- **THEN** la API no arranca y explica el error

#### Scenario: Mensaje de otra ventana u origen
- **WHEN** llega un `postMessage` con forma de token desde otra ventana, o desde la ventana del iframe pero con el origen de la app
- **THEN** la página lo ignora y el botón sigue deshabilitado

#### Scenario: Aislamiento real
- **WHEN** el documento del widget intenta leer `parent.document`
- **THEN** el navegador lo impide, y el login con el token de prueba funciona

### Requirement: Cabeceras de seguridad en todas las respuestas
Toda respuesta (API, errores, `404`, estáticos, service worker y `pdfjs`) MUST llevar CSP, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, `Permissions-Policy` restrictiva y `X-Frame-Options: DENY` (salvo el documento del widget, que usa `frame-ancestors`), y MUST no llevar `X-Powered-By` ni `Server`. Con `FD_HSTS_MAX_AGE` SHALL enviarse HSTS. Los errores MUST no incluir detalles internos.

#### Scenario: Error sin detalles
- **WHEN** se envía JSON mal formado o se pide una ruta inexistente
- **THEN** la respuesta tiene las cabeceras anteriores y su cuerpo solo contiene el código de error

### Requirement: CSRF en toda mutación
Toda petición `POST`, `PUT`, `PATCH` o `DELETE` (pública, de usuario o de admin) MUST rechazarse con `403 csrf` si le falta `x-fd-csrf: 1`, si `Sec-Fetch-Site` no es `same-origin`/`none`, o si trae un `Origin` distinto del de `FD_PUBLIC_URL`.

#### Scenario: Todas las rutas
- **WHEN** la prueba envía a cada ruta de mutación del código una petición sin cabecera, otra `cross-site` y otra con `Origin` ajeno
- **THEN** todas reciben `403 csrf`

### Requirement: Bloqueo progresivo por intentos fallidos
Las contraseñas, códigos TOTP, claves de recuperación y contraseñas de enlace fallidos MUST contar por usuario tecleado (exista o no), usuario+IP, IP y enlace; al agotar el cupo la clave SHALL bloquearse con `429` y `Retry-After`, y cada bloqueo seguido MUST durar el doble hasta un máximo por regla. Un acierto o 24 h sin bloqueos MUST olvidar el historial.

#### Scenario: Segundo bloqueo más largo
- **WHEN** se agotan los intentos de usuario+IP, pasa el bloqueo y se vuelven a agotar
- **THEN** el primer `Retry-After` es 900 s y el segundo 1800 s

#### Scenario: Usuario inexistente
- **WHEN** se intenta entrar como un nombre que no existe
- **THEN** las respuestas y el bloqueo son idénticos a los de una cuenta real

### Requirement: Bloqueos visibles para el admin y el usuario
Cada bloqueo SHALL auditarse sin IP. El admin SHALL ver los bloqueos activos (IP enmascaradas) y quitarlos. El usuario SHALL ver al entrar cuántos intentos fallidos hubo en su cuenta y marcarlos como vistos.

#### Scenario: Desbloqueo desde el panel
- **WHEN** el admin quita un bloqueo de la lista
- **THEN** desaparece de la lista, se audita `lock_cleared` y la cuenta puede volver a intentarlo

#### Scenario: Aviso al usuario
- **WHEN** alguien falla la contraseña de tere y luego tere entra
- **THEN** ve «1 intento fallido» con la fecha y, tras «Entendido», el aviso no vuelve

### Requirement: Sesiones activas
El usuario SHALL ver en Ajustes sus sesiones activas (dispositivo aproximado, inicio, última actividad, recordada) y cerrar cualquiera salvo la actual, sin exponer tokens. Cerrar una sesión MUST invalidarla al momento y cortar sus transferencias.

#### Scenario: Desconectar otro dispositivo
- **WHEN** tere cierra la sesión de otro navegador desde Ajustes
- **THEN** ese navegador vuelve a la pantalla de entrada al recargar

### Requirement: Modo «solo admin»
El admin SHALL poder cerrar la instancia a todos menos a los admins, desde el panel o la CLI, con un mensaje es/en. Mientras esté cerrada, las sesiones que no son de admin, el login, el registro, la recuperación y los enlaces públicos MUST responder `503 maintenance` con el mensaje (después de validar la credencial, para no revelar roles), las transferencias en curso de los demás MUST cortarse, y la página de entrada SHALL mostrar el aviso. Reabrir MUST devolver el servicio sin perder sesiones.

#### Scenario: Cerrar y reabrir
- **WHEN** el admin cierra con un mensaje y tere tiene la sesión abierta
- **THEN** tere ve el mensaje en una pantalla de mantenimiento, una entrada nueva recibe `503`, el admin sigue operando y, al reabrir, tere vuelve a su unidad

#### Scenario: Solo el admin lo cambia
- **WHEN** una usuaria pide `PUT /api/admin/access-mode`
- **THEN** recibe `403`

### Requirement: Invitaciones con nota y cuota
El admin SHALL crear invitaciones con una nota privada y una cuota inicial opcional, copiar el enlace (una sola vez), ver su estado (activa, usada y por quién, revocada, caducada) y revocarlas. La cuenta creada MUST recibir esa cuota.

#### Scenario: Cuota de la invitación
- **WHEN** el admin invita con 5 GB y la nota «Para Tere» y tere se registra
- **THEN** la cuota de tere es 5 GB y el panel muestra la invitación como usada por tere

### Requirement: Primeros pasos y «Acerca de»
Tras registrarse por invitación, el tester SHALL llegar a una página de primeros pasos (es/en) que explica el cifrado de extremo a extremo, que el admin no puede recuperar archivos sin la clave de recuperación, su cuota y la verificación en dos pasos opcional. Una página «Acerca de» pública SHALL mostrar la versión, la licencia AGPLv3, el código fuente (o cómo pedirlo), el aviso vigente y la atribución «Fer's Drive, por Fernando Alcaraz» enlazada a github.com/MarcosAlcaraz.

#### Scenario: Registro de un tester
- **WHEN** tere completa el alta por invitación
- **THEN** ve los primeros pasos con su cuota y un enlace para activar TOTP, y desde allí entra a su unidad

### Requirement: Comprobación del navegador
La web SHALL comprobar al arrancar el contexto seguro, WebCrypto, Web Workers y WebAssembly (si falta alguno, MUST bloquear la app con una explicación, salvo «Acerca de») y avisar, sin bloquear, si faltan IndexedDB o service worker o si parece una ventana privada.

#### Scenario: Sin WebCrypto
- **WHEN** el navegador no tiene WebCrypto
- **THEN** se muestra la tarjeta de navegador no compatible y no se carga la app

### Requirement: Estado de la instancia
El panel SHALL mostrar versión, tiempo en marcha, espacio, último respaldo, cuentas, bloqueos y una lista de comprobaciones antes de abrir: Turnstile ausente o sin aislar, HSTS, cookie no segura, URL pública, proxy, marcadores sin completar en el aviso, respaldo, almacenamiento y modo «solo admin».

#### Scenario: Instancia sin Turnstile
- **WHEN** no hay claves de Turnstile
- **THEN** el estado muestra la comprobación `turnstile_off`

### Requirement: Aviso por defecto y registros
El aviso por defecto MUST describir el servicio sin inventar datos del responsable, con marcadores `[[…]]` que el admin completa; mientras queden, el estado SHALL mostrarlo como problema. Los registros MUST no incluir valores de consulta, cuerpos, cabeceras, tokens ni fragmentos.

#### Scenario: Aviso sin completar
- **WHEN** el aviso aún contiene `[[…]]`
- **THEN** el estado muestra la comprobación `notice_placeholders` como problema

#### Scenario: Registro de una petición
- **WHEN** llega una petición con valores en la consulta
- **THEN** el registro guarda el método, la ruta con los valores sustituidos por `…` y la IP

### Requirement: Decisiones de seguridad por la ruta encontrada
El modo «solo admin», la detección de rutas públicas, el `no-store` de la API y el documento del widget MUST decidirse con el patrón de la ruta encontrada, no con la URL cruda (que puede ir codificada).

#### Scenario: Ruta codificada
- **WHEN** una sesión que no es de admin pide `/%61pi/me` con el modo «solo admin» activo
- **THEN** recibe `503 maintenance`, igual que con `/api/me`

### Requirement: Intentos de credenciales en paralelo
Los contadores de credenciales MUST apartar el intento antes de la primera espera y contar solo los fallos, de modo que N intentos simultáneos no superen el límite.

#### Scenario: Ráfaga de contraseñas de enlace
- **WHEN** llegan a la vez 30 contraseñas erróneas de un enlace con límite 5 por IP
- **THEN** 5 reciben `401` y 25 reciben `429`

### Requirement: Desbloqueo sin panel
El bloqueo por nombre de usuario MUST no aplicarse a un navegador con la cookie firmada de dispositivo conocido de esa cuenta; compartir la IP de un login correcto MUST no bastar. La cookie MUST dejar de valer cuando el usuario cambia la contraseña, recupera la cuenta, cierra todas las sesiones o es deshabilitado. La CLI SHALL poder quitar bloqueos (todos o de una cuenta) y, con `--all`, todos los límites de ritmo, sin reiniciar la app.

#### Scenario: Admin bloqueado por un atacante
- **WHEN** un atacante agota el bloqueo por nombre del admin desde muchas IP
- **THEN** el admin entra desde su navegador habitual, y `locks clear --user <admin>` quita el bloqueo en ≤ 10 s

#### Scenario: Mismo NAT sin cookie
- **WHEN** el nombre está bloqueado y alguien entra desde la misma IP que un login correcto reciente, sin la cookie
- **THEN** recibe 429

#### Scenario: Cookie revocada
- **WHEN** el usuario cierra todas las sesiones y alguien presenta una cookie de dispositivo emitida antes
- **THEN** la cookie no salta el bloqueo por nombre

#### Scenario: Límites de ritmo
- **WHEN** el integrador ejecuta `locks clear --all`
- **THEN** en ≤ 10 s se borran todos los contadores, también los de ritmo por IP

### Requirement: Retención de los registros técnicos
Las filas de la auditoría de seguridad MUST purgarse en el mantenimiento periódico cuando superen `FD_AUDIT_RETENTION_DAYS` días (por defecto 90, nunca menos de 7), por lotes acotados y sin bloquear las escrituras nuevas. La purga MUST NOT alterar los bloqueos por intentos fallidos, el contador de intentos fallidos del usuario ni el reconocimiento de dispositivos.

#### Scenario: Filas antiguas
- **WHEN** el mantenimiento corre con filas de la auditoría más antiguas que el plazo y otras más recientes
- **THEN** se borran las antiguas y se conservan las recientes

#### Scenario: Muchas filas
- **WHEN** hay más filas antiguas de las que caben en una pasada
- **THEN** se borran las más antiguas por lotes y el resto en las pasadas siguientes

#### Scenario: Cuenta bloqueada
- **WHEN** se purga toda la auditoría mientras una cuenta está bloqueada por intentos fallidos
- **THEN** el bloqueo sigue vigente y el usuario sigue viendo sus intentos fallidos al entrar

### Requirement: Plazos de conservación junto al aviso
El panel de admin SHALL mostrar junto al editor del aviso de privacidad los días que se conservan los registros técnicos y los días de retención de los respaldos de la BD según la configuración de respaldos, indicando si hay un destino de respaldo habilitado.

#### Scenario: Editar el aviso
- **WHEN** el admin abre el editor del aviso con respaldos configurados
- **THEN** ve «registros técnicos: N días · respaldos de la BD: M días (configurado)» con los valores de la configuración

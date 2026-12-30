# solicitudes-archivos Specification

## Purpose

Solicitudes de archivos: personas sin cuenta suben a una carpeta del dueño archivos cifrados en su navegador para la clave de la solicitud, con límites contra el abuso, cuota del dueño sin exponer cifras y aceptación diferida en el navegador del dueño.

## Requirements

### Requirement: Solicitud creada en el navegador del dueño
Solo el propietario de una carpeta SHALL crear solicitudes sobre ella, con título, caducidad (como mucho 90 días), máximo de archivos y de bytes y la opción de pedir el nombre de quien envía. `sk_req` MUST ir cifrada con la MK del dueño; el título, cifrado con una clave derivada del fragmento. La URL `/r/<id>#<pk_req‖secreto>` MUST NOT enviar su fragmento al servidor.

#### Scenario: Crear una solicitud
- **WHEN** alicia crea «Facturas» en su carpeta
- **THEN** recibe una URL y el servidor guarda `pk_req`, la `sk_req` cifrada y el título cifrado

#### Scenario: Otro usuario
- **WHEN** beto intenta crear, cerrar o borrar una solicitud sobre una carpeta de alicia
- **THEN** recibe `404`

### Requirement: Subida anónima cifrada
Un remitente sin cuenta SHALL subir archivos cuyo contenido y nombre cifra su navegador, con la NK de cada archivo sellada hacia la `pk_req` del fragmento. El servidor MUST NOT poder leer nombres ni contenido. Solo la sesión que creó una subida MUST poder continuarla o cancelarla.

#### Scenario: Dos archivos
- **WHEN** alguien sin cuenta sube dos archivos a la solicitud
- **THEN** aparecen en la carpeta de alicia como pendientes, y alicia los abre con `sk_req`

#### Scenario: Otra sesión
- **WHEN** otra sesión de remitente intenta cancelar una subida ajena
- **THEN** recibe `404`

### Requirement: Prueba del fragmento para el remitente
La sesión del remitente SHALL exigir `reqAuth = HKDF(reqSecret, "fd/v1/req/auth")`. El servidor MUST guardar solo su SHA-256, compararlo en tiempo constante y limitar los fallos por IP.

#### Scenario: Sin el fragmento
- **WHEN** alguien conoce el id de la solicitud pero no el fragmento y pide una sesión
- **THEN** recibe `401 invalid_credentials` y no puede subir nada

### Requirement: Límites contra el abuso
El servidor SHALL exigir Turnstile (si está configurado) para la sesión del remitente y limitar por IP sesiones, archivos, trozos y cancelaciones. MUST rechazar con `409 request_full` lo que supere el máximo de archivos o bytes y con `410 request_closed` una solicitud cerrada o caducada. Cancelar una subida MUST devolver su cupo.

#### Scenario: Solicitud llena
- **WHEN** se intenta subir un archivo más allá del máximo
- **THEN** la respuesta es `409 request_full`

#### Scenario: Cierre manual
- **WHEN** alicia cierra la solicitud con una subida a medias
- **THEN** la subida se cancela, su reserva se libera y nadie puede subir más

### Requirement: Topes de subidas anónimas
Los bytes anónimos en subida SHALL limitarse por solicitud, por dueño y en total (`FD_ANON_MAX_PENDING_BYTES`) con `409 upload_limit`, y cada archivo anónimo por su tope con `413 too_large`. Una subida anónima sin progreso MUST caducar en 1 h (cada trozo la renueva) y, en todo caso, a las 24 h.

#### Scenario: Una solicitud no agota a las demás
- **WHEN** las subidas a medias de una solicitud alcanzan su tope
- **THEN** otra reserva en esa solicitud da `409 upload_limit`, pero otra solicitud del mismo dueño aún recibe hasta el tope del dueño

### Requirement: Cuota del dueño sin cifras
Lo recibido SHALL contar en la cuota del propietario. Si no cabe, el remitente MUST recibir `409 quota_exceeded` sin `quotaBytes`, `usedBytes` ni `availableBytes`. Los `quota_exceeded` MUST contarse por IP, por solicitud y por dueño: al superar el límite, no se reserva nada más un rato (sin oráculo de la cuota aunque se cambie de IP). La información pública de la solicitud MUST NOT incluir el uso ni la cuota.

#### Scenario: Cuota agotada
- **WHEN** la cuota de alicia está llena y alguien sube a su solicitud
- **THEN** recibe `quota_exceeded` solo con el código, y la web dice que el destinatario no tiene espacio

### Requirement: Aceptación con NK nueva
El navegador del dueño SHALL aceptar cada archivo recibido como una rotación del archivo: NK nueva envuelta por su carpeta a epoch + 1, `enc_meta` re-cifrado y la CVK de todas sus versiones re-envuelta. `POST /api/nodes/:id/adopt` MUST aplicarlo en una transacción, con comprobación exacta de epochs y versiones, todas completas.

#### Scenario: Abrir la carpeta
- **WHEN** alicia abre la carpeta con archivos recibidos
- **THEN** su navegador los acepta con una NK nueva, y la NK que eligió el remitente ya no abre ni el nombre ni las versiones

### Requirement: Cuarentena de lo que una solicitud no crea
El navegador MUST NOT aceptar ni abrir como recibido algo que no sea un archivo, tenga hijos o más de una versión, ni lo de una solicitud borrada aquí o con `sk_req` de otra epoch que su carpeta. La rotación MUST tratarlo como ilegible.

#### Scenario: Archivo inventado
- **WHEN** el servidor sirve como recibido algo con hijos o con dos versiones
- **THEN** el navegador no lo acepta

### Requirement: Nada se escribe sin aceptar
Hasta aceptarlo, la web MUST NOT cifrar nada con la NK de un archivo recibido (renombrar, mover, restaurar en otro sitio, versión nueva, compartir, enlazar), aunque el servidor haga fallar la aceptación. El servidor MUST rechazar lo mismo y MUST NOT servir el archivo, ni su `wrap_ref`, a quien no sea el dueño.

#### Scenario: Escribir sin aceptar
- **WHEN** alicia intenta renombrar, mover o subir una versión nueva de un archivo aún sellado
- **THEN** la respuesta es `409 request_pending`

#### Scenario: Aceptación saboteada
- **WHEN** el servidor hace fallar siempre la aceptación y alicia intenta renombrar o reemplazar el archivo
- **THEN** su navegador no envía nada cifrado con la NK sellada; el archivo se ve como «recibido, sin aceptar» con la opción «Aceptar primero», y el diálogo de duplicados solo ofrece «conservar ambos»

### Requirement: Remitente declarado y solicitudes borradas
El nombre del remitente SHALL mostrarse como «declarado por el remitente». Borrar una solicitud con archivos pendientes MUST dar `409 request_pending`. La borrada MUST quedar anotada en el llavero para no usarla aunque el servidor la devuelva, en la misma lista y con el mismo límite que los enlaces revocados; MUST anotarse antes de cerrarla y, si no cabe, rechazarse sin cambiar nada. MUST quitarse de la lista solo si consta que no se borró.

#### Scenario: Llega un archivo al borrar
- **WHEN** el servidor responde `request_pending` al borrado
- **THEN** la solicitud deja de constar como borrada y sus archivos se pueden aceptar

#### Scenario: Resultado incierto
- **WHEN** la red se corta al pedir el borrado
- **THEN** la solicitud sigue constando como borrada

#### Scenario: Solicitud resucitada
- **WHEN** el servidor vuelve a servir una solicitud que alicia borró
- **THEN** su navegador no abre su `sk_req` ni acepta nada con ella

### Requirement: Página pública de la solicitud
La web SHALL ofrecer `/r/:id` sin cuenta, con la marca, los créditos AGPL, el título descifrado y los límites, en español e inglés. Una URL dañada o un título que no abre con el fragmento MUST mostrarse como enlace no válido.

#### Scenario: URL manipulada
- **WHEN** el fragmento no corresponde a la solicitud
- **THEN** la página dice que el enlace está incompleto o dañado y no sube nada

### Requirement: Respuesta de adopt exacta
La web MUST aceptar la respuesta de `POST /api/nodes/:id/adopt` solo si trae el sobre enviado, la epoch + 1, la misma carpeta y `wrap_kind = parent`; si no, MUST volver a sincronizar, dejar el archivo pendiente y fallar con `adopt_unverified`.

#### Scenario: Servidor que dice «aceptado» sin aplicarlo
- **WHEN** `adopt` responde `200` con el sobre sellado original y `wrap_kind = parent`
- **THEN** el archivo sigue «recibido, sin aceptar» y nada se escribe con su NK

# endurecimiento-red Specification

## Purpose

Endurecimiento de red frente a testers que atacan el servicio (D-033): autenticación antes de leer cuerpos grandes, solo binario en rutas de trozos, cuerpos sin sesión pequeños y presupuesto de memoria, tiempos de cuerpo, limitador sin bloqueo global, turno de Argon2, árbol de enlaces acotado, avisos de proxy y cuotas, y contenedor restringido.

## Requirements

### Requirement: Autenticación antes de leer el cuerpo
Toda ruta cuyo límite de cuerpo supere el global (1 MiB) MUST declarar quién puede mandarlo (sesión completa, admin o un token propio), y la app MUST negarse a arrancar si falta. La comprobación SHALL hacerse antes de leer ningún byte del cuerpo y, si falla, responder `401` cerrando la conexión. El mecanismo SHALL aplicarse a todas las rutas, incluidas las que registren changes posteriores.

#### Scenario: Rotación anónima con un cuerpo enorme
- **WHEN** alguien sin sesión manda a `POST /api/nodes/:id/rotation` un JSON de 30 MB declarado en `Content-Length`
- **THEN** recibe `401` sin que el servidor espere ni analice el cuerpo

#### Scenario: Ruta nueva sin declaración
- **WHEN** se registra una ruta con un límite de cuerpo de 8 MiB sin `bodyAuth`
- **THEN** el registro falla y la app no arranca

### Requirement: Solo binario en rutas de trozos y miniaturas
Las rutas de trozos de subida (de usuario y anónimas) y de miniaturas MUST rechazar con `415` cualquier tipo de contenido distinto de `application/octet-stream` antes de leer el cuerpo.

#### Scenario: JSON en una ruta de trozos
- **WHEN** un usuario con sesión manda JSON a `PUT /api/uploads/:id/chunks`
- **THEN** recibe `415 unsupported_media_type` y el analizador JSON no se ejecuta

### Requirement: Cuerpos sin sesión y presupuesto de memoria
Sin sesión completa, un cuerpo MUST declarar su longitud (`411`), no superar 64 KiB (`413`) y llegar en 10 s, con como mucho 4 en vuelo por IP desde su primer byte. El presupuesto SHALL apartarse según llegan los bytes, ponderado, en bolsas separadas (con sesión con tope por usuario, sin sesión, reserva de login, análisis con turno); por encima, MUST responderse `503 server_busy` con `retryAfter`.

#### Scenario: Login con un cuerpo grande
- **WHEN** alguien sin sesión manda 70 KB a `POST /api/auth/login`
- **THEN** recibe `413`

#### Scenario: Presupuesto agotado
- **WHEN** el presupuesto de un usuario es menor que el cuerpo que manda
- **THEN** recibe `503 server_busy` con `retryAfter`, y los cuerpos pequeños siguientes pasan

#### Scenario: Sockets parados
- **WHEN** 150 sockets sin sesión declaran 64 KiB y no mandan nada
- **THEN** el prelogin de otra IP pasa y los sockets se cierran al vencer el plazo

#### Scenario: Cuentas con cuerpos parados
- **WHEN** 3 cuentas paran varios cuerpos grandes cada una
- **THEN** el login sin sesión y una cuarta cuenta siguen pasando

#### Scenario: Sockets solo con cabeceras
- **WHEN** 4 sockets de una IP mandan cabeceras sin cuerpo
- **THEN** otra petición de esa IP pasa

### Requirement: Tiempos del cuerpo
Un cuerpo normal MUST llegar entero en `FD_BODY_TIMEOUT_SEC` (30 s) y cortarse tras 5 s sin bytes nuevos (sin sesión, 10 s y 3 s); una rotación MUST llegar en 120 s; uno en streaming MUST llegar a `FD_UPLOAD_MIN_KBPS` por ventana. Solo cuenta mientras el servidor espera. Si no, SHALL cerrarse la conexión. La inactividad máxima de un socket SHALL ser 90 s.

#### Scenario: Cuerpo lento
- **WHEN** un cliente declara 100 bytes y manda 6 sin completar el cuerpo
- **THEN** la conexión se cierra al vencer el plazo, sin respuesta

#### Scenario: Servidor esperando turno
- **WHEN** una subida espera turno de transferencia con datos ya recibidos sin consumir
- **THEN** no se corta por ritmo

#### Scenario: Rotación que gotea
- **WHEN** una rotación llega a poco más del ritmo mínimo
- **THEN** se corta al vencer su plazo total

### Requirement: Limitador sin bloqueo global
Una regla por IP con su tabla llena SHALL expulsar la clave usada hace más tiempo. Una regla por víctima llena SHALL expulsar primero las caducadas y después las de menos intentos no bloqueadas. En IPv6, cada /48 SHALL tener además un cupo de 16 veces el de la regla, que solo cuenta las peticiones que su /64 dejó pasar.

#### Scenario: Nivel /48
- **WHEN** una regla admite 2 intentos y 32 /64 de un mismo /48 ya la usaron
- **THEN** un /64 nuevo de ese /48 recibe 429 y uno de otro /48 pasa

#### Scenario: Un /64 frenado
- **WHEN** un /64 manda 200 intentos a una regla de 2
- **THEN** otro /64 del mismo /48 sigue pasando

### Requirement: Turno de Argon2
Los hashes y verificaciones Argon2 del servidor MUST estar limitados a `FD_ARGON2_CONCURRENCY` (2) a la vez, con una cola corta; si la cola está llena o la espera supera unos segundos, SHALL responderse `503 server_busy` con `retryAfter` sin contar el intento como fallido. La imagen SHALL usar `UV_THREADPOOL_SIZE=8`.

#### Scenario: Ráfaga de logins
- **WHEN** llegan más logins simultáneos que turnos y huecos de cola
- **THEN** como mucho 2 verificaciones corren a la vez y el resto espera o recibe `503 server_busy`

### Requirement: Árbol de enlaces acotado
Cada página del árbol de un enlace público MUST recorrer como mucho `FD_LINK_MAX_NODES` (20 000) nodos; un subárbol mayor SHALL responder `409 link_too_large`, también al crear el enlace. Las páginas del árbol SHALL tener su propio límite por IP y por enlace.

#### Scenario: Paginación
- **WHEN** un visitante pide el árbol de un enlace de 3 nodos de uno en uno
- **THEN** recibe los 3 en orden de id, con `hasMore` hasta el último

#### Scenario: Subárbol demasiado grande
- **WHEN** el subárbol de un enlace supera el tope
- **THEN** el árbol responde `409 link_too_large` y crear otro enlace sobre esa carpeta también

### Requirement: Avisos de proxy y cuotas
El estado de la instancia MUST avisar (`trust_proxy_hops`) si, con una URL pública https, `FD_TRUST_PROXY` es `true` o un número de saltos, y (`quota_overcommit`) si la suma de las cuotas de los usuarios (sin el admin sin cuota) y de las invitaciones pendientes supera el tope global de almacenamiento.

#### Scenario: Cuotas por encima del tope
- **WHEN** el tope global es 1 GB y hay un usuario con la cuota por defecto de 20 GB
- **THEN** el estado incluye `quota_overcommit`

### Requirement: Contenedor restringido
El compose de ejemplo SHALL ejecutar la app sin capacidades (`cap_drop: ALL`), con `pids_limit`, sistema de archivos de solo lectura, sin nuevos privilegios y con registros rotados, y la CI MUST comprobar que la imagen arranca sana con esas restricciones.

#### Scenario: Arranque restringido
- **WHEN** la CI arranca la imagen con `--cap-drop ALL --read-only --pids-limit 512` contra un PostgreSQL
- **THEN** el healthcheck queda en `healthy`

### Requirement: Cuerpos sin ruta
Una petición con cuerpo a una ruta inexistente o sin guarda (incluidas la web y los estáticos) MUST rechazarse con `404`, y una con GET, HEAD u OPTIONS con `400`, en ambos casos antes de leer el cuerpo y cerrando la conexión.

#### Scenario: Flood al 404
- **WHEN** alguien manda 1 MiB de JSON, declarado o en chunked, a `/api/x`
- **THEN** recibe `404` con `Connection: close` sin que el servidor lea el cuerpo

### Requirement: JSON acotado y rotaciones en serie
Antes de analizar un JSON, el servidor MUST contar sus elementos y su profundidad sin reservar memoria y responder `413` si pasan del tope de la ruta. Las rotaciones SHALL analizarse de una en una en la instancia y una por usuario, y cada intento SHALL contar en el límite de compartir antes de leer el cuerpo. El cliente SHALL reintentar solo los `503` de la guarda.

#### Scenario: Rotación de objetos vacíos
- **WHEN** un usuario manda a la rotación un JSON de un millón de `{}`
- **THEN** recibe `413` sin que se ejecute `JSON.parse`

#### Scenario: Dos rotaciones del mismo usuario
- **WHEN** un usuario manda una rotación mientras otra suya sigue llegando
- **THEN** la segunda recibe `503 server_busy`, y la de otro usuario se atiende

# limites-uso Specification

## Purpose

Límites de uso por usuario y del tráfico anónimo configurables en caliente desde el panel (subidas simultáneas, ancho de banda en streaming, peticiones, altas, enlaces y solicitudes), protección del servidor (topes globales con reparto justo, transferencias simultáneas con cola y tiempos del servidor HTTP) y métricas de uso por usuario que solo contienen contadores, con su panel, su auditoría y los eventos de abuso.

## Requirements

### Requirement: Política de límites editable en caliente
El admin SHALL fijar desde el panel los límites por defecto de los usuarios, un override por usuario, los topes globales y los anónimos. La política MUST guardarse en `instance_settings` y aplicarse desde la siguiente petición, sin reiniciar y también a las transferencias en curso. El admin MUST no tener límites salvo override. Solo un admin con TOTP puede leerla o cambiarla.

#### Scenario: Override en caliente
- **WHEN** el admin fija 30 peticiones por minuto a ana
- **THEN** la petición 31 de ana en ese minuto recibe `429 rate_limited` con `Retry-After`, beto no se ve afectado y, al quitar el override, ana vuelve a los valores por defecto

#### Scenario: Admin sin límites por defecto
- **WHEN** los valores por defecto limitan las altas a 1 por minuto
- **THEN** una usuaria recibe `429` en la segunda alta y el admin no

#### Scenario: Valor absurdo
- **WHEN** el admin intenta fijar 0 subidas simultáneas o un campo desconocido
- **THEN** la API responde `400` y la política no cambia

#### Scenario: Usuario normal
- **WHEN** una usuaria sin rol admin pide `GET /api/admin/limits` o cambia sus límites
- **THEN** recibe `403`

### Requirement: Subidas simultáneas y ancho de banda por usuario
Las peticiones de trozos en vuelo de un usuario MUST no pasar de su límite de subidas simultáneas: la siguiente recibe `429 upload_concurrency` con `Retry-After`. El ancho de banda de subida y de bajada MUST aplicarse en streaming (trozo a trozo, sin acumular el cuerpo en memoria) en los trozos, los blobs y las miniaturas.

#### Scenario: Segunda subida a la vez
- **WHEN** ana tiene una subida simultánea permitida y una petición de trozos en curso, y envía otra
- **THEN** la segunda recibe `429 upload_concurrency` con `Retry-After: 2`, y al terminar la primera la segunda pasa

#### Scenario: Ancho de banda limitado
- **WHEN** ana tiene 1 MB/s de subida y de bajada y sube y descarga 2 MiB
- **THEN** cada operación tarda más de 1,2 s y el contenido llega íntegro

#### Scenario: Web respeta el 429
- **WHEN** la web de una tester recibe `429` con `Retry-After` al subir
- **THEN** espera lo indicado sin dar la subida por fallida, la bandeja muestra «Esperando turno» y la subida termina

### Requirement: Protección del servidor
La app SHALL tener topes globales de ancho de banda de subida y de bajada, repartidos por turnos entre sujetos, y de transferencias simultáneas: una transferencia de más MUST esperar turno (con turnos alternos entre usuarios) como mucho `queueTimeoutSec` y después recibir `429 server_busy` con `Retry-After`. El servidor HTTP MUST limitar el tiempo para recibir cabeceras y la petición completa, la inactividad de los sockets y el número de conexiones.

#### Scenario: Servidor ocupado
- **WHEN** el tope global es de 1 transferencia, una está en curso y llega otra con 1 s de espera máxima
- **THEN** la segunda recibe `429 server_busy` con `Retry-After: 5` tras ~1 s, y otra que espere a que se libere el hueco lo recibe

#### Scenario: Reparto justo
- **WHEN** ana tiene cuatro transferencias y beto una compitiendo por el ancho de banda global
- **THEN** ana y beto reciben aproximadamente la misma parte

#### Scenario: Reserva para los demás
- **WHEN** el tope global es de 3 transferencias y ana tiene 2 en curso y pide una tercera, y después llega beto
- **THEN** la tercera de ana espera turno y beto entra al momento

#### Scenario: Cliente cortado antes de admitir
- **WHEN** un cliente corta la conexión mientras la ruta consulta la BD, antes de admitir la transferencia, en blobs, miniaturas, trozos, enlaces o solicitudes
- **THEN** no queda ningún hueco ocupado y una petición legítima posterior pasa con todos los topes a 1

#### Scenario: Topes del servidor HTTP
- **WHEN** arranca la API con los valores por defecto
- **THEN** el servidor HTTP tiene 30 s para recibir cabeceras, 300 s para la petición completa y 512 conexiones como máximo

### Requirement: Transferencias simultáneas por sujeto
Cada usuario SHALL tener un tope de transferencias en curso o esperando turno (`maxConcurrentTransfers`) y cada enlace o solicitud otro (`perLinkConcurrentTransfers`). La siguiente MUST recibir al momento `429 transfer_concurrency` con `Retry-After`. Un sujeto sin tope propio MUST tener su cola acotada a 2× su parte del global.

#### Scenario: Demasiadas a la vez
- **WHEN** ana tiene 2 transferencias permitidas y 2 en curso, y pide una tercera
- **THEN** recibe al momento `429 transfer_concurrency` con `limit: user` y `Retry-After: 2`, y beto no se ve afectado

#### Scenario: Por enlace
- **WHEN** un enlace admite 1 transferencia a la vez y ya tiene una
- **THEN** la siguiente por ese enlace recibe `429 transfer_concurrency` con `limit: link`

#### Scenario: Copia en el servidor
- **WHEN** ana tiene 100 KB/s de subida, copia un archivo de 1 MB y enseguida otro
- **THEN** la segunda copia recibe `429 rate_limited` con `limit: copy` y `Retry-After`

### Requirement: Tráfico anónimo limitado
Las descargas de enlaces públicos y las subidas de solicitudes SHALL limitarse en ancho de banda por enlace o solicitud, por dueño y en total, y en transferencias anónimas simultáneas, dentro de los topes globales. Los enlaces vigentes y las solicitudes abiertas de cada usuario MUST no pasar de su límite (`409 link_limit`).

#### Scenario: Descarga por enlace limitada
- **WHEN** el tope por enlace es de 0,5 MB/s y un visitante descarga 1,1 MB
- **THEN** la descarga tarda más de 1,2 s y cuenta en las métricas anónimas

#### Scenario: Demasiados enlaces
- **WHEN** ana tiene 1 enlace vigente permitido y crea un segundo
- **THEN** recibe `409 link_limit`

### Requirement: Deshabilitar en caliente
Deshabilitar o reiniciar una cuenta MUST invalidar sus sesiones para la siguiente petición y cortar sus transferencias en curso, también las anónimas de sus enlaces y solicitudes. Cerrar todas las sesiones, cambiar la contraseña o recuperar la cuenta MUST cortar las de las sesiones revocadas.

#### Scenario: Subida cortada
- **WHEN** el admin deshabilita a ana mientras sube un trozo
- **THEN** esa petición termina con `401` sin esperar al resto del cuerpo y la siguiente petición de ana no tiene sesión

### Requirement: Métricas por usuario sin contenido
El servidor SHALL registrar por usuario (y para el tráfico anónimo en conjunto) bytes cifrados subidos y bajados, peticiones y respuestas `429`, y mostrar además subidas activas, uso de cuota y último acceso, en ventanas de 1 hora, 24 horas y 30 días con una serie por hora de las últimas 24 h. Los agregados por hora MUST persistirse periódicamente con retención limitada. Las métricas MUST no contener nombres, ids de nodos o versiones, rutas ni IP.

#### Scenario: Panel de métricas
- **WHEN** el admin abre el panel tras la actividad de una tester
- **THEN** ve su fila con bytes, peticiones y 429, la gráfica de 24 h y ningún nombre de archivo

#### Scenario: Sin datos sensibles
- **WHEN** se piden `GET /api/admin/metrics` y las filas de `usage_metrics`
- **THEN** no aparecen ids de nodos, versiones o subidas, ni la IP, ni rutas; la tabla solo tiene sujeto, hora y contadores

#### Scenario: Prometheus con token
- **WHEN** se pide `GET /metrics` sin `FD_METRICS_TOKEN` configurado o con un token distinto
- **THEN** la respuesta es `404`; con el token correcto, solo totales del servidor

### Requirement: Auditoría de límites y abuso
Los cambios de la política y de los overrides MUST auditarse con los campos cambiados. Cuando un sujeto supere el umbral de respuestas `429` por hora, MUST registrarse un evento `abuse_rate_limited` (como mucho uno por sujeto y hora). El panel SHALL listar estos eventos y los fallos de inicio de sesión, TOTP y recuperación.

#### Scenario: Umbral de 429
- **WHEN** el umbral es 3 y ana recibe diez 429 en una hora
- **THEN** hay un único evento `abuse_rate_limited` de ana con el recuento, visible en el panel

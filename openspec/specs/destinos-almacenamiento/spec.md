# destinos-almacenamiento Specification

## Purpose

Destinos de almacenamiento configurables por el admin donde se guardan los blobs cifrados: rutas confinadas a la raíz, escritura atómica con verificación de integridad, tope global y espacio libre mínimo, contabilidad de uso por usuario y administración de destinos.

## Requirements

### Requirement: Destinos configurables con destino inicial
El servidor SHALL guardar los blobs cifrados en destinos (`storage_targets`): directorios de discos ya montados con estado `active`, `read_only` o `retired`, prioridad, espacio libre mínimo y capacidad opcionales. Al arrancar sin ningún destino MUST crear uno en `FD_STORAGE_ROOT` y escribir en él el marcador `.fers-drive-target` con su id. Un destino sin marcador o con el de otro destino MUST quedar no disponible para lecturas y escrituras.

#### Scenario: Primer arranque
- **WHEN** la API arranca con la base de datos sin destinos
- **THEN** crea el destino `principal` en `FD_STORAGE_ROOT` con su marcador, y un segundo arranque no crea otro

#### Scenario: Disco sin montar
- **WHEN** falta el marcador de un destino (p. ej. el punto de montaje está vacío)
- **THEN** las descargas de sus blobs responden `503 storage_unavailable` y no se reserva espacio en él

### Requirement: Rutas confinadas a la raíz
La ruta de cada objeto SHALL depender solo de un UUID validado (`objects/ab/cd/<uuid>`) y la de cada temporal de un id aleatorio del servidor. El backend MUST NOT seguir enlaces simbólicos (ni en directorios intermedios ni en el archivo final), MUST comprobar con `realpath` que el directorio queda dentro de la raíz y MUST crear directorios con permisos 0700 y archivos con 0600.

#### Scenario: Enlace simbólico en lugar de un objeto
- **WHEN** en el lugar de un objeto hay un enlace a un archivo fuera de la raíz
- **THEN** leerlo, consultarlo o borrarlo falla con `confinement` y el archivo externo no cambia

#### Scenario: Directorio intermedio enlazado fuera de la raíz
- **WHEN** un directorio de reparto es un enlace a otro lugar del disco
- **THEN** publicar o leer un objeto a través de él falla y no se escribe nada fuera de la raíz

#### Scenario: Id manipulado
- **WHEN** se pide un objeto con un id como `../../etc/passwd` o en mayúsculas
- **THEN** la operación falla con `invalid_id` sin tocar el disco

### Requirement: Escritura atómica e integridad
Las escrituras SHALL hacerse en un temporal, verificar el SHA-256 de cada escritura cuando el cliente lo aporta, hacer `fsync` y publicar el objeto de forma atómica sin sobrescribir uno existente. Los temporales huérfanos de más de 24 horas MUST borrarse en un trabajo periódico, salvo los de subidas activas.

#### Scenario: Resumen que no coincide
- **WHEN** el SHA-256 aportado no coincide con lo escrito
- **THEN** la escritura falla con `integrity` y el rango no se da por recibido

#### Scenario: Objeto ya existente
- **WHEN** se publica un temporal con el id de un objeto existente
- **THEN** falla con `exists` y el objeto original no cambia

#### Scenario: Temporales huérfanos
- **WHEN** corre el barrido con temporales de más de 24 horas, uno de ellos activo
- **THEN** se borran los inactivos y se conservan el activo, los recientes y los archivos ajenos

### Requirement: Tope global y espacio libre mínimo
Cada reserva SHALL comprobar el tope global (150 GB por defecto) en bytes lógicos (cada blob una vez, sin réplicas), el espacio libre mínimo (50 GB por defecto o el del destino) en su sistema de archivos descontando lo reservado por todos sus destinos, y la capacidad del destino en bytes físicos. Si no se cumple MUST fallar con `507 insufficient_storage` (sin destino disponible, `503 storage_unavailable`). Ambos límites MUST ser editables por el admin.

#### Scenario: Tope global alcanzado
- **WHEN** el uso global más la reserva supera el tope
- **THEN** la reserva falla con `insufficient_storage`

#### Scenario: Espacio libre mínimo
- **WHEN** escribir dejaría el disco del destino por debajo del espacio libre mínimo
- **THEN** la reserva falla con `insufficient_storage`

#### Scenario: Destino de solo lectura
- **WHEN** el único destino pasa a `read_only`
- **THEN** las reservas fallan con `unavailable` y las descargas siguen funcionando

#### Scenario: El espejo no consume tope global
- **WHEN** en modo espejo con 2 copias el uso lógico es 1 GB y las réplicas ocupan otro GB
- **THEN** el uso global que cuenta para el tope es 1 GB

### Requirement: Contabilidad de uso y gancho de cuota
El servidor SHALL calcular el uso de cada usuario como la suma de `cipher_size` de sus versiones completas y en subida, papelera incluida, y MUST aplicar en cada reserva la cuota del propietario (change 07) con su uso actual bajo el bloqueo global de reservas, rechazándola con `quota_exceeded`. Un gancho de cuota alternativo MAY sustituir esa comprobación (pruebas).

#### Scenario: Uso con papelera y subidas
- **WHEN** un usuario tiene una versión completa, otra en subida dentro de la papelera y otro usuario tiene la suya
- **THEN** el uso de cada uno suma exactamente sus versiones

#### Scenario: Cuota rechazada
- **WHEN** el gancho de cuota rechaza una reserva
- **THEN** la reserva falla y el gancho recibió el usuario, los bytes y su uso actual

#### Scenario: Cuota del usuario superada
- **WHEN** sin gancho alternativo una reserva superaría la cuota efectiva del propietario
- **THEN** falla con `quota_exceeded` y las cifras de cuota y uso

### Requirement: Administración del almacenamiento
El admin (con TOTP) SHALL ver destinos, espacio, límites y uso por usuario en bytes cifrados y número de elementos, sin nombres ni sobres. SHALL poder dar de alta destinos con una ruta absoluta existente, escribible, distinta de `/`, sin marcador y sin solaparse (tras resolver enlaces) con otro destino, un respaldo o una fuente de importación, y editarlos sin cambiar la ruta. El alta manual MUST crearlos aislados. Todo cambio MUST auditarse.

#### Scenario: Ruta que se solapa mediante un enlace
- **WHEN** el admin da de alta una ruta que es un enlace simbólico a un destino existente
- **THEN** el servidor responde `400 invalid_root`

#### Scenario: Ruta inexistente o relativa
- **WHEN** el admin da de alta una ruta relativa, inexistente o dentro de otro destino
- **THEN** el servidor responde 400 y no crea el destino

#### Scenario: Ruta de una fuente de importación
- **WHEN** el admin da de alta una ruta dentro de una fuente de `FD_IMPORT_ROOTS`
- **THEN** el servidor responde `400 invalid_root`

#### Scenario: Usuario no admin
- **WHEN** un usuario sin rol de admin pide `GET /api/admin/storage`
- **THEN** el servidor responde 403

### Requirement: Rutas de destino denegadas
El alta de destinos SHALL guardar la ruta resuelta y MUST rechazar rutas que contengan o estén dentro de rutas del sistema (`/proc`, `/sys`, `/dev`, `/etc`, `/usr`, `/boot`, `/lib*`, `/var/lib/postgresql`…, ampliables con `FD_STORAGE_DENY_PATHS`), del directorio de la app o de la raíz por defecto, sin crear nada en raíces rechazadas. Destinos en el mismo sistema de archivos MUST compartir el descuento de lo pendiente al comprobar el espacio libre mínimo.

#### Scenario: Ruta del sistema
- **WHEN** el admin da de alta `/etc`, `/usr/local`, `/var` o el directorio de la app
- **THEN** el servidor responde `400 invalid_root`

#### Scenario: Dos destinos en el mismo disco
- **WHEN** hay una subida pendiente que ocupa todo el espacio libre de un destino y otro destino está en el mismo sistema de archivos
- **THEN** una reserva en cualquiera de los dos falla con `insufficient_storage`

### Requirement: Reservas sin E/S de disco bajo el bloqueo global
El espacio libre de los destinos MUST leerse antes de tomar el bloqueo global de reservas, con la espera de turno de E/S corta de las peticiones interactivas. Bajo el bloqueo, el tope global, la cuota, el mínimo libre (con lo reservado sin escribir) y la capacidad MUST calcularse con la contabilidad de la BD. Si ningún destino admite la escritura y alguno disponible solo estaba ocupado, la reserva MUST fallar con `503 server_busy`.

#### Scenario: Cola de E/S llena en un solo destino
- **WHEN** el único destino tiene todos sus turnos de E/S ocupados y un usuario empieza una subida
- **THEN** la respuesta es `503 server_busy` con `retryAfter` en segundos (no tras el plazo de 60 s), el destino sigue disponible y, mientras espera, el bloqueo global de reservas está libre para las demás

#### Scenario: Tope global con el disco ocupado
- **WHEN** la reserva supera el tope global y el destino está ocupado
- **THEN** falla con `insufficient_storage`

#### Scenario: Otro miembro libre
- **WHEN** un miembro del pool está ocupado y otro tiene turno y espacio
- **THEN** la reserva va al libre

# respaldos Specification

## Purpose

Respaldo configurable por el admin de la base de datos y de los blobs cifrados en destinos de disco montados: volcado coherente con la lista de blobs, copia incremental atómica, retención por días, programación sin despertar discos, un solo respaldo a la vez, historial y alertas en el panel, verificación y restauración probada en una base vacía. Los secretos del entorno no se respaldan.

## Requirements

### Requirement: Destinos de respaldo configurables
El admin SHALL poder dar de alta, desactivar y quitar destinos de respaldo (rutas ya montadas). El alta MUST validar la raíz como la de un destino de almacenamiento y MUST rechazar solapes con destinos de almacenamiento o de respaldo, en ambos sentidos. Cada destino SHALL llevar un marcador `.fers-drive-backup` con su id; sin él, el respaldo MUST NOT escribir nada.

#### Scenario: Destino dentro del almacenamiento
- **WHEN** el admin intenta usar como destino de respaldo la raíz de almacenamiento, una carpeta dentro de ella, `/etc`, una ruta inexistente o una relativa
- **THEN** la API responde 400 y no se crea nada

#### Scenario: Almacenamiento dentro del respaldo
- **WHEN** el admin intenta crear un destino de almacenamiento en la raíz de un destino de respaldo
- **THEN** la API responde 400

#### Scenario: Disco sin montar
- **WHEN** el marcador del destino no está (p. ej. el disco no está montado)
- **THEN** el respaldo termina `failed` con `destination_unavailable` y el directorio queda intacto

### Requirement: Respaldo coherente de la BD y los blobs
Un respaldo SHALL volcar las tablas de la BD salvo `sessions`, `backup_runs`, `blob_replicas` y `storage_jobs` y listar las versiones completas en una instantánea `REPEATABLE READ` (filas y SHA-256 por tabla), y copiar cada blob que falte una sola vez (de la principal o, si falla, de una réplica) con escritura atómica y fsync. El volcado MUST publicarse (rename de `.partial`) cuando sus blobs están copiados; mientras, la cola de borrado MUST NOT borrar nada. Los secretos MUST NOT incluirse.

#### Scenario: Respaldo completo
- **WHEN** hay dos usuarios con archivos y el admin pulsa «Respaldar ahora»
- **THEN** aparece un volcado con manifiesto (tablas en orden de claves foráneas, sin `sessions`, con `secretsNotIncluded`), cada blob está copiado byte a byte y `backup verify` da OK

#### Scenario: Incremental
- **WHEN** se respalda dos veces sin cambios y luego tras subir un archivo
- **THEN** la segunda copia 0 blobs y la tercera solo el nuevo

#### Scenario: Borrado durante el respaldo
- **WHEN** hay un respaldo en curso y el mantenimiento intenta vaciar la cola de borrado
- **THEN** no se borra ningún blob hasta que el respaldo termina

#### Scenario: Blob de origen ausente
- **WHEN** falta en el almacenamiento el archivo de una versión completa
- **THEN** el respaldo termina `warning`, copia el resto y anota el id en `manifest.objects.missing`

#### Scenario: Espejo
- **WHEN** en modo espejo cada blob tiene dos copias y falta la principal de uno
- **THEN** el respaldo lista cada blob una vez y copia ese desde la réplica

### Requirement: Retención
Los volcados SHALL conservarse `dbRetentionDays` días (14 por defecto), sin borrar nunca el más reciente. Tras cada respaldo, los blobs del respaldo que no referencie ningún volcado retenido SHALL borrarse, de modo que cualquier volcado retenido sea restaurable.

#### Scenario: Caducidad
- **WHEN** con 1 día de retención se borra un archivo y pasan más de 24 h y dos respaldos
- **THEN** los volcados caducados desaparecen, el blob del archivo borrado se retira del respaldo y los demás se conservan

### Requirement: Programación, concurrencia y espacio
La frecuencia SHALL ser configurable: diaria a una hora local de una zona IANA, cada N horas o manual. Un respaldo diario perdido MUST lanzarse solo dentro de la hora siguiente. Solo SHALL ejecutarse un respaldo a la vez en toda la instancia (servidor y CLI). Antes de escribir, el respaldo MUST comprobar que quedará al menos el espacio libre mínimo configurado. Los chequeos periódicos y el panel MUST NOT tocar el destino de respaldo.

#### Scenario: Diario a su hora
- **WHEN** la programación es diaria a las 03:30 UTC
- **THEN** a las 03:00 no se respalda, a las 03:36 sí (una vez), y a las 06:00 no se recupera

#### Scenario: Respaldo ya en curso
- **WHEN** hay un respaldo en curso y el admin pulsa «Respaldar ahora» o se lanza `backup now`
- **THEN** la API responde `409 backup_running` y la CLI falla sin empezar otro

#### Scenario: Sin espacio
- **WHEN** el espacio libre del destino menos lo que se va a escribir queda por debajo del mínimo
- **THEN** el respaldo termina `failed` con `insufficient_space` sin escribir volcado ni blobs

### Requirement: Historial, alertas y autorización
Cada respaldo SHALL registrar por destino inicio, fin, resultado, bytes, objetos copiados y retirados, volcados caducados, objetos ausentes y un código de error estable. El panel SHALL mostrar el último respaldo correcto, el próximo previsto y alertas (`no_destination`, `never`, `last_failed`, `stale`). Los endpoints `/api/admin/backups/*` MUST exigir sesión completa de admin con TOTP, la cabecera anti-CSRF en las mutaciones, y MUST auditar configuración, destinos y respaldos manuales.

#### Scenario: Usuario normal
- **WHEN** un usuario no admin pide el estado o lanza un respaldo
- **THEN** la API responde 403

#### Scenario: Fallo visible
- **WHEN** el último respaldo falló
- **THEN** el panel muestra la alerta «El último respaldo falló» y el error del historial

### Requirement: Restauración probada
La CLI `restore` SHALL restaurar un volcado elegido por fecha en una BD vacía (esquema por migraciones hasta su nivel, datos en una transacción, secuencias, migraciones restantes) y sus blobs en los destinos (o en la ruta de `--map`), y MUST verificar que cada versión completa tenga su objeto con el tamaño exacto. Un volcado manipulado o de una app más nueva, o una BD con datos, MUST rechazarse sin cambios.

#### Scenario: Desastre y vuelta
- **WHEN** se respaldan datos, se vacían la BD y el almacenamiento y se restaura
- **THEN** las tablas y secuencias vuelven igual (sin sesiones), y los archivos se descargan y descifran con las claves del cliente

#### Scenario: Base nueva con otra ruta
- **WHEN** se restaura en una base recién creada con `--map` a un directorio nuevo
- **THEN** el destino apunta a la ruta nueva y sus blobs se descifran; una segunda restauración sobre esa base se rechaza

#### Scenario: Respaldo manipulado
- **WHEN** un archivo del volcado no coincide con su SHA-256
- **THEN** `restore` falla sin cargar nada y `backup verify` lo señala

### Requirement: Integridad del respaldo
Cada volcado SHALL llevar el HMAC-SHA256 de su manifiesto con una clave derivada de `FD_SERVER_SECRET`, y `restore` y `backup verify` MUST comprobarlo y validar la forma del manifiesto (archivos `<tabla>.copy.gz` de tablas conocidas, índice con nombre fijo) antes de leer nada más. Restaurar sin firma MUST exigir `--insecure-skip-hmac` y quedar en la auditoría.

#### Scenario: Otra clave o manifiesto manipulado
- **WHEN** se restaura con otro `FD_SERVER_SECRET` o tras cambiar un byte del manifiesto
- **THEN** `restore` falla con «signature mismatch» sin cargar nada y `verify` lo señala

#### Scenario: Emergencia sin secreto
- **WHEN** se restaura con `--insecure-skip-hmac`
- **THEN** la restauración funciona, avisa y la auditoría registra `backup_restored` con `hmac: skipped`

### Requirement: Topes de tiempo y fallos parciales
Cada blob y cada respaldo SHALL tener un tiempo máximo configurable; al pasarlo, el respaldo MUST abortar sin publicar el volcado y liberar la compuerta de borrado y el bloqueo. Un blob de origen ausente o de tamaño distinto MUST anotarse como ausente sin tumbar el respaldo, y un índice ilegible de un volcado anterior MUST producir un aviso sin retirar blobs.

#### Scenario: Copia demasiado lenta
- **WHEN** un blob tarda más que su tope
- **THEN** el respaldo termina `failed` con `timeout`, sin volcado, y la cola de borrado y otro respaldo funcionan después

#### Scenario: Blob truncado
- **WHEN** el archivo de una versión mide menos que `cipher_size`
- **THEN** el respaldo termina `warning` con ese blob ausente y los siguientes respaldos siguen funcionando

### Requirement: Restauración y referencias anti-reversión
Tras restaurar un respaldo de la BD, la web MUST tratar las epochs y el llavero anteriores como una reversión en los dispositivos que vieron algo posterior (`key_rollback`, `keyring_rollback`), con un mensaje que mencione la restauración de un respaldo. Ajustes MUST ofrecer, con confirmación explícita, olvidar las referencias anti-reversión de ese dispositivo. La documentación de restauración MUST pedir al administrador que avise a los usuarios.

#### Scenario: Usuario tras una restauración anunciada
- **WHEN** el administrador restauró un respaldo y un usuario ve carpetas bloqueadas por `key_rollback`
- **THEN** tras confirmar «Olvidar las referencias de claves de este dispositivo» en Ajustes y recargar, vuelve a abrir el árbol restaurado

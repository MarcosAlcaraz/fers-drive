# versiones Specification

## Purpose

Historial de versiones de archivos: retención «últimas N o D días» aplicada por el servidor sin claves, restaurar una versión moviendo el puntero de la vigente, eliminar versiones antiguas y gestionarlas desde el panel de detalles, con aislamiento estricto entre usuarios.

## Requirements

### Requirement: Retención de versiones
El servidor SHALL conservar una versión antigua si está entre las `versionKeepCount` versiones más recientes del archivo (contando la vigente) **o** tiene menos de `versionKeepDays` días (10 y 30 por defecto); el resto MUST borrarse al completar una versión nueva y en el mantenimiento periódico, encolando sus blobs. La versión vigente MUST NOT borrarse nunca. Todo MUST hacerse sin claves y con el bloqueo del propietario.

#### Scenario: Más versiones que el máximo pero recientes
- **WHEN** un archivo tiene más versiones que el máximo y todas tienen menos de los días de retención
- **THEN** se conservan todas

#### Scenario: Versiones antiguas y fuera del máximo
- **WHEN** pasan los días de retención y se completa una versión nueva o corre el mantenimiento
- **THEN** solo quedan la vigente y las más recientes hasta el máximo, `cipher_bytes` del nodo cuadra con sus versiones y los blobs borrados desaparecen del disco

#### Scenario: Vigente antigua
- **WHEN** la versión vigente es la más antigua (restaurada) y han pasado los días de retención
- **THEN** la vigente se conserva y se borran las demás que no entran en el máximo

#### Scenario: Respaldo en curso
- **WHEN** se borra una versión mientras un respaldo tiene la compuerta de borrado
- **THEN** su blob sigue en disco hasta que el respaldo termina y después se borra

### Requirement: Restaurar una versión
`POST /api/nodes/:id/versions/:versionId/restore` SHALL marcar como vigente una versión completa del archivo moviendo `current_version_id`, sin crear filas ni consumir cuota; en algo que está en la papelera MUST responder `409 trashed`. `GET /api/nodes/:id/versions` SHALL incluir quién subió cada versión.

#### Scenario: Restaurar la primera versión
- **WHEN** un usuario con tres versiones de un archivo restaura la primera
- **THEN** pasa a ser la vigente, siguen existiendo las tres, su uso no cambia y al descargar el archivo obtiene el contenido de la primera

#### Scenario: Archivo en la papelera
- **WHEN** se restaura una versión de un archivo que está en la papelera
- **THEN** el servidor responde `409 trashed`

### Requirement: Eliminar una versión
`DELETE /api/nodes/:id/versions/:versionId` SHALL eliminar una versión antigua y encolar su blob; la vigente MUST dar `409 version_current`. Una versión ajena, de otro archivo, en subida o inexistente MUST dar el mismo 404 en restaurar, eliminar y descargar.

#### Scenario: Eliminar la vigente
- **WHEN** se pide eliminar la versión vigente
- **THEN** el servidor responde `409 version_current` y no cambia nada

#### Scenario: Eliminar una versión
- **WHEN** el usuario elimina una versión antigua
- **THEN** desaparece de la lista, el tamaño del archivo baja y su blob se borra del disco

#### Scenario: Aislamiento
- **WHEN** el usuario B intenta listar, restaurar, eliminar o descargar versiones de un archivo de A
- **THEN** recibe 404 sin distinguir si existen y nada cambia

### Requirement: Versiones en el panel de detalles
El panel de detalles de un archivo SHALL listar sus versiones (fecha, número, tamaño y quién la subió, con la vigente marcada) y permitir descargar cualquiera y restaurar o eliminar las antiguas tras confirmar en un diálogo, e indicar la política de retención.

#### Scenario: Tres versiones desde la web
- **WHEN** el usuario sube tres veces un archivo con el mismo nombre eligiendo «nueva versión», restaura la primera desde Detalles y descarga el archivo
- **THEN** ve tres versiones con la primera como actual y el archivo descargado tiene el contenido de la primera

# arbol-nodos Specification

## Purpose

Árbol de carpetas y archivos de cada usuario con nombres y claves cifrados en el navegador: sincronización incremental, operaciones de carpeta sin ciclos, papelera, destacados, versiones y descarga de blobs cifrados con Range, con una comprobación de acceso centralizada y aislamiento estricto entre usuarios.

## Requirements

### Requirement: Árbol cifrado por usuario
El servidor SHALL guardar el árbol de cada usuario en `nodes` con `enc_meta` y `wrapped_key` opacos generados en el navegador, y MUST validar solo su forma (ids UUID en minúsculas, `enc_meta` de 42 a 8192 bytes, `wrapped_key` de 74 bytes). Los nombres en claro MUST NOT llegar al servidor.

#### Scenario: Canario en nombres de carpeta
- **WHEN** un usuario crea, renombra y mueve carpetas desde la web
- **THEN** ningún nombre de carpeta aparece en las peticiones, en ninguna tabla de la base de datos, en el log de la API ni en los archivos del almacenamiento

#### Scenario: Datos mal formados
- **WHEN** se crea una carpeta con un id que no es UUID en minúsculas, un `enc_meta` de más de 8192 bytes o un `wrapped_key` de otra longitud
- **THEN** el servidor responde 400 y no crea nada

#### Scenario: Id duplicado o ajeno
- **WHEN** se crea una carpeta con el id de un nodo existente, aunque sea de otro usuario
- **THEN** el servidor responde 409 y el nodo existente no cambia

### Requirement: Acceso centralizado y aislamiento entre usuarios
Toda operación sobre un nodo SHALL pasar por una única comprobación de acceso (`accessInfo`/`loadAccessible`). El propietario tiene todos los permisos. Los demás usuarios solo tienen el que les dé un grant del nodo o de un ancestro (`read`, `write`, `structure`), y nunca sobre algo en la papelera. Un nodo sin acceso de lectura, inexistente o con id mal formado MUST producir la misma respuesta `404 not_found`. Un nodo legible pero sin el permiso pedido MUST producir `403 forbidden`.

#### Scenario: Usuario B contra los nodos de A
- **WHEN** el usuario B, sin ningún grant, intenta renombrar, mover, poner en la papelera, restaurar, borrar, destacar, listar versiones o descargar un blob de un nodo de A
- **THEN** recibe `404 not_found`, idéntico al de un id inexistente, y los nodos de A no cambian

#### Scenario: Sincronización aislada
- **WHEN** el usuario B pide `GET /api/sync?since=0`
- **THEN** solo recibe sus propios nodos (lo compartido con él llega por `GET /api/shares/received/:id/nodes`)

#### Scenario: Lector sin permiso de escritura
- **WHEN** B tiene un grant de lector sobre una carpeta de A e intenta renombrarla
- **THEN** recibe `403 forbidden`

### Requirement: Crear, renombrar y mover sin ciclos
El usuario SHALL poder crear carpetas, renombrar con un `enc_meta` nuevo y mover enviando `parentId`, `expectedParentId` y la NK re-envuelta. El servidor MUST rechazar ciclos (`409 cycle`), un `expectedParentId` desactualizado o un destino que no es carpeta (`409 conflict`) y mover o renombrar la raíz (`403`), serializando las mutaciones de cada propietario.

#### Scenario: Mover una carpeta dentro de su nieta
- **WHEN** se mueve la carpeta A dentro de una descendiente suya
- **THEN** el servidor responde `409 cycle` y el árbol no cambia

#### Scenario: Movimientos cruzados concurrentes
- **WHEN** se envían a la vez «mover A dentro de B» y «mover B dentro de A»
- **THEN** una petición tiene éxito y la otra responde 409; nunca queda un ciclo

#### Scenario: Recarga tras mover
- **WHEN** el usuario mueve y renombra carpetas y recarga la página
- **THEN** la web rehace el árbol desde el servidor y muestra los nombres nuevos descifrados en el worker

### Requirement: Sincronización incremental
`GET /api/sync?since=<seq>` SHALL devolver, en orden de secuencia global, los nodos visibles cambiados después de `since` (con id, padre, tipo, `enc_meta`, `wrapped_key`, `wrap_kind`, `key_epoch`, versión vigente, destacado, papelera y `change_seq`) y las lápidas de los borrados definitivos, en páginas de hasta 1000 con `nextSince` y `hasMore`.

#### Scenario: Paginación completa
- **WHEN** el cliente recorre todas las páginas con `limit=3` usando `nextSince`
- **THEN** recibe cada nodo vivo exactamente una vez y la lápida de cada nodo borrado

#### Scenario: Parámetros fuera de rango
- **WHEN** se pide `since=-1` o `limit=5000`
- **THEN** el servidor responde 400

### Requirement: Papelera, restauración y borrado definitivo
Poner en la papelera SHALL marcar `trashed_at` sin tocar claves; dentro de algo en la papelera MUST NOT crearse, renombrarse ni moverse nada (`409 trashed`). Restaurar con el padre aún en la papelera MUST exigir un destino nuevo con la NK re-envuelta. El borrado definitivo SHALL aceptarse solo desde la papelera y borrar el subárbol, dejar lápidas y encolar el borrado de sus blobs.

#### Scenario: Restaurar con el padre en la papelera
- **WHEN** se restaura una carpeta cuyo padre sigue en la papelera sin indicar destino
- **THEN** el servidor responde `409 parent_unavailable`, y la web la restaura en la raíz re-envolviendo su NK

#### Scenario: Borrar algo que no está en la papelera
- **WHEN** se pide el borrado definitivo de un nodo que no está directamente en la papelera
- **THEN** el servidor responde `409 not_trashed`

#### Scenario: Borrado definitivo con archivos
- **WHEN** se borra definitivamente una carpeta con subcarpetas y archivos
- **THEN** desaparecen sus nodos, versiones y destacados, `GET /api/sync` devuelve sus lápidas y sus blobs se borran del disco

### Requirement: Destacados por usuario
El usuario SHALL poder destacar y quitar el destacado de un nodo que puede leer (`PUT`/`DELETE /api/nodes/:id/star`); el estado viaja en `GET /api/sync`.

#### Scenario: Destacar
- **WHEN** el usuario destaca una carpeta
- **THEN** la siguiente sincronización incremental la devuelve con `starred: true`

### Requirement: Versiones y descarga de blobs con Range
`GET /api/nodes/:id/versions` SHALL listar las versiones completas del nodo. `GET /api/blobs/:versionId` SHALL servir el blob cifrado de una versión completa que el usuario puede leer, con un único rango por petición (206 y `Content-Range`), 416 con `Content-Range: bytes */S` para rangos fuera del objeto, y MUST enviar `Content-Type: application/octet-stream`, `X-Content-Type-Options: nosniff`, `Content-Disposition: attachment`, `Accept-Ranges: bytes` y `Cache-Control: private, no-store`.

#### Scenario: Bordes de Range
- **WHEN** se pide `bytes=0-0`, `bytes=990-`, `bytes=-5` y `bytes=500-5000` de un blob de 1000 bytes
- **THEN** cada respuesta es 206 con el `Content-Range` y los bytes exactos del rango recortado al tamaño

#### Scenario: Rango imposible o múltiple
- **WHEN** se pide `bytes=1000-` de un blob de 1000 bytes, o varios rangos
- **THEN** la primera responde 416 con `Content-Range: bytes */1000` y la segunda 200 con el blob entero

#### Scenario: Versión aún en subida
- **WHEN** se pide el blob de una versión en estado `uploading`
- **THEN** el servidor responde 404

### Requirement: Reinicio de cuenta completo
El reinicio de cuenta por el admin SHALL borrar también las versiones, destacados y lápidas del usuario y encolar el borrado de todos sus blobs, sin tocar los de otros usuarios.

#### Scenario: Reinicio con archivos
- **WHEN** el admin reinicia la cuenta de un usuario con archivos
- **THEN** sus blobs desaparecen del disco y los blobs de los demás usuarios siguen intactos

### Requirement: Límites del árbol
El servidor SHALL limitar la profundidad del árbol (256 por defecto, `FD_TREE_MAX_DEPTH`) al crear, mover y restaurar, contando la profundidad del destino más la altura del subárbol movido, y el número de nodos por usuario (200 000 por defecto, `FD_MAX_NODES_PER_USER`), además de la frecuencia de altas. Los recorridos del árbol MUST fallar ante un ciclo o un tope en lugar de truncar, y un id con lápida MUST NOT reutilizarse.

#### Scenario: Demasiado profundo
- **WHEN** se crea una carpeta o se mueve un subárbol de modo que algún nodo superaría la profundidad máxima
- **THEN** el servidor responde `409 too_deep`

#### Scenario: Purga de un árbol más profundo que el límite
- **WHEN** se borra definitivamente una carpeta con una cadena de 300 subcarpetas y archivos en el fondo
- **THEN** quedan lápidas para todos los nodos y todos sus blobs se borran del disco

#### Scenario: Límite de nodos
- **WHEN** un usuario alcanza el máximo de nodos
- **THEN** crear otra carpeta responde `409 node_limit`

### Requirement: Comprobación de epoch en las mutaciones
Crear, renombrar, mover, restaurar, subir una versión, crear un archivo y copiar SHALL aceptar la epoch de clave que usó el cliente: `keyEpoch` del nodo y `parentKeyEpoch` del padre o destino. Si no coincide con la del servidor, la operación MUST fallar con `409 stale_key` sin cambiar nada. La web MUST enviarlas siempre.

#### Scenario: Padre rotado
- **WHEN** un cliente crea una carpeta envolviendo su NK con la NK anterior a una rotación del padre
- **THEN** recibe `409 stale_key`

### Requirement: Indicadores de compartido
`/api/sync` SHALL indicar en cada nodo propio si tiene grants directos (`shared`) y quién lo puso en la papelera (`trashedBy`). Crear o quitar un grant MUST incrementar el `changeSeq` del nodo.

#### Scenario: Compartir actualiza la sincronización
- **WHEN** alicia comparte una carpeta y pide `/api/sync` desde su último `since`
- **THEN** la carpeta llega con `shared: true`

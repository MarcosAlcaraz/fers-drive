# subidas Specification

## Purpose

Subidas de archivos cifradas en el navegador por trozos de 1 MiB, en peticiones de menos de 50 MB con SHA-256, reanudables tras cortes y recargas, con reserva de espacio, caducidad, límites por usuario, aislamiento estricto entre usuarios, subida de carpetas y diálogo de nombres duplicados.

## Requirements

### Requirement: Subida cifrada por trozos
El navegador SHALL cifrar el contenido en el worker con una CVK nueva por versión y subirlo en peticiones de 1 a 47 trozos de 1 MiB (< 50 MB) con el SHA-256 del cuerpo. El servidor MUST escribir cada petición en su offset exacto, acotada a esos trozos y a `cipher_size`, en streaming, y MUST marcar el rango como recibido solo si resumen y longitud coinciden. Contenido y nombres en claro MUST NOT llegar al servidor.

#### Scenario: Trozos fuera de orden y en paralelo
- **WHEN** el cliente sube el último trozo primero y luego los demás a la vez, y completa
- **THEN** la versión queda completa, el nodo apunta a ella y el blob descargado se descifra al contenido original

#### Scenario: Resumen incorrecto
- **WHEN** una petición de trozos lleva un `x-fd-sha256` que no corresponde al cuerpo
- **THEN** el servidor responde `400 checksum_mismatch` y esos trozos no constan como recibidos

#### Scenario: Tamaños o rangos que no cuadran
- **WHEN** el cuerpo es más corto o más largo que los trozos pedidos, el rango pasa del último trozo o se piden más de 47 trozos
- **THEN** el servidor responde 400 y no marca nada como recibido

#### Scenario: Canario en nombre y contenido
- **WHEN** un usuario sube desde la web archivos y carpetas con nombres y contenido centinela
- **THEN** ni los nombres ni el contenido centinela aparecen en las peticiones (incluidos los cuerpos binarios), en la base de datos, en el log de la API ni en los archivos del almacenamiento

### Requirement: Alta con reserva y cabecera validada
`POST /api/files` y `POST /api/nodes/:id/versions` SHALL recibir versión, `blobId`, CVK envuelta, `enc_vmeta`, `cipher_size` y la cabecera de 64 B. El servidor MUST validar la forma de la cabecera (incluido el `blobId`) y `cipher_size`, reservar con `reserve()` bajo el bloqueo del propietario y crear el temporal con la cabecera en el destino reservado. Un id de versión ya usado MUST dar 409.

#### Scenario: Cabecera de otro blob
- **WHEN** la cabecera lleva un `blobId` distinto del declarado o un magic incorrecto
- **THEN** el servidor responde `400 invalid_header` sin crear nodo, versión ni temporal

#### Scenario: Sin espacio
- **WHEN** la reserva superaría el tope global o dejaría menos del espacio libre mínimo
- **THEN** el servidor responde `507 insufficient_storage` y no crea nada

#### Scenario: Demasiadas subidas sin terminar
- **WHEN** el usuario ya tiene el máximo de subidas sin completar (`FD_UPLOAD_MAX_ACTIVE`)
- **THEN** una nueva responde `409 upload_limit`

### Requirement: Completar y cancelar
`POST /api/uploads/:id/complete` SHALL exigir todos los trozos recibidos, publicar el objeto con el tamaño exacto, marcar la versión como completa, mover la versión vigente del nodo y actualizar `cipher_bytes`. `DELETE /api/uploads/:id` SHALL liberar la reserva y el temporal y, si el nodo se creó con la subida, borrarlo con lápida. Con escrituras en vuelo MUST responder `409 upload_busy`.

#### Scenario: Completar incompleto
- **WHEN** se completa una subida a la que le faltan trozos
- **THEN** el servidor responde `409 upload_incomplete` y la subida sigue abierta

#### Scenario: Cancelar un archivo nuevo
- **WHEN** el usuario cancela la subida de un archivo nuevo
- **THEN** el uso del usuario vuelve a cero, el temporal desaparece y `/api/sync` devuelve la lápida del nodo

### Requirement: Caducidad de subidas
Las subidas sin completar SHALL caducar tras `FD_UPLOAD_TTL_HOURS` (72 h por defecto, por debajo del barrido de 7 días del 04), que las cancela como `DELETE`. Los temporales de subidas vivas MUST NOT borrarse en el barrido de temporales.

#### Scenario: Subida abandonada
- **WHEN** pasa el plazo de caducidad sin completar
- **THEN** el mantenimiento la cancela (nodo vacío incluido), mientras el barrido de temporales respeta las subidas vivas

### Requirement: Reanudación
`GET /api/uploads` y `GET /api/uploads/:id` SHALL devolver al creador los rangos recibidos y el material cifrado necesario para reanudar (CVK envuelta, `enc_vmeta`, `key_epoch`). Tras recargar, la web MUST ofrecer reanudar pidiendo que se vuelva a elegir el archivo: si nombre, tamaño y fecha coinciden sube solo lo que falta; si no, sube el archivo elegido como versión nueva con CVK nueva.

#### Scenario: Recarga a mitad de subida
- **WHEN** una subida de varios MB se interrumpe recargando la página tras recibirse parte de los trozos
- **THEN** la bandeja la muestra como interrumpida, al reelegir el mismo archivo se suben solo los trozos que faltan y el archivo descargado es idéntico (mismo SHA-256)

### Requirement: Aislamiento de subidas
Una subida SHALL pertenecer a quien la creó: cualquier otro usuario MUST recibir `404 not_found` (idéntico a un id inexistente) al leerla, escribir trozos, completarla o cancelarla. Crear un archivo o una versión MUST exigir permiso de escritura sobre el padre o el nodo.

#### Scenario: Usuario B contra la subida de A
- **WHEN** el usuario B intenta leer, escribir trozos, completar o cancelar una subida de A, crear un archivo en una carpeta de A, o crear una versión o una copia de un archivo de A
- **THEN** recibe 404 y la subida de A no cambia

### Requirement: Subir desde la web con duplicados y carpetas
La web SHALL permitir subir archivos con un botón y arrastrando sobre la lista, y carpetas completas (`webkitdirectory` y carpetas arrastradas) creando la jerarquía, con una bandeja de subidas (progreso, pausa, reanudar, cancelar, reintentar). Ante un nombre que ya existe en la carpeta destino (comparando nombres descifrados) MUST preguntar «Reemplazar (nueva versión)» (por defecto) o «Conservar ambos» («nombre (1).ext»), con «Aplicar a todos». Todo en español e inglés.

#### Scenario: Reemplazar y conservar ambos
- **WHEN** el usuario sube dos veces un archivo con el mismo nombre eligiendo primero «Reemplazar» y luego «Conservar ambos»
- **THEN** el primero queda con dos versiones y se descarga la nueva, y aparece además «nombre (1).ext»

#### Scenario: Subir una carpeta
- **WHEN** el usuario sube una carpeta con una subcarpeta
- **THEN** se crean ambas carpetas y sus archivos con los nombres descifrados en el navegador

### Requirement: Tope de reservas pendientes
La suma de `cipher_size` de las versiones `uploading` creadas por un usuario (subidas y copias en curso) SHALL NOT superar `FD_UPLOAD_MAX_PENDING_BYTES`, y un archivo SHALL NOT superar `FD_MAX_FILE_BYTES` si está fijado. El admin MUST poder cancelar todas las subidas en curso de un usuario (auditado) y las copias interrumpidas MUST liberar su reserva pasados `FD_UPLOAD_ORPHAN_MINUTES`.

#### Scenario: Reserva sin escribir
- **WHEN** un usuario intenta crear una subida o una copia que superaría su tope de bytes pendientes
- **THEN** el servidor responde `409 upload_limit` sin reservar nada

#### Scenario: Cancelación por el admin
- **WHEN** el admin cancela las subidas en curso de un usuario, incluida una con una escritura en vuelo
- **THEN** se liberan sus reservas, se audita la acción y el temporal de la escritura en vuelo se borra al terminar esta

#### Scenario: PUT solapados
- **WHEN** llegan a la vez dos `PUT` con rangos de trozos solapados de la misma subida
- **THEN** el segundo responde `409 upload_busy`

### Requirement: Reanudar solo donde se puede escribir
La web MUST ofrecer y reanudar una subida recuperada solo si el nodo admite escrituras ahora (aceptado, sin rotación pendiente, sin epoch revertida) y la subida es de su epoch vigente; al reanudar, la subida que devuelve el servidor MUST ser la misma (nodo, versión, blob, epoch). Al cargar la página, la web MUST NOT lanzar rotaciones por la lista de subidas del servidor, y MUST cancelar en el servidor las que nunca podrán terminarse (archivo sin aceptar, otra epoch, ilegible).

#### Scenario: Subida recuperada en un archivo sin aceptar
- **WHEN** el servidor lista una subida pendiente de un archivo recibido por una solicitud y sin aceptar, o de otra epoch
- **THEN** la web no la ofrece ni abre su NK y la cancela en el servidor, y reanudar una ya en la bandeja falla con `request_pending` sin pedir ni enviar nada

#### Scenario: Subida recuperada bajo una rotación pendiente
- **WHEN** al cargar, el servidor lista una subida de una carpeta con una rotación pendiente
- **THEN** la web la omite sin rotar ni abrir su NK, y sin cancelarla

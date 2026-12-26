# descargas Specification

## Purpose

Descargas descifradas en el navegador en streaming (por rangos, con cabecera y trozos autenticados), zip de selecciones y carpetas generado en el navegador, copia de archivos sin re-cifrar y reproducción de vídeo/audio por un Service Worker que solo recibe las claves derivadas de ese archivo.

## Requirements

### Requirement: Descarga descifrada en streaming
La web SHALL descargar un archivo pidiendo el blob cifrado por rangos (`GET /api/blobs/:id` con Range), verificando la cabecera (blobId y compromiso) antes de descifrar y autenticando cada trozo, sin cargar el archivo entero en memoria cuando el navegador lo permita: File System Access si existe; si no, un stream servido por el Service Worker; Blob como último recurso solo hasta 1 GB.

#### Scenario: Descarga idéntica tras recargar
- **WHEN** el usuario sube un archivo de varios MB, recarga y lo descarga
- **THEN** el archivo descargado tiene el mismo SHA-256 que el original

#### Scenario: Blob manipulado
- **WHEN** el servidor sirve un trozo con un byte cambiado o el blob de otro contenido
- **THEN** la descarga falla (`chunk_failed` o `invalid_header`) y no entrega ese contenido en claro

### Requirement: Zip generado en el navegador
Varios archivos seleccionados o una carpeta SHALL descargarse como un zip generado en el navegador en streaming (sin compresión, ZIP64 cuando haga falta), descifrando cada archivo cuando el zip llega a él, con rutas a partir de los nombres descifrados saneados (sin separadores, `.`/`..` ni caracteres de control).

#### Scenario: Carpeta en zip
- **WHEN** el usuario descarga una carpeta con una subcarpeta
- **THEN** el zip contiene `carpeta/archivo` y `carpeta/sub/archivo` con su contenido original

### Requirement: Copiar archivos
`POST /api/nodes/:id/copy` SHALL crear un nodo nuevo con una versión nueva que apunta a una copia física del blob vigente (mismo `blobId` y `enc_vmeta`, CVK re-envuelta por el cliente para el nodo y la versión nuevos, D-018), reservando el espacio. Copiar algo sin versión completa o una carpeta MUST dar 409 (las carpetas las recorre el cliente).

#### Scenario: Copia descargable
- **WHEN** el usuario hace una copia de un archivo
- **THEN** aparece «Copia de …», se descarga con el mismo contenido y el uso del usuario cuenta ambos blobs

### Requirement: Vídeo y audio por Service Worker
El Service Worker SHALL servir `/_stream/<id>` para audio y vídeo con solo las claves derivadas de la CVK de ese archivo (`CryptoKey` no extraíbles), respondiendo a `Range` con 206 en claro, solo con tipos `audio/*`/`video/*`, `nosniff` y CSP `sandbox`. MUST olvidar el stream al cerrar, al salir de la página o tras 10 minutos sin uso. Sin SW, el reproductor MUST usar un Blob limitado en tamaño.

#### Scenario: Reproducir audio cifrado
- **WHEN** el usuario reproduce un WAV subido
- **THEN** el elemento de audio carga sus metadatos desde `/_stream/<id>`, un rango `bytes=0-11` devuelve 206 con la cabecera RIFF en claro y, al cerrar, la misma URL responde 404

#### Scenario: Tipo no reproducible
- **WHEN** la página intenta registrar un stream con tipo `text/html`
- **THEN** el Service Worker lo rechaza

### Requirement: Copiar con la clave de la versión vigente
Si la petición de copia trae `sourceVersionId` y no es la versión vigente del origen, MUST fallar con `409 version_changed` sin crear nada. La web SHALL enviarlo siempre y, ante ese error, MUST sincronizar y repetir una sola vez con la clave de la versión nueva.

#### Scenario: El origen cambia mientras se copia
- **WHEN** otro dispositivo completa una versión después de que el cliente abra la clave de la anterior
- **THEN** la primera petición falla con `version_changed` y la segunda copia la versión nueva con su clave

### Requirement: Versión vigente según el árbol
La web SHALL abrir como vigente solo la versión que indica el árbol sincronizado. Si el servidor marca otra, MUST sincronizar una vez; si siguen sin coincidir, MUST NOT abrirla. Abrir una versión concreta del historial no cambia.

#### Scenario: Versión antigua presentada como vigente
- **WHEN** el servidor marca como vigente una versión anterior a la del árbol
- **THEN** no se descarga ni se previsualiza como actual

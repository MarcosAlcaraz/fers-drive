# vistas-previas Specification

## Purpose

Miniaturas y vistas previas de los archivos generadas en el navegador de quien escribe, cifradas con una clave derivada de la CVK y decodificadas con límites. Incluye su API con la autorización de la versión (también por enlace público), su ciclo de vida (cuota, borrado, respaldos) y el visor ampliado (zoom, PDF paginado, texto resaltado) sin HTML activo.

## Requirements

### Requirement: Derivados cifrados con clave derivada de la CVK
Las miniaturas (256 px) y las vistas previas (1024 px) SHALL cifrarse con `HKDF(CVK, "fd/v1/deriv/thumb")` y `HKDF(CVK, "fd/v1/deriv/preview")` respectivamente. Usan el formato FDRV v1 con el `blobId` de la versión. La imagen MUST ser WebP (fija) o JPEG de como mucho 256 KiB (miniatura) o 2 MiB (vista previa), y su cabecera MUST declarar un lado ≤ 256 o ≤ 1024 px. Un cliente MUST rechazar al cifrar y al descifrar cualquier otro formato, tamaño, dimensión, tipo de derivado o `blobId`.

#### Scenario: Derivado de otra versión
- **WHEN** el servidor sirve, para una versión, la miniatura cifrada de otra
- **THEN** el navegador no la descifra y muestra el icono del tipo

#### Scenario: Bomba de píxeles servida como derivado
- **WHEN** el servidor (o alguien con la CVK) sirve un WebP de 64 B que declara 16384 × 16384
- **THEN** el navegador lo rechaza tras descifrar, sin decodificarlo

#### Scenario: Derivado que no es una imagen raster
- **WHEN** un derivado descifrado resulta ser SVG, HTML o PNG
- **THEN** se rechaza y no se muestra

### Requirement: Generación en el navegador
Los derivados SHALL generarse en el navegador de quien puede escribir la versión: al subirla, o bajo demanda si faltan. Se generan para imágenes que el navegador decodifique, SVG, vídeo, PDF y texto. Si un tipo no se puede generar, se muestra el icono y la versión se recuerda entre sesiones para no reintentarlo. Los archivos recibidos sin aceptar no se intentan.

#### Scenario: Subida de una foto
- **WHEN** alicia sube una foto PNG
- **THEN** su navegador genera la miniatura y la vista previa, las cifra y las sube

### Requirement: Decodificación con límites
Las imágenes MUST comprobar sus dimensiones en la cabecera antes de decodificar: máximo 50 MP y 30 000 px de lado, el IHDR de las entradas PNG de un ICO y una sola `ispe` dentro de una `meta` completa en HEIF/AVIF. La decodificación MUST hacerse en un worker con un tope de tiempo que lo termine. Cada PDF MUST usar un worker propio de pdf.js que se termine al cerrarlo o al agotar el tiempo.

#### Scenario: Bomba de píxeles
- **WHEN** alguien sube una imagen cuya cabecera declara 100 000 × 100 000 píxeles
- **THEN** no se decodifica, no se genera miniatura y se muestra el icono

#### Scenario: PDF que cuelga
- **WHEN** el análisis de un PDF no termina
- **THEN** a los 20 s se termina su worker y se muestra el icono

### Requirement: SVG acotados
Un SVG MUST rasterizarse solo como `<img>`, sin ejecutar scripts, sin entidades XML y con topes de `<use>`, filtros, patrones y elementos. Bajo demanda, solo se rasterizan los SVG de versiones subidas por quien mira.

#### Scenario: SVG con script
- **WHEN** alicia sube un SVG con un `<script>`
- **THEN** la miniatura se genera sin ejecutar el script

#### Scenario: SVG con miles de `<use>`
- **WHEN** alguien sube un SVG con más `<use>` de los permitidos
- **THEN** no se rasteriza y se muestra el icono

### Requirement: Sin metadatos del original
La salida MUST re-codificarse desde un canvas. Así no conserva EXIF, GPS, perfiles ni comentarios del original.

#### Scenario: Foto con ubicación
- **WHEN** alicia sube una foto JPEG con GPS en el EXIF
- **THEN** sus miniaturas no contienen el EXIF ni el GPS

### Requirement: Subida de derivados solo por quien escribe
`PUT /api/versions/:versionId/derivatives/:kind` SHALL aceptar solo a quien puede escribir el archivo. Devuelve `404` sin acceso de lectura y `403` si solo puede leer. La cabecera MUST corresponder al `blobId` de la versión y el tamaño no puede superar el tope.

#### Scenario: Lector
- **WHEN** un lector de la carpeta intenta subir una miniatura
- **THEN** recibe `403`

#### Scenario: Cabecera de otra versión
- **WHEN** alguien sube un derivado cifrado con el `blobId` de otra versión
- **THEN** recibe `400 invalid_header`

### Requirement: Descarga de derivados con la autorización de la versión
`GET /api/versions/:versionId/derivatives/:kind` SHALL autorizarse como la descarga de la versión, con 404 uniforme.

#### Scenario: IDOR
- **WHEN** beto pide el derivado de una versión de alicia que no tiene compartida
- **THEN** recibe `404`, igual que si no existiera

### Requirement: Derivados por enlace público
`GET /api/public/links/:id/derivatives/:versionId/:kind` SHALL exigir el token del enlace y que la versión esté dentro de su subárbol. La miniatura MUST NOT contar como descarga, pero con el tope agotado MUST responder `410`. La vista previa de 1024 px MUST contar como descarga de esa versión, una vez por sesión. Por un enlace no se pueden subir derivados.

#### Scenario: Visitante del enlace
- **WHEN** un visitante con el token del enlace pide las miniaturas de la carpeta
- **THEN** las recibe, el contador de descargas no cambia y fuera del subárbol recibe `404`

#### Scenario: Enlace agotado
- **WHEN** el enlace ya alcanzó su tope de descargas y otro visitante pide una miniatura o una vista previa
- **THEN** recibe `410`

### Requirement: Ciclo de vida y cuota de los derivados
Los derivados SHALL contar en la cuota y en el uso del dueño del archivo (también si los sube un editor), en `breakdown.previews`. Al borrarse su versión por cualquier vía (borrado de versión, purga de papelera, retención, borrado de cuenta), sus objetos MUST encolarse para borrarse. Subir uno nuevo del mismo tipo MUST sustituir al anterior.

#### Scenario: Cuota agotada
- **WHEN** un editor sube una miniatura con la cuota del dueño agotada
- **THEN** recibe `quota_exceeded` sin cifras de la cuota ajena

#### Scenario: Purga
- **WHEN** se purga un archivo de la papelera
- **THEN** desaparecen sus derivados y sus objetos del destino

#### Scenario: Restaurar un respaldo
- **WHEN** se restaura un respaldo que incluye derivados
- **THEN** las miniaturas se sirven y descifran como antes

### Requirement: Derivados en los respaldos
Los respaldos incrementales MUST incluir los derivados y la restauración reponerlos. Si falta alguno, la restauración MUST fallar como con cualquier objeto. Solo con `--allow-missing` MUST borrar su fila en vez de dejar una referencia rota.

#### Scenario: Derivado ausente
- **WHEN** se restaura un respaldo al que le falta el objeto de una miniatura
- **THEN** sin `--allow-missing` falla; con él, la miniatura desaparece y se regenera en el navegador

### Requirement: Archivos de solicitudes sin aceptar
El servidor MUST rechazar derivados de un archivo recibido por una solicitud y aún sin aceptar (`409 request_pending`). Al aceptarlo, MUST borrar cualquier derivado previo. La web MUST NOT generar ni subir derivados para esos archivos.

#### Scenario: Remitente con miniatura engañosa
- **WHEN** se intenta subir una miniatura para un archivo pendiente de aceptar
- **THEN** el servidor responde `409 request_pending` y el dueño no ve ninguna miniatura del remitente

### Requirement: Tamaño del derivado rellenado
El texto en claro de un derivado SHALL ser `u32be(longitud) ‖ imagen ‖ ceros` hasta Padmé(4 + longitud), para que el tamaño cifrado solo deje ver el orden de magnitud. Un cliente MUST rechazar un relleno incorrecto o con bytes distintos de cero.

#### Scenario: Tamaños parecidos
- **WHEN** alicia sube dos miniaturas de 10 000 y 10 100 bytes
- **THEN** el servidor ve el mismo tamaño cifrado para ambas

### Requirement: Derivados descifrados decodificados fuera del hilo principal
Un derivado descifrado MUST decodificarse en un worker con tope de tiempo y re-codificarse antes de mostrarse. El hilo principal MUST NOT decodificar bytes que vinieron del servidor.

#### Scenario: Derivado que no decodifica
- **WHEN** un derivado descifrado tiene una cabecera válida pero datos que cuelgan o fallan al decodificar
- **THEN** el worker se termina o falla y se muestra el icono del tipo

### Requirement: Sustitución de derivados
Un derivado existente SHALL poder sustituirlo solo el dueño del archivo o quien subió la versión. Un editor puede crear el que falte; si intenta sustituir uno existente, recibe `409 derivative_exists`. El dueño SHALL tener «Regenerar vista previa» en el visor.

#### Scenario: Editor sustituye una miniatura
- **WHEN** un editor sube otra miniatura para una versión que ya la tiene y que subió el dueño
- **THEN** recibe `409 derivative_exists` y la miniatura no cambia

#### Scenario: Regenerar
- **WHEN** alicia pulsa «Regenerar vista previa» en el visor de su archivo
- **THEN** su navegador genera de nuevo la miniatura y la vista previa y sustituye las anteriores

### Requirement: Miniaturas en la cuadrícula y en la página pública
La cuadrícula SHALL mostrar las miniaturas de forma perezosa (solo lo visible). Se descifran en el worker de cripto y se guardan en una caché acotada en memoria. La página pública de un enlace SHALL mostrar las miniaturas sin generar ninguna.

#### Scenario: Subir imagen y PDF
- **WHEN** alicia sube una imagen y un PDF y abre la vista de cuadrícula
- **THEN** ve las miniaturas de ambos, y tras recargar se descargan cifradas sin regenerarse

#### Scenario: Visitante
- **WHEN** un visitante abre el enlace a la carpeta
- **THEN** ve las miniaturas en la lista

### Requirement: Visor ampliado
El visor SHALL ofrecer:
- anterior y siguiente;
- zoom de imágenes;
- PDF paginado en un canvas;
- vídeo y audio por el Service Worker de streaming;
- texto con resaltado básico.

Mientras descifra el original, muestra la vista previa reducida.

#### Scenario: PDF en el visor
- **WHEN** alicia abre un PDF de tres páginas
- **THEN** ve la página 1 de 3 pintada en un canvas y puede pasar a la siguiente

#### Scenario: Zoom
- **WHEN** alicia amplía una imagen
- **THEN** la ve al 150 % y puede recorrerla

### Requirement: Sin HTML activo
La CSP y Trusted Types MUST mantenerse sin cambios. Ningún contenido ni derivado MUST insertarse como HTML: el texto se pinta como nodos de texto y los PDF en un canvas, sin capa de texto ni anotaciones.

#### Scenario: Código con etiquetas
- **WHEN** alicia abre un archivo `.html` con `<script>`
- **THEN** lo ve como texto resaltado y no se ejecuta nada

### Requirement: Caché de derivados por camino de claves
La web MUST indexar la caché de miniaturas y vistas previas por nodo, camino de claves y versión, y MUST guardar un derivado solo si la versión obtenida es la vigente del nodo. MUST NOT mostrar como derivado de un nodo uno descifrado para otro nodo o por otro camino.

#### Scenario: Archivo propio apuntado a la versión de uno sellado
- **WHEN** la web ya mostró la vista previa de un archivo sellado y el servidor apunta un archivo propio a esa misma versión
- **THEN** la vista previa del propio no sale de la caché: se intenta abrir con su NK, que no abre la CVK ajena

### Requirement: Reproducción de vídeo en el visor
El visor SHALL intentar reproducir por streaming cualquier archivo cuyo nombre indique vídeo, sin descargarlo entero cuando haya Service Worker, con controles de pausa, posición, volumen y pantalla completa. Si el tipo falta en los metadatos o no es de audio ni vídeo, MUST deducirlo de la extensión con una tabla fija de tipos `audio/*` y `video/*`. Mientras carga, SHALL mostrar la vista previa cifrada si existe.

#### Scenario: Vídeo grande
- **WHEN** alicia abre un MP4 que su navegador admite y salta a la mitad
- **THEN** se reproduce desde ese punto y solo se piden los rangos necesarios

#### Scenario: Archivo subido sin tipo
- **WHEN** alicia abre un `.mp4` cuyos metadatos no indican el tipo
- **THEN** se reproduce como `video/mp4`

### Requirement: Vídeo que el dispositivo no admite
Si el dispositivo no puede decodificar un vídeo, o solo puede reproducir su sonido, el visor MUST decirlo y ofrecer la descarga, sin dejar un reproductor vacío. En la app MUST ofrecer también abrirlo con otra app. El servidor MUST NOT recibir el contenido para convertirlo.

#### Scenario: Formato no admitido
- **WHEN** alicia abre un vídeo que su navegador no puede decodificar
- **THEN** ve la vista previa o el icono, un mensaje que lo explica y el botón «Descargar»

#### Scenario: Solo hay sonido
- **WHEN** el navegador carga un vídeo del que solo puede decodificar el audio
- **THEN** el visor avisa de que no puede mostrar la imagen y ofrece la descarga

### Requirement: Continuidad de la reproducción
Si el Service Worker ha olvidado el stream, el visor MUST registrarlo de nuevo y seguir en la misma posición y con la misma versión del archivo. MUST limitar los reintentos seguidos sin avance y, al agotarlos, mostrar el error. Las claves MUST NOT guardarse fuera de la memoria ni conservarse más tiempo que antes.

#### Scenario: Pausa larga
- **WHEN** alicia pausa un vídeo más de 10 minutos y pulsa reproducir
- **THEN** sigue desde el mismo punto sin volver a abrir el archivo

#### Scenario: Acceso revocado durante la pausa
- **WHEN** a beto le retiran el acceso mientras tiene un vídeo en pausa y pulsa reproducir
- **THEN** no recibe más contenido del servidor y ve un error, sin reintentos en bucle

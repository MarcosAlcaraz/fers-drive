## ADDED Requirements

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

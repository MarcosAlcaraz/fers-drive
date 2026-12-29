## MODIFIED Requirements

### Requirement: Paso a la web desde el explorador
Lo que no es nativo (compartir, detalles, papelera, versiones, aceptar lo recibido y ajustes de la cuenta) SHALL abrirse en la web, en el elemento o la vista correspondiente, sin recargar una página ya cargada. Atrás SHALL volver al explorador, o al visor si se fue desde él. Lo compartido hacia la app desde otras apps SHALL subirse en nativo si el explorador de esa cuenta está encendido y abierto; si no, SHALL mostrar la web.

#### Scenario: Vista previa
- **WHEN** el usuario elige «Ver en la web» en el visor
- **THEN** la web abre ese archivo en su vista previa y atrás vuelve al visor nativo

#### Scenario: Subida en curso
- **WHEN** la web está subiendo un archivo y el usuario va y vuelve entre el explorador y la web
- **THEN** la subida no se interrumpe

#### Scenario: Explorador sin abrir
- **WHEN** otra app comparte un archivo y el explorador pide la contraseña o está apagado
- **THEN** lo sube la web, como antes

## ADDED Requirements

### Requirement: Visor nativo
Tocar un archivo en el explorador SHALL abrirlo en un visor nativo a pantalla completa, con su nombre, las acciones de la lista y paso al anterior y al siguiente en el orden de esa lista. Atrás SHALL volver a la misma vista y posición. Girar la pantalla o recrear la actividad MUST NOT cerrarlo. Lo que no tenga vista previa SHALL mostrar una ficha con icono, tamaño y acciones. Sin conexión SHALL decirlo y abrir el archivo cuando vuelva.

#### Scenario: Recorrer una búsqueda
- **WHEN** el usuario abre el segundo resultado de una búsqueda y desliza
- **THEN** ve el tercero, y atrás lo devuelve a los resultados en el mismo sitio

#### Scenario: Archivo que desaparece
- **WHEN** el archivo que se ve va a la papelera o deja de estar compartido
- **THEN** el visor pasa al siguiente, o se cierra si no queda ninguno

### Requirement: Contenido comprobado en el visor
El visor MUST abrir el contenido por el mismo camino que las descargas: versión vigente, camino de claves, suelos y permisos. Ningún byte sin autenticar MUST llegar a un decodificador ni a la pantalla, y un archivo recortado MUST detectarse. La app MUST comprobar que la respuesta a un rango es ese rango. El contenido en claro MUST NOT escribirse en disco, registros ni estado guardado.

#### Scenario: Trozo alterado
- **WHEN** el servidor cambia un byte de una foto o de un trozo de vídeo
- **THEN** el visor avisa de que el archivo está dañado y no enseña ese contenido

#### Scenario: Rango que no es
- **WHEN** el servidor responde a un rango con otro, o con el archivo entero
- **THEN** la app lo rechaza

### Requirement: Cierre del visor
Al bloquearse la app, cambiar de cuenta o perderse la sesión, el visor MUST cerrarse, dejar de sonar y borrar sus claves y lo descifrado, aunque el servidor no conteste. Lo mismo MUST hacer con un archivo en cuanto sepa que ya no tiene permiso para verlo. La opción «Impedir capturas» MUST aplicarse también a la superficie del vídeo.

#### Scenario: Bloqueo durante un vídeo
- **WHEN** la app se bloquea mientras suena un vídeo
- **THEN** deja de sonar, y al desbloquear se ve la lista

#### Scenario: Dejan de compartirlo
- **WHEN** alguien deja de compartir un vídeo que se está viendo y la app sincroniza
- **THEN** el vídeo se para y se cierra, aunque aún tuviera segundos en el búfer

### Requirement: Decodificación aislada
Las imágenes y los PDF MUST decodificarse en un proceso sin permisos, distinto para cada archivo en Android 10 o posterior, que no recibe claves y muere al dejar de ver el archivo. La app MUST comprobar las medidas que devuelve antes de reservar memoria. Un fallo de ese proceso MUST NOT cerrar la app.

#### Scenario: Medidas que no se pidieron
- **WHEN** el proceso contesta con una imagen mayor de lo pedido
- **THEN** la app la rechaza sin reservar memoria para ella

### Requirement: Plazos del proceso que decodifica
La app MUST matar el proceso si la hace esperar más de 20 segundos, lea, conteste o anime; la espera a la red MUST NOT contar. En Android 8 y 9 MUST NOT mandarle un archivo sin que conste que murió el proceso del anterior. Cerrar el visor MUST NOT esperar a ese proceso.

#### Scenario: Archivo que cuelga el decodificador
- **WHEN** un PDF preparado no termina de pintarse
- **THEN** a los 20 segundos el visor lo dice y ofrece otras formas de abrirlo, y la app sigue funcionando

#### Scenario: Páginas que dejan de verse
- **WHEN** el usuario pasa deprisa por un PDF lento
- **THEN** las páginas que ya no se ven no hacen esperar a las que sí, salvo la que ya se estuviera pintando

### Requirement: Contenedores de vídeo y audio acotados
La app SHALL analizar solo los contenedores de los formatos que abre el visor. MUST limitar la memoria del búfer, de los índices y de cada muestra, y cortar los que no avancen. Un archivo que se pase MUST verse como no admitido, sin bloquear ni cerrar la app.

#### Scenario: Índice gigante
- **WHEN** un vídeo preparado declara un índice o una muestra de cientos de megabytes
- **THEN** el visor dice que no se puede reproducir y la app sigue funcionando

### Requirement: Fotos en el visor
El visor SHALL mostrar primero la vista previa cifrada y después el original, con su orientación y ampliación de hasta 8 veces, y las animaciones donde Android las decodifique. MUST aplicar los topes de la web (32 MiB, 50 megapíxeles, 30 000 px de lado) antes de reservar memoria. Si el original no se puede mostrar, SHALL quedarse en la vista previa y decirlo. Un SVG MUST NOT decodificarse nunca.

#### Scenario: Bomba de píxeles
- **WHEN** alguien comparte un PNG pequeño que declara 60 000 × 60 000
- **THEN** no se decodifica, y la ficha dice que es demasiado grande

### Requirement: Vídeo y audio nativos
El visor SHALL reproducir pidiendo solo los rangos necesarios, con pausa, posición y pantalla completa, y cumplir los requisitos de vídeo de `vistas-previas`. Tras un corte SHALL seguir en el mismo punto después de comprobar que el archivo aún se puede abrir. MUST ceder el audio a otras apps y pausar al salir de la pantalla.

#### Scenario: Saltar en un vídeo grande
- **WHEN** el usuario salta a la mitad de un vídeo de 2 GB
- **THEN** sigue desde ese punto sin bajar lo anterior

#### Scenario: Formato que el teléfono no admite
- **WHEN** el teléfono no puede decodificar el vídeo
- **THEN** el visor lo dice y ofrece descargarlo, abrirlo con otra app o verlo en la web

### Requirement: PDF en el visor
El visor SHALL pintar solo las páginas a la vista, con ampliación, de archivos de hasta 64 MiB. Si pide contraseña o está dañado, SHALL decirlo y ofrecer otra app o la web. Una página cuya lectura falló MUST NOT mostrarse como buena.

#### Scenario: PDF con contraseña
- **WHEN** el usuario abre un PDF protegido
- **THEN** ve que está protegido y puede abrirlo con otra app

### Requirement: Texto en el visor
El visor SHALL mostrar texto y código de hasta 1 MiB, con selección y copia, reconociendo UTF-8, UTF-16 y Windows-1252. El contenido MUST NOT interpretarse como HTML ni Markdown.

#### Scenario: HTML hostil
- **WHEN** el usuario abre un `.html` con un `<script>`
- **THEN** ve su código como texto

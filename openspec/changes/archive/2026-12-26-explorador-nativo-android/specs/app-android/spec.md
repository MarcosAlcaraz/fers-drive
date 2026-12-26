## ADDED Requirements

### Requirement: Explorador nativo opcional
La app SHALL ofrecer en Ajustes «Explorador nativo (en pruebas)», por dispositivo y desactivado por defecto. Desactivado, la app MUST comportarse como sin él: sin peticiones propias, sin abrir claves y con la web como única pantalla de archivos.

#### Scenario: Apagado
- **WHEN** el ajuste está desactivado y el usuario abre la app
- **THEN** ve la web de su cuenta, como antes, y la app no pide el árbol ni las claves

#### Scenario: Encendido
- **WHEN** el usuario lo activa con la sesión iniciada
- **THEN** «Mi unidad» se abre en la pantalla nativa

### Requirement: Desbloqueo nativo
Con sesión viva, el explorador SHALL abrir las claves guardadas en el teléfono. Si no las hay o no se abren, SHALL pedir la contraseña, derivarla en la app y comprobar la identidad antes de usarlas; MUST NOT enviar al servidor nada derivado de ella. MUST rechazar parámetros de derivación fuera de los límites.

#### Scenario: Cuenta que entró por la web
- **WHEN** el explorador se abre sin claves guardadas
- **THEN** pide la contraseña, abre la unidad y la próxima vez no la pide

#### Scenario: Claves públicas cambiadas
- **WHEN** el servidor sirve una clave pública que no corresponde a la privada
- **THEN** la app avisa de una posible manipulación y no abre nada

### Requirement: Claves y datos del explorador en memoria
Las claves y los datos descifrados del explorador MUST borrarse de la memoria al cerrar la sesión, caducar, cambiar por otra, quitar la cuenta o desactivar el explorador. Con el bloqueo de la app activo MUST NOT verse nada descifrado.

#### Scenario: Sesión caducada a mitad
- **WHEN** el servidor responde 401 con el explorador abierto
- **THEN** se borran las claves, la lista y las descargas en curso, y aparece el inicio de sesión

#### Scenario: Bloqueo durante una descarga
- **WHEN** la app se bloquea mientras prepara un archivo para «Abrir con»
- **THEN** la descarga termina, no se ve ningún nombre y el selector de apps aparece al desbloquear

#### Scenario: Sesión cerrada con un selector pendiente
- **WHEN** la sesión se cierra o cambia, o la cuenta se quita, antes de desbloquear
- **THEN** el selector no aparece y el archivo descifrado se borra

### Requirement: Árbol propio comprobado
El explorador SHALL sincronizar el árbol propio con el cursor de `/api/sync` y MUST tratar su contenido como no fiable. La raíz SHALL abrirse solo con la clave maestra y siendo la raíz propia; el resto, solo con la clave de su carpeta. MUST NOT reutilizar una clave o un nombre abiertos por otro camino de claves, y MUST acotar profundidad, ciclos, tamaños y número de elementos.

#### Scenario: Ciclo de carpetas
- **WHEN** el servidor sirve dos carpetas, cada una dentro de la otra
- **THEN** la app no se bloquea y las trata como no encontradas

#### Scenario: Nodo cambiado de carpeta sin volver a envolver
- **WHEN** el servidor cuelga un archivo de otra carpeta con el mismo sobre
- **THEN** su nombre no se muestra y sale «(no se puede descifrar)»

#### Scenario: Cursor que no avanza
- **WHEN** el servidor dice que hay más páginas sin avanzar el cursor, sin elementos o sin acabar nunca
- **THEN** la sincronización termina con un error y no se repite sin fin

### Requirement: Suelos de epoch en la app
La app MUST rechazar un nodo cuya epoch, o la de cualquiera de sus carpetas, sea menor que la del llavero o la mayor abierta en este teléfono, también si su clave está en caché. Las marcas del teléfono SHALL conservarse al cerrar la sesión y SHALL poder olvidarse desde Ajustes, con confirmación. Si el llavero falta tras haberlo visto, retrocede o no coincide, SHALL avisar.

#### Scenario: Epoch anterior
- **WHEN** el servidor vuelve a servir una carpeta con el sobre de antes de una rotación ya vista
- **THEN** ni ella ni su contenido se abren y la app avisa de la reversión

#### Scenario: Epoch inflada en la raíz
- **WHEN** el servidor declara una epoch mayor para la raíz, cuyo sobre no la autentica, y después la real
- **THEN** la unidad se sigue abriendo

### Requirement: Carpetas en la pantalla nativa
El explorador SHALL mostrar «Mi unidad» en lista o cuadrícula con los textos, iconos y orden de la web, ruta de navegación, orden por nombre, fecha o tamaño, y tirar para actualizar. SHALL distinguir cargando, vacío, sin conexión, carpeta no encontrada y nombre ilegible. Los objetivos táctiles MUST medir al menos 48 dp y tener nombre para el lector de pantalla. Descifrar y ordenar MUST ocurrir fuera del hilo principal.

#### Scenario: Sin red
- **WHEN** se actualiza sin conexión con la unidad ya cargada
- **THEN** la lista sigue visible con el aviso «No se puede conectar con el servidor.»

#### Scenario: Atrás
- **WHEN** el usuario pulsa atrás dentro de una carpeta
- **THEN** vuelve a la carpeta anterior, en la misma posición, y desde «Mi unidad» sale de la app

### Requirement: Descargar, abrir y enviar desde el explorador
La app SHALL descargar, abrir con otra app y enviar un archivo propio descifrándolo en streaming, con progreso y cancelación. Cada trozo MUST comprobarse antes de escribirse, y un fallo, una cancelación o el cierre de la sesión MUST borrar lo escrito. Un corte de red SHALL reanudarse desde el último byte.

#### Scenario: Corte de red
- **WHEN** la conexión se corta a mitad de una descarga y vuelve
- **THEN** la descarga continúa donde iba y el archivo queda completo

#### Scenario: Contenido alterado
- **WHEN** el servidor cambia un byte del archivo
- **THEN** la descarga falla y no queda ningún archivo

#### Scenario: Versión anterior como actual
- **WHEN** el servidor da como actual una versión que no es la del árbol, también después de sincronizar otra vez
- **THEN** la descarga falla con un aviso y se puede reintentar

### Requirement: Paso a la web desde el explorador
Lo que no es nativo (vista previa, subir, crear, compartir, detalles, papelera, compartido conmigo, búsqueda y ajustes de la cuenta) SHALL abrirse en la web, en el elemento o la vista correspondiente, sin recargar una página ya cargada. Atrás SHALL volver al explorador. Lo compartido hacia la app desde otras apps SHALL mostrar la web.

#### Scenario: Vista previa
- **WHEN** el usuario toca una foto en el explorador
- **THEN** la web la abre en la vista previa y atrás vuelve a la misma carpeta nativa

#### Scenario: Subida en curso
- **WHEN** la web está subiendo un archivo y el usuario va y vuelve entre el explorador y la web
- **THEN** la subida no se interrumpe

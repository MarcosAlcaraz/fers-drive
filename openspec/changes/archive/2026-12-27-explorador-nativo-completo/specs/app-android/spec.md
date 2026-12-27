## MODIFIED Requirements

### Requirement: Explorador nativo opcional
La app SHALL mostrar «Mi unidad» en el explorador nativo por defecto, con un ajuste por dispositivo para apagarlo. Quien lo hubiera apagado expresamente MUST conservarlo apagado. Apagado, la app MUST comportarse como sin él: sin peticiones propias, sin abrir claves, sin copia del árbol y con la web como única pantalla de archivos.

#### Scenario: Apagado
- **WHEN** el ajuste está desactivado y el usuario abre la app
- **THEN** ve la web de su cuenta y la app no pide el árbol ni las claves

#### Scenario: Encendido
- **WHEN** el usuario lo activa con la sesión iniciada
- **THEN** «Mi unidad» se abre en la pantalla nativa

#### Scenario: Actualización sin haber tocado el ajuste
- **WHEN** alguien que nunca cambió el ajuste actualiza la app con la sesión iniciada
- **THEN** «Mi unidad» se abre en la pantalla nativa

#### Scenario: Apagado antes de actualizar
- **WHEN** alguien que lo encendió y lo volvió a apagar actualiza la app
- **THEN** sigue viendo la web

### Requirement: Desbloqueo nativo
Con sesión viva, el explorador SHALL abrir las claves guardadas en el teléfono. Si no las hay o no se abren, SHALL pedir la contraseña, derivarla en la app y comprobar la identidad antes de usarlas; MUST NOT enviar al servidor nada derivado de ella. MUST rechazar parámetros de derivación fuera de los límites. La pantalla SHALL explicar por qué la pide y ofrecer seguir en la web.

#### Scenario: Cuenta que entró por la web
- **WHEN** el explorador se abre sin claves guardadas
- **THEN** pide la contraseña, abre la unidad y la próxima vez no la pide

#### Scenario: Claves públicas cambiadas
- **WHEN** el servidor sirve una clave pública que no corresponde a la privada
- **THEN** la app avisa de una posible manipulación y no abre nada

#### Scenario: Seguir en la web
- **WHEN** la app pide la contraseña tras actualizarse y el usuario elige seguir en la web
- **THEN** ve la web de siempre, sin volver a iniciar sesión, y la app no se lo vuelve a preguntar en esa cuenta

#### Scenario: Volver al explorador
- **WHEN** quien eligió seguir en la web abre el selector de cuentas
- **THEN** puede activar el explorador en esa cuenta; también al encender el ajuste

### Requirement: Claves y datos del explorador en memoria
Las claves y los datos descifrados del explorador MUST borrarse de la memoria, y la copia del árbol, las miniaturas y la actividad, del teléfono, al cerrar la sesión, caducar o quitar la cuenta; de la memoria, también al cambiar de sesión o apagar el explorador. Con el bloqueo de la app activo MUST NOT verse nada descifrado, tampoco en la notificación. Bloquear SHALL NOT cortar las transferencias; cerrar la sesión, que caduque o quitar la cuenta MUST cancelarlas y borrar el registro de subidas.

#### Scenario: Sesión caducada a mitad
- **WHEN** el servidor responde 401 con el explorador abierto
- **THEN** se borran las claves, la lista y las transferencias en curso, y aparece el inicio de sesión

#### Scenario: Bloqueo durante una descarga
- **WHEN** la app se bloquea mientras prepara un archivo para «Abrir con»
- **THEN** la descarga termina, no se ve ningún nombre y el selector de apps aparece al desbloquear

#### Scenario: Sesión cerrada con un selector pendiente
- **WHEN** la sesión se cierra o cambia, o la cuenta se quita, antes de desbloquear
- **THEN** el selector no aparece y el archivo descifrado se borra

### Requirement: Suelos de epoch en la app
La app MUST rechazar un nodo cuya epoch, o la de cualquiera de sus carpetas, o la del grant que lo abre, sea menor que la del llavero o la mayor abierta en este teléfono, también si su clave está en caché. Las marcas del teléfono SHALL conservarse al cerrar la sesión y SHALL poder olvidarse desde Ajustes, con confirmación. Si el llavero falta tras haberlo visto, retrocede o no coincide, SHALL avisar.

#### Scenario: Epoch anterior
- **WHEN** el servidor vuelve a servir una carpeta con el sobre de antes de una rotación ya vista
- **THEN** ni ella ni su contenido se abren y la app avisa de la reversión

#### Scenario: Epoch inflada en la raíz
- **WHEN** el servidor declara una epoch mayor para la raíz, cuyo sobre no la autentica, y después la real
- **THEN** la unidad se sigue abriendo

### Requirement: Carpetas en la pantalla nativa
El explorador SHALL mostrar «Mi unidad», Compartido conmigo, Recientes y Destacados en lista o cuadrícula con los textos, iconos y orden de la web, ruta de navegación, orden por nombre, fecha o tamaño, y tirar para actualizar. SHALL distinguir cargando, vacío, sin conexión, carpeta no encontrada y nombre ilegible. Los objetivos táctiles MUST medir al menos 48 dp y tener nombre para el lector de pantalla. Descifrar y ordenar MUST ocurrir fuera del hilo principal.

#### Scenario: Sin red
- **WHEN** se actualiza sin conexión con la unidad ya cargada
- **THEN** la lista sigue visible con el aviso «No se puede conectar con el servidor.»

#### Scenario: Atrás
- **WHEN** el usuario pulsa atrás dentro de una carpeta
- **THEN** vuelve a la carpeta anterior, en la misma posición, y desde «Mi unidad» sale de la app

### Requirement: Descargar, abrir y enviar desde el explorador
La app SHALL descargar, abrir con otra app y enviar un archivo propio o recibido descifrándolo en streaming, con progreso y cancelación. Cada trozo MUST comprobarse antes de escribirse, y un fallo, una cancelación o el cierre de la sesión MUST borrar lo escrito. Un corte de red SHALL reanudarse desde el último byte.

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
Lo que no es nativo (vista previa, compartir, detalles, papelera, versiones, aceptar lo recibido y ajustes de la cuenta) SHALL abrirse en la web, en el elemento o la vista correspondiente, sin recargar una página ya cargada. Atrás SHALL volver al explorador. Lo compartido hacia la app desde otras apps SHALL subirse en nativo si el explorador de esa cuenta está encendido y abierto; si no, SHALL mostrar la web.

#### Scenario: Vista previa
- **WHEN** el usuario toca una foto en el explorador
- **THEN** la web la abre en la vista previa y atrás vuelve a la misma carpeta nativa

#### Scenario: Subida en curso
- **WHEN** la web está subiendo un archivo y el usuario va y vuelve entre el explorador y la web
- **THEN** la subida no se interrumpe

#### Scenario: Explorador sin abrir
- **WHEN** otra app comparte un archivo y el explorador pide la contraseña o está apagado
- **THEN** lo sube la web, como antes

### Requirement: Escritura comprobada en la app
Antes de cada petición que escriba con la clave de una carpeta o un archivo, y en cada reintento, la app MUST comprobar su camino de claves hasta la raíz propia o hasta el grant recibido, que todo está aceptado, el permiso de editor, los suelos de epoch con el llavero al día y que no hay una rotación pendiente. Si algo falla MUST NOT cifrar nada. Las claves y los nonces MUST ser nuevos en cada creación. Lo que exija rotar claves SHALL rechazarse antes de cambiar nada y ofrecerse en la web.

#### Scenario: Carpeta revertida
- **WHEN** el servidor vuelve a servir la carpeta destino con una epoch anterior a su suelo
- **THEN** la app no envía nada cifrado para ella y avisa

#### Scenario: Mover quita acceso
- **WHEN** el usuario mueve un archivo fuera de una carpeta que compartió con alguien
- **THEN** no se mueve nada y la app ofrece hacerlo en la web, que actualiza las claves

#### Scenario: Compatibilidad con la web
- **WHEN** la app crea, renombra, mueve o sube algo
- **THEN** la web lo abre con el mismo formato, y al revés

### Requirement: Cambios en el explorador
El explorador SHALL crear carpetas, renombrar, mover con un selector propio, copiar, mandar a la papelera y destacar, de uno en uno o con selección múltiple. Mover y mandar a la papelera SHALL poder deshacerse. Ante una respuesta perdida MUST sincronizar y comprobar si el cambio ya ocurrió antes de repetirlo. Un lote que falla SHALL decir cuántos elementos completó y reintentar solo el resto.

#### Scenario: Respuesta perdida al crear
- **WHEN** el servidor crea la carpeta pero la respuesta no llega
- **THEN** queda una sola carpeta

#### Scenario: Copia interrumpida
- **WHEN** la conexión se corta a mitad de copiar una carpeta y el usuario pulsa «Reintentar»
- **THEN** la copia continúa en la misma carpeta sin repetir lo ya copiado

#### Scenario: Deshacer con la carpeta borrada
- **WHEN** el usuario deshace un envío a la papelera y la carpeta del elemento también está en ella
- **THEN** el elemento vuelve a «Mi unidad»

### Requirement: Copias y movimientos con lo vigente
Justo antes de cada movimiento la app MUST sincronizar el árbol, el llavero y las rotaciones pendientes. Tras cada uno SHALL mirar si el servidor marcó una rotación y avisar, también si el lote falla; si no puede, SHALL decirlo y repetirlo. Al copiar MUST indicar la versión cuya clave envolvió, y MUST NOT dar por buena una copia que esa clave no abre. Lo que ya no existe MUST NOT contarse como enviado a la papelera ni ofrecer «Deshacer». Una carpeta MUST NOT copiarse dentro de sí misma.

#### Scenario: El original cambia al copiar
- **WHEN** otro dispositivo sube una versión nueva justo antes de la copia
- **THEN** la app sincroniza y copia la versión nueva con su clave

#### Scenario: Servidor anterior
- **WHEN** el servidor no reconoce la versión de origen en la petición de copia
- **THEN** no se copia nada y la app ofrece hacerlo en la web

#### Scenario: Compartido durante un lote
- **WHEN** la carpeta de origen se comparte después de mover el primero de dos archivos
- **THEN** el segundo no se mueve

#### Scenario: Copiar dentro de sí misma
- **WHEN** el destino de la copia es la propia carpeta o algo que contiene
- **THEN** no se crea nada

## ADDED Requirements

### Requirement: Compartido conmigo en la app
El explorador SHALL mostrar lo recibido de los dueños cuyas claves coinciden con las fijadas en el llavero, y MUST NOT pedir ni abrir nada de un dueño sin aceptar o con claves cambiadas: SHALL avisar y ofrecer la web. La clave MUST salir del grant firmado más cercano. Un nodo recibido MUST NOT sustituir a uno propio ni colgar de otro grant. Lo recibido SHALL acotarse sin afectar a lo propio ni a lo demás recibido. Un grant que cambia MUST dejar de valer en el acto.

#### Scenario: Dueño sin aceptar
- **WHEN** alguien nuevo comparte una carpeta
- **THEN** la app avisa de que hay algo por aceptar en la web y no pide ni abre su contenido

#### Scenario: Claves del dueño cambiadas
- **WHEN** el servidor sirve otras claves para un dueño ya fijado
- **THEN** lo suyo deja de verse y la app lo dice

#### Scenario: Llavero que no es de fiar
- **WHEN** el llavero retrocede o no se puede descifrar
- **THEN** no se abre nada recibido y lo propio se sigue leyendo

#### Scenario: Demasiado contenido recibido
- **WHEN** lo recibido no cabe en los topes del teléfono
- **THEN** se queda fuera el grant más grande, con un aviso que lo ofrece en la web, y siguen «Mi unidad» y los demás

#### Scenario: Grant cambiado que no se puede bajar
- **WHEN** cambian el rol, la epoch o la clave de un grant y falla la descarga de su contenido
- **THEN** lo suyo se muestra como no disponible, con «Reintentar», y no se lee ni se escribe con lo anterior

#### Scenario: Grants solapados
- **WHEN** varios grants incluyen los mismos elementos
- **THEN** cada elemento cuenta una vez en los topes

### Requirement: Cambios en lo recibido
Con permiso de editor, el explorador SHALL crear, renombrar, copiar y subir dentro de lo recibido, y mover o mandar a la papelera lo que esté dentro de una raíz con ese permiso. Mover MUST quedarse dentro de la misma raíz y del mismo dueño. Todo lo legible SHALL poder copiarse a «Mi unidad», con claves nuevas. Sin permiso, la acción MUST NOT ofrecerse ni enviarse. Antes de escribir MUST pedirse el grant y la cadena vigentes.

#### Scenario: Solo lectura
- **WHEN** el grant es de lectura
- **THEN** no aparecen renombrar, mover, subir ni papelera, y sí descargar y copiar a «Mi unidad»

#### Scenario: Mover fuera de la raíz
- **WHEN** se intenta mover algo recibido a «Mi unidad» o a otra raíz recibida
- **THEN** no se envía nada

#### Scenario: Claves rotadas antes de escribir
- **WHEN** el dueño rota la carpeta después de que la app bajara su árbol
- **THEN** no sale ninguna petición con la clave anterior; la app se actualiza y escribe con la vigente

#### Scenario: Claves rotadas durante una subida
- **WHEN** la carpeta rota mientras se sube un archivo
- **THEN** la subida no se completa y empieza de nuevo con claves nuevas

#### Scenario: Sin respuesta sobre el grant
- **WHEN** no se puede pedir el grant o la cadena vigentes
- **THEN** no se escribe nada en esa raíz

### Requirement: Búsqueda en la app
El explorador SHALL buscar por nombre en el teléfono, sin acentos ni mayúsculas, con todas las palabras y los filtros de tipo, propietario, fecha y ubicación de la web. La consulta y los resultados MUST NOT salir del teléfono, ni deducirse de peticiones de tamaños o miniaturas. Con las claves abiertas solo SHALL mostrar nombres recién descifrados. MUST NOT bloquear la pantalla.

#### Scenario: Palabras en otro orden
- **WHEN** el usuario busca «MENU cancion» y existe «Canción del menú.txt»
- **THEN** aparece con su ruta y el servidor no recibe ninguna petición por ello

#### Scenario: Muchos resultados
- **WHEN** coinciden más de 2000 elementos
- **THEN** se muestran los 2000 mejores y se dice cuántos hay

### Requirement: Recientes y destacados en la app
«Recientes» SHALL ordenar los archivos por su última actividad en este teléfono o, si son propios, su fecha, agrupados en hoy, esta semana, este mes y antes. «Destacados» SHALL mostrar lo destacado propio y recibido fuera de la papelera. La actividad MUST guardarse cifrada, con un máximo de 500 entradas, también la anterior a la primera sincronización.

#### Scenario: Abrir un archivo antiguo
- **WHEN** el usuario descarga un archivo de hace un año
- **THEN** aparece en «Hoy» dentro de Recientes, también tras reiniciar la app

### Requirement: Miniaturas en la app
El explorador SHALL mostrar la miniatura cifrada de la versión vigente. Antes de decodificarla MUST comprobar su clave, tamaño, relleno, estructura completa y dimensiones, también las que declare el decodificador. En disco MUST guardarse solo cifrada, con un tope. Al subir una foto SHALL generar miniatura y vista previa sin metadatos y con memoria acotada; si no puede, la subida SHALL terminar igual y la web la genera.

#### Scenario: Miniatura hostil
- **WHEN** quien subió el archivo pone como miniatura una imagen de 30000 píxeles, un SVG o la de otra versión
- **THEN** se ve el icono del tipo de archivo y nada se decodifica

#### Scenario: Lienzo que no cuadra
- **WHEN** un WebP declara un lienzo pequeño y contiene una imagen de otra medida
- **THEN** se ve el icono y nada se decodifica

#### Scenario: Foto que no se puede decodificar
- **WHEN** se sube una foto dañada
- **THEN** la subida termina bien, sin miniatura

### Requirement: Copia cifrada del árbol
La app SHALL guardar en el teléfono una copia cifrada de lo sincronizado, sin claves de la cuenta, ligada a cuenta, servidor y sesión, y SHALL mostrarla al abrir y sin conexión, solo para consultar. Una copia antigua, dañada o repuesta MUST NOT bajar suelos ni marcas ni permitir escribir antes de sincronizar. MUST borrarse al cerrar la sesión, si el servidor la rechaza, al quitar la cuenta o al apagar el explorador, y si la app muere antes, al arrancar.

#### Scenario: Sin conexión
- **WHEN** el usuario abre la app sin red tras haberla usado
- **THEN** navega por sus carpetas y busca, con un aviso, y no puede cambiar ni subir nada

#### Scenario: Copia antigua repuesta
- **WHEN** alguien repone una copia de antes de una rotación ya vista
- **THEN** la carpeta rotada no se abre con su epoch anterior y la sincronización la pone al día

#### Scenario: Nombres bajo una carpeta revertida
- **WHEN** la copia repuesta guarda nombres de elementos que cuelgan de esa carpeta o de un grant anterior
- **THEN** no aparecen en la búsqueda, Recientes, Destacados ni carpetas hasta sincronizar

#### Scenario: Otra sesión
- **WHEN** la cuenta inicia otra sesión en el teléfono
- **THEN** la copia anterior no se abre

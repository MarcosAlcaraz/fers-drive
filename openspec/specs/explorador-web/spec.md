# explorador-web Specification

## Purpose

Explorador de archivos de la web al estilo de Google Drive con identidad propia: distribución (barra superior, lateral y zona principal), lista y cuadrícula virtualizadas, selección, menú contextual, arrastrar y soltar, vistas, atajos, detalles y vista previa básica, accesible, responsive y en es/en, con nombres y contenido descifrados solo en el navegador.

## Requirements

### Requirement: Distribución estilo Drive
La web SHALL mostrar al usuario con sesión una barra superior (marca de la instancia, buscador en las vistas del explorador y menú de la cuenta), una barra lateral (botón «Nuevo», vistas Mi unidad, Recientes, Destacados, Compartido conmigo y Papelera, uso de almacenamiento) y una zona principal con migas de pan, conmutador lista/cuadrícula y panel de detalles.

#### Scenario: Explorador vacío al entrar
- **WHEN** un usuario nuevo entra
- **THEN** ve «Mi unidad» (nombre de la raíz descifrado) con un estado vacío ilustrado, la barra lateral con sus vistas y el uso de almacenamiento

### Requirement: Identidad propia
El explorador SHALL usar el color, nombre y logo configurados de la instancia y MUST NOT usar marca, logos, iconos ni recursos de Google (iconos de licencia abierta y SVG propios). Los créditos de Fer's Drive MUST seguir visibles.

#### Scenario: Marca de la instancia
- **WHEN** la instancia tiene otro nombre y color
- **THEN** la barra superior, el botón activo y los acentos usan ese nombre y color y los créditos siguen en el pie

### Requirement: Menú de la cuenta
El menú de la cuenta SHALL ofrecer ajustes, idioma, tema y cerrar sesión, y Administración solo al admin. Sin sesión, idioma y tema MUST seguir visibles en la barra superior.

#### Scenario: Admin y usuario
- **WHEN** el admin abre el menú de la cuenta
- **THEN** ve Ajustes, Administración, idioma, tema y cerrar sesión; un usuario normal no ve Administración

#### Scenario: Cambio de idioma
- **WHEN** el usuario elige inglés en el menú de la cuenta
- **THEN** la interfaz del explorador (vistas, columnas, menús, avisos) pasa a inglés

### Requirement: Lista y cuadrícula
La zona principal SHALL listar los elementos con carpetas siempre antes que archivos, en lista (columnas nombre, propietario, modificado y tamaño) o en cuadrícula (secciones Carpetas y Archivos), ordenando por nombre (natural, sin distinguir mayúsculas ni acentos), modificado o tamaño, en ambos sentidos. Diseño y orden MUST recordarse en el navegador.

#### Scenario: Orden por nombre
- **WHEN** la carpeta tiene «Proyectos», «Fotos» y archivos
- **THEN** aparecen «Fotos», «Proyectos» y después los archivos por nombre; al pulsar la columna Nombre se invierte el orden con las carpetas primero

#### Scenario: Cuadrícula persistente
- **WHEN** el usuario cambia a cuadrícula y recarga
- **THEN** sigue en cuadrícula con las secciones Carpetas y Archivos

### Requirement: Iconos por tipo
Cada elemento SHALL mostrar un icono según su tipo (carpeta, imagen, vídeo, audio, PDF, documento, hoja, presentación, comprimido, código, texto o genérico) deducido en el navegador del nombre o del mime descifrados.

#### Scenario: Tipos
- **WHEN** la carpeta contiene `informe.pdf`, `datos.csv` y `pixel.png`
- **THEN** cada uno muestra el icono de PDF, hoja de cálculo e imagen respectivamente

### Requirement: Selección
El explorador SHALL permitir seleccionar con clic, Ctrl/Cmd+clic (añadir o quitar), Mayús+clic (rango desde el ancla), rectángulo con el ratón sobre el fondo, Ctrl/Cmd+A y, en pantallas táctiles, toque largo. Lo que deja de verse MUST salir de la selección.

#### Scenario: Selección múltiple
- **WHEN** el usuario hace clic en un archivo y Ctrl+clic en otro
- **THEN** la barra de acciones indica «2 seleccionados»

#### Scenario: Rango y rectángulo
- **WHEN** el usuario hace clic en el primer elemento y Mayús+clic en el cuarto, o arrastra un rectángulo desde el fondo sobre las filas
- **THEN** quedan seleccionados los elementos del rango o los que toca el rectángulo

### Requirement: Barra de acciones
Con elementos seleccionados SHALL mostrarse una barra con el número de elementos y las acciones descargar, compartir (deshabilitada hasta el change 10), mover, copiar, renombrar (solo con uno), destacar, papelera y detalles; en la papelera, restaurar y eliminar definitivamente.

#### Scenario: Acciones en la papelera
- **WHEN** el usuario selecciona un elemento en la Papelera
- **THEN** la barra ofrece restaurar, eliminar definitivamente y detalles

### Requirement: Menú contextual
Clic derecho, el botón «⋮» o Mayús+F10 SHALL abrir un menú (`role=menu`, navegable con flechas, Intro y Esc) con las acciones del elemento o de la selección; sobre el fondo, carpeta nueva y subir. La barra de selección SHALL ofrecer «Más acciones» con el menú completo.

#### Scenario: Menú sobre una selección
- **WHEN** el usuario hace clic derecho sobre un elemento que ya forma parte de una selección de dos
- **THEN** la selección se conserva y el menú actúa sobre ambos

### Requirement: Diálogos
Renombrar SHALL abrir un diálogo con el nombre sin la extensión seleccionado; «Mover a» SHALL ofrecer un navegador de carpetas que no permite entrar en los elementos movidos; eliminar definitivamente y vaciar la papelera MUST pedir confirmación; los nombres «.», «..» o con «/» MUST rechazarse.

#### Scenario: Renombrar
- **WHEN** el usuario elige Renombrar sobre «notas.txt» y escribe «apuntes»
- **THEN** el diálogo tenía seleccionado «notas» y el archivo pasa a llamarse «apuntes.txt»

#### Scenario: Mover a
- **WHEN** el usuario elige «Mover a…», entra en «Fotos» y pulsa «Mover aquí»
- **THEN** el archivo se mueve a «Fotos» y un aviso ofrece deshacer

### Requirement: Arrastrar para mover
Los elementos SHALL poder arrastrarse a una carpeta de la lista, a una miga de pan, a «Mi unidad» o a «Papelera». Una carpeta MUST NOT poder soltarse dentro de sí misma ni de su subárbol.

#### Scenario: Mover varios arrastrando
- **WHEN** el usuario selecciona dos archivos y los arrastra sobre una carpeta
- **THEN** ambos se mueven (NK re-envuelta en el worker), desaparecen de la vista y un aviso ofrece «Deshacer»

#### Scenario: Soltar en una miga
- **WHEN** el usuario arrastra un archivo de una subcarpeta a la miga «Mi unidad»
- **THEN** el archivo pasa a la raíz

### Requirement: Arrastrar para subir
Arrastrar archivos o carpetas del sistema sobre la zona principal SHALL mostrar una capa de destino y subirlos con el motor cifrado del change 05 a la carpeta actual o a la carpeta sobre la que se suelten.

#### Scenario: Subir arrastrando
- **WHEN** el usuario suelta tres archivos del sistema sobre la lista
- **THEN** aparece la capa de destino, la bandeja muestra el progreso y los archivos aparecen en la carpeta

### Requirement: Deshacer
Mover a la papelera y mover SHALL mostrar un aviso anunciado (`aria-live`) con «Deshacer», que restaura los elementos o los devuelve a su carpeta de origen.

#### Scenario: Papelera con deshacer
- **WHEN** el usuario pulsa Supr sobre un archivo y luego «Deshacer»
- **THEN** el archivo vuelve a la carpeta

### Requirement: Vistas y rutas
- Recientes SHALL listar la actividad reciente en Hoy, Esta semana, Este mes y Antes.
- Destacados SHALL listar los destacados fuera de la papelera, también los compartidos.
- Compartido conmigo SHALL listar los grants recibidos de nivel superior, con su propietario, y avisar de los bloqueados.
- La búsqueda SHALL vivir en `/search`.

Cada vista y carpeta MUST tener URL propia y funcionar con atrás/adelante. Una carpeta compartida MUST mostrar «Compartido conmigo» al principio de las migas.
#### Scenario: Destacados
- **WHEN** el usuario destaca un archivo y abre Destacados
- **THEN** solo aparece ese archivo

#### Scenario: Destacados con un compartido
- **WHEN** alicia destaca la carpeta que le compartió beto y un archivo propio
- **THEN** Destacados muestra ambos

#### Scenario: Carpeta inexistente
- **WHEN** el usuario abre `/folders/<id>` de una carpeta que no existe, está en la papelera o ya no tiene compartida
- **THEN** ve «Carpeta no encontrada» con un enlace a Mi unidad

#### Scenario: Compartido conmigo
- **WHEN** alicia comparte «Proyecto» con beto y beto abre «Compartido conmigo»
- **THEN** ve «Proyecto» con «alicia» como propietaria, lo abre y descarga sus archivos descifrados en su navegador

### Requirement: Papelera
La vista Papelera SHALL listar los elementos puestos en ella con restaurar, eliminar definitivamente y vaciar papelera, ambas con confirmación.

#### Scenario: Vaciar la papelera
- **WHEN** el usuario pulsa «Vaciar papelera» con dos elementos y confirma
- **THEN** ambos se eliminan definitivamente y la papelera muestra su estado vacío

### Requirement: Atajos de teclado
El explorador SHALL responder a flechas (con Mayús amplía, con Ctrl mueve el foco), Inicio/Fin, Espacio, Intro, Alt+↑, Ctrl/Cmd+A, Esc, F2, Supr, Mayús+F10, Mayús+N, `/` y `?` (diálogo de ayuda). Los atajos MUST NOT actuar mientras se escribe en un campo o con un diálogo, menú o vista previa abiertos.

#### Scenario: Navegar y abrir con el teclado
- **WHEN** el usuario pulsa Inicio e Intro sobre una carpeta y luego Alt+↑
- **THEN** entra en la carpeta y vuelve a la superior

#### Scenario: Buscar
- **WHEN** el usuario pulsa `/` y escribe parte de un nombre
- **THEN** el foco está en el buscador y aparecen sugerencias de todo Mi unidad y Compartido conmigo (sin distinguir mayúsculas ni acentos); Esc cierra las sugerencias y una segunda vez vacía el campo

### Requirement: Panel de detalles
El panel de detalles SHALL mostrar tipo, tamaño exacto (de `enc_vmeta`), espacio cifrado usado, mime, ubicación, propietario, fechas, destacado y las versiones existentes, todo descifrado en el navegador.

#### Scenario: Detalles de un archivo
- **WHEN** el usuario selecciona un archivo de texto y abre los detalles
- **THEN** ve tipo «Texto», su tamaño, la ubicación y sus versiones

### Requirement: Vista previa básica
Doble clic o Intro sobre un archivo SHALL abrir una vista previa: imágenes (≤ 32 MB) y texto (≤ 1 MB) descifrados en el worker, audio y vídeo con el streaming del change 05, y para el resto icono y descarga. El contenido MUST NOT interpretarse como HTML: imágenes (incluido SVG) solo como `<img>` desde un blob y texto como texto.

#### Scenario: Texto e imagen
- **WHEN** el usuario abre un `.txt` y avanza con → hasta un `.png`
- **THEN** ve el texto descifrado y después la imagen cargada desde un blob

#### Scenario: SVG o HTML maliciosos
- **WHEN** el usuario abre la vista previa de un SVG con scripts o de un archivo `.html`
- **THEN** el SVG se muestra como imagen sin ejecutar scripts y el HTML como texto plano

### Requirement: Accesibilidad
La lista SHALL ser un `listbox` multiselección con `aria-activedescendant`, foco visible y descripción de cada elemento; avisos y progreso de subidas MUST anunciarse con `aria-live`; los colores MUST cumplir contraste AA en claro y oscuro; no MUST haber violaciones de CSP ni de Trusted Types.

#### Scenario: Sin violaciones de CSP
- **WHEN** se recorren los flujos del explorador en el navegador
- **THEN** la consola no registra violaciones de CSP ni de Trusted Types

### Requirement: Responsive
En pantallas estrechas la barra lateral SHALL ser un cajón, la barra de acciones MUST ir abajo, el panel de detalles MUST ocupar la pantalla, «Nuevo» SHALL ser un botón flotante apartado de la bandeja de subidas y los diálogos SHALL ser hojas inferiores que caben con el teclado abierto, respetando las áreas seguras (`viewport-fit=cover`).

#### Scenario: Móvil
- **WHEN** el usuario usa un viewport de 390 px, abre el menú y elige una vista, y luego selecciona un archivo
- **THEN** el cajón se abre y se cierra al navegar, y la barra de acciones aparece en la parte inferior

#### Scenario: «Nuevo» flotante
- **WHEN** el usuario toca el botón flotante «Nuevo» en el teléfono
- **THEN** se abre el menú de carpeta nueva, subir archivo y subir carpeta; con la bandeja de subidas desplegada el botón se oculta y, plegada, queda por encima

### Requirement: Rendimiento con miles de elementos
La lista y la cuadrícula SHALL estar virtualizadas y los nombres y metadatos descifrados MUST guardarse en caché por sobre, de modo que volver a pintar no vuelva a descifrar; los tamaños exactos MUST pedirse solo para los archivos visibles y con concurrencia limitada.

#### Scenario: Carpeta grande
- **WHEN** una carpeta tiene miles de elementos
- **THEN** solo se pintan las filas visibles

### Requirement: Diálogo Compartir
El menú contextual y la barra de acciones SHALL ofrecer «Compartir» para un único elemento propio. El diálogo permite:
- buscar por nombre de usuario exacto;
- ver la huella y su estado;
- elegir el rol;
- ver a las personas con acceso: directas (rol editable, quitar) y heredadas.

Quitar a alguien MUST rotar las claves mostrando el progreso, avisar si queda una rotación pendiente y explicar que lo ya descargado no se puede revocar.
#### Scenario: Compartir y quitar
- **WHEN** alicia comparte «Proyecto» con beto y luego le quita el acceso
- **THEN** beto aparece en la lista con su rol, desaparece al quitarlo y un aviso confirma que las claves se actualizaron

### Requirement: Acciones según el rol
La web SHALL mostrar solo las acciones permitidas; el servidor sigue siendo quien decide.
- Lector: abrir, descargar, destacar, detalles y «Copiar a Mi unidad».
- Editor: además crear, subir, renombrar y restaurar versiones.
- Mover y papelera: solo con permiso de estructura.
- Compartir y eliminar versiones: solo el propietario.

En una carpeta de solo lectura no se crea ni se suelta nada.

#### Scenario: Carpeta de solo lectura
- **WHEN** beto (lector) está dentro de una carpeta compartida
- **THEN** «Nuevo» no ofrece crear ni subir allí y soltar archivos no hace nada

### Requirement: Indicadores de compartido en la web
Las carpetas y archivos propios compartidos MUST mostrar un indicador en la lista. Los detalles MUST mostrar el propietario y el acceso.
#### Scenario: Lector
- **WHEN** beto (lector) abre el menú de un archivo compartido
- **THEN** ve «Descargar» pero no «Renombrar», «Mover a la papelera» ni «Compartir»

#### Scenario: Indicador
- **WHEN** alicia comparte una carpeta
- **THEN** la lista muestra el icono de compartido en esa carpeta y los detalles dicen «Compartido con otras personas»

### Requirement: Rotaciones pendientes al cargar
Al cargar el explorador, la web SHALL retomar las rotaciones pendientes del usuario y avisar al terminar, o del error si fallan.

#### Scenario: Retomar
- **WHEN** alicia vuelve a abrir Fer's Drive con una rotación pendiente
- **THEN** la web la completa y muestra «Claves de 1 carpeta actualizadas»

### Requirement: Recientes con actividad local
Recientes SHALL incluir los archivos fuera de la papelera que el usuario modificó o subió y los que abrió (vista previa o descarga) o subió en este dispositivo, también los compartidos con él, ordenados por la fecha más reciente de esas acciones. Lo abierto MUST registrarse solo en el dispositivo, cifrado con K_local, sin enviar nada al servidor.

#### Scenario: Recientes con un compartido abierto
- **WHEN** alicia abre en vista previa un archivo de una carpeta compartida con ella
- **THEN** aparece en Recientes bajo «Hoy», junto a lo que ella subió; lo de la papelera no

### Requirement: Pulsación larga
En táctil, la pulsación larga sobre un elemento sin selección SHALL seleccionarlo y abrir su menú anclado al elemento, una sola vez aunque el navegador también lance `contextmenu`; con selección SHALL añadirlo o quitarlo. Soltar el dedo MUST NOT elegir ninguna opción, aunque el menú no quepa junto al elemento y quede bajo el dedo; el toque siguiente SHALL funcionar con normalidad. «⋮» en táctil MUST NOT entrar en modo selección.

#### Scenario: Pulsación larga
- **WHEN** el usuario mantiene el dedo sobre un archivo sin nada seleccionado y lo suelta
- **THEN** el archivo queda seleccionado, el menú está abierto sin haber elegido ninguna opción, y tocar otro elemento lo añade a la selección

#### Scenario: Menú bajo el dedo en una pantalla baja
- **WHEN** en un teléfono de 320×658 el menú de la pulsación larga queda bajo el dedo, el usuario lo suelta y después toca «Mover a…»
- **THEN** al soltar el menú sigue abierto y no se abre ningún diálogo, y el toque posterior abre «Mover a…»

### Requirement: Pantallas táctiles
En táctil los objetivos MUST medir al menos 44 px y los campos de texto MUST usar letra de 16 px o más. Ninguna pantalla (alta, sesión, recuperar, explorador, vista previa, búsqueda, detalles, compartir, páginas públicas, papelera, ajustes, administración, acerca de, primeros pasos) MUST desplazarse en horizontal a 360 o 412 px, en vertical u horizontal.

#### Scenario: Teléfono táctil
- **WHEN** se recorren las pantallas en un teléfono táctil de 412×915 y 360×800 y en horizontal
- **THEN** no hay desplazamiento horizontal, los botones visibles miden al menos 44 px, ningún campo usa letra de menos de 16 px y no hay violaciones de CSP ni de Trusted Types

### Requirement: Objetivo del panel de detalles
Abierto desde el menú de un elemento («⋮», menú contextual o pulsación larga), el panel de detalles MUST mostrar ese elemento aunque no haya quedado seleccionado. Desde «Más acciones» de la barra de selección MUST mostrar la selección. Desde el botón de detalles de la barra MUST mostrar la selección o, sin selección, la carpeta actual. Si después cambia la selección o la carpeta, el objetivo fijado MUST descartarse y el panel SHALL seguir a la selección o a la carpeta actual.

#### Scenario: Detalles desde «⋮» en táctil
- **WHEN** en un teléfono el usuario toca «⋮» de un archivo sin nada seleccionado y elige «Detalles»
- **THEN** el panel muestra el nombre, el tipo y el tamaño de ese archivo, no los de la carpeta actual

#### Scenario: Detalles tras la pulsación larga o desde la barra de selección
- **WHEN** el usuario selecciona un archivo con una pulsación larga y elige «Detalles» en el menú o en «Más acciones» de la barra de selección
- **THEN** el panel muestra ese archivo

#### Scenario: Detalles sin selección
- **WHEN** no hay nada seleccionado y el usuario pulsa el botón de detalles de la barra
- **THEN** el panel muestra la carpeta actual

#### Scenario: Cambiar de carpeta o de selección con el panel abierto
- **WHEN** sin nada seleccionado el usuario abre «Detalles» desde «⋮» de un archivo y, con el panel abierto, entra en otra carpeta, o selecciona otro elemento y quita la selección
- **THEN** el panel muestra la carpeta en la que está (o el elemento seleccionado mientras lo esté), nunca de nuevo el archivo de antes

### Requirement: Anchos de teléfono reales
El explorador MUST caber sin desplazamiento horizontal en teléfonos de 320 a 430 px de ancho, también con nombres largos sin espacios. El ancho se MUST medir contra el del dispositivo y no contra el viewport de diseño, que el navegador del móvil ensancha hasta el contenido más ancho.

#### Scenario: Nombres largos en anchos reales
- **WHEN** «Mi unidad» tiene muchos elementos de nombre largo y se ve a 320, 360, 375, 384, 390, 393, 412 y 430 px en lista y cuadrícula, con la bandeja de subidas desplegada, la barra de selección, el cajón, el menú de la cuenta, la búsqueda y una ruta de varios niveles, en español y en inglés
- **THEN** ni la página ni ningún contenedor se desplazan en horizontal y el ancho de la página es el del dispositivo

### Requirement: Enlace a un elemento de una carpeta
La web SHALL entender en la URL de una carpeta el fragmento `#item=<id>`, que selecciona el elemento y, si es un archivo, abre su vista previa, y `#select=<id>`, que solo lo selecciona. Un id que no esté en esa carpeta MUST ignorarse. Cambiar de página, también con «atrás», SHALL cerrar la vista previa abierta; sustituir la entrada actual del historial (los filtros de la búsqueda) MUST NOT cerrarla.

#### Scenario: Archivo
- **WHEN** se abre `/folders/<carpeta>#item=<archivo>`
- **THEN** la carpeta se muestra con la vista previa del archivo abierta

#### Scenario: Elemento de otra carpeta
- **WHEN** el id no está en la carpeta
- **THEN** la carpeta se muestra sin nada seleccionado

#### Scenario: Atrás con la vista previa abierta
- **WHEN** hay una vista previa abierta y se vuelve atrás o se abre otro enlace
- **THEN** esa vista previa se cierra

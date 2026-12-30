# app-android Specification

## Purpose

Cliente Android de Fer's Drive: capa nativa fina que abre la web de cada servidor en un WebView con un perfil aislado por cuenta, varias cuentas con cambio instantáneo, navegación confinada, puente nativo (guardar, compartir hacia la app, notificación de subida), bloqueo de acceso, aviso de versiones y firma fuera del repositorio.

## Requirements

### Requirement: Añadir un servidor
La app SHALL aceptar solo orígenes HTTPS: MUST normalizar lo que escribe el usuario (sin esquema se asume `https://`; host en minúsculas y ASCII; sin ruta, usuario, contraseña ni puerto 443) y MUST rechazar `http://` y otros esquemas. Antes de añadir la cuenta MUST comprobar `GET <origen>/api/health` y exigir `{status:'ok', version}` sin seguir redirecciones, y SHALL mostrar la versión y avisar si es anterior a la mínima de la app.

#### Scenario: Dirección sin esquema
- **WHEN** el usuario escribe `Drive.Example.com`
- **THEN** la app comprueba `https://drive.example.com/api/health` y, si responde `{status:'ok', version:'0.1.0'}`, muestra la versión y permite añadir la cuenta

#### Scenario: HTTP o puerta de acceso
- **WHEN** el usuario escribe `http://drive.example.com` o el servidor responde con una redirección
- **THEN** la app no añade la cuenta y explica el motivo

### Requirement: Cuentas aisladas sin secretos
La app MUST guardar por cuenta solo id, origen, nombre visible, último estado de sesión, fechas y sus claves envueltas; MUST NOT guardar contraseñas, claves sin envolver ni cookies fuera del perfil de WebView. Cada cuenta SHALL usar un perfil de WebView propio si el WebView admite perfiles: cookies, localStorage e IndexedDB de una cuenta MUST NOT ser visibles desde otra, también en el mismo servidor. Quitar una cuenta MUST pedir confirmación y borrar su perfil y sus claves.

#### Scenario: Dos cuentas en el mismo servidor
- **WHEN** el usuario inicia sesión como `ana` en una cuenta y como `luis` en otra del mismo servidor
- **THEN** cambiar entre ellas no cierra ninguna sesión y cada una ve solo sus archivos

#### Scenario: Quitar una cuenta
- **WHEN** el usuario confirma quitar una cuenta
- **THEN** su WebView se destruye, su perfil y sus claves se borran y la cuenta desaparece de la lista; los archivos siguen en el servidor

#### Scenario: WebView sin perfiles
- **WHEN** el WebView del sistema no admite perfiles
- **THEN** la app usa un perfil compartido, explica que las cuentas del mismo servidor requieren cerrar sesión para cambiar y propone actualizar Android System WebView

### Requirement: Cambio instantáneo de cuenta
La app SHALL mantener vivos como mucho 3 WebViews (LRU) y cambiar de cuenta sin recargar las que sigan vivas, desde un selector nativo con «+ Añadir cuenta» o cuando la web envía `accounts.open`. MUST NOT expulsar la cuenta activa ni una con una subida en curso.

#### Scenario: Cuarta cuenta
- **WHEN** hay 3 WebViews vivos y el usuario abre una cuarta cuenta
- **THEN** se destruye el WebView menos usado que no sea el activo ni tenga una subida en curso, y su sesión se recupera desde su perfil al volver

### Requirement: Navegación confinada
El WebView de una cuenta MUST permitir en el nivel superior solo el origen de la cuenta; el origen dedicado de Turnstile y `https://challenges.cloudflare.com` MUST cargarse solo en iframes. Cualquier otra navegación de nivel superior http(s) o mailto SHALL abrirse en el navegador del sistema y los esquemas `intent:`, `javascript:`, `file:`, `content:` MUST bloquearse.

#### Scenario: Enlace externo
- **WHEN** la web navega a `https://github.com/...`
- **THEN** se abre el navegador del sistema y el WebView sigue en el servidor

#### Scenario: Turnstile en el nivel superior
- **WHEN** algo intenta navegar el documento principal al origen de Turnstile
- **THEN** la navegación no ocurre dentro del WebView

### Requirement: WebView endurecido
El WebView MUST NOT permitir acceso a `file://` ni `content://` desde la web, contenido mixto, ventanas nuevas ni `addJavascriptInterface`, y SHALL mantener Safe Browsing activado. El user agent MUST terminar en ` FersDriveAndroid/<versión semver>`.

#### Scenario: Recurso por HTTP
- **WHEN** la página pide un recurso `http://`
- **THEN** el WebView no lo carga

### Requirement: Puente nativo
La app SHALL exponer el objeto `fersDriveNative` con `addWebMessageListener` solo al origen exacto de la cuenta y MUST ignorar mensajes de iframes o de otro origen. Cada mensaje MUST validarse de forma estricta (versión 1, `id`, tipo conocido, solo los campos esperados, tamaños acotados) y los tipos desconocidos MUST responderse con error. MUST NOT registrar nombres, usuarios ni contenidos.

#### Scenario: Tipo desconocido
- **WHEN** la web envía `{v:1, id:'w1', type:'fs.delete'}`
- **THEN** la app responde `{v:1, id:'w1', ok:false, error:{code:'unknown_type'}}` y no hace nada más

#### Scenario: Mensaje desde un iframe
- **WHEN** un iframe del mismo origen (Turnstile en modo compatible) envía un mensaje
- **THEN** la app lo descarta

### Requirement: Guardar archivos descifrados
`save.begin` SHALL devolver un `handle`; `save.chunk` MUST aceptar trozos de como mucho 512 KiB en orden estricto y MUST rechazar huecos o repeticiones de `seq` y bytes por encima del tamaño declarado; `save.end` MUST exigir el tamaño exacto; `save.abort` MUST borrar lo parcial. `download` SHALL escribir en Descargas con el nombre saneado; `open` y `share` SHALL escribir en la caché y lanzar el selector de apps con `FileProvider`, y esos temporales MUST borrarse tras su uso y al arrancar.

#### Scenario: Trozo fuera de orden
- **WHEN** tras el trozo 0 llega el trozo 2
- **THEN** la app responde con error `out_of_order` y borra el archivo parcial

#### Scenario: Nombre con separadores
- **WHEN** la web pide guardar `../../etc/passwd`
- **THEN** el archivo se guarda como `.._.._etc_passwd` saneado dentro de Descargas o de la carpeta de caché del handle

### Requirement: Compartir hacia la app
La app SHALL recibir `ACTION_SEND` y `ACTION_SEND_MULTIPLE` de cualquier tipo, preguntar a qué cuenta subir (por defecto la activa), cambiar a ella y enviar el evento `incoming.files` cuando la web haya dicho `hello`. Los tokens MUST ser aleatorios y válidos solo para su lote y su cuenta; `incoming.read` MUST devolver como mucho 512 KiB; `incoming.done` MUST liberar el lote.

#### Scenario: Token de otra cuenta
- **WHEN** la web de una cuenta pide `incoming.read` con un token de un lote asignado a otra cuenta
- **THEN** la app responde con error `unknown_token`

### Requirement: Subidas largas
Mientras haya subidas de la web, subidas nativas o descargas nativas de 8 MiB o más, la app SHALL mantener un único servicio en primer plano de tipo dataSync con una sola notificación de progreso, sin nombres de archivos, y MUST pararlo cuando no quede ninguna. En Android 13+ SHALL pedir el permiso de notificaciones. Si el sistema agota su tiempo o no lo deja arrancar en segundo plano, o el usuario pulsa «Detener», lo nativo SHALL quedar en pausa con su motivo.

#### Scenario: Pantalla apagada
- **WHEN** el usuario sube un archivo grande y apaga la pantalla
- **THEN** la notificación de progreso sigue visible y la subida continúa hasta terminar

#### Scenario: Límite de tiempo de Android
- **WHEN** Android agota el tiempo diario del servicio durante una subida nativa
- **THEN** la subida queda en pausa y continúa al volver a abrir la app

### Requirement: Bloqueo de acceso
La app SHALL ofrecer bloqueo con biometría o credencial del dispositivo, activado por defecto si el dispositivo tiene bloqueo, al abrir la app y tras 1, 5 o 15 minutos en segundo plano (o solo al abrir). Mientras está bloqueada MUST NOT mostrar los WebViews.

#### Scenario: Vuelta tras el tiempo
- **WHEN** el tiempo es 5 minutos y la app vuelve tras 6 minutos en segundo plano
- **THEN** se muestra la pantalla de bloqueo y el contenido no es visible hasta autenticarse

### Requirement: Compilación y firma reproducibles
El repositorio MUST NOT contener claves de firma ni sus contraseñas. El release SHALL firmarse solo si existe un `keystore.properties` fuera del repositorio y, sin él, MUST compilarse sin firmar. La CI SHALL ejecutar pruebas, lint y construir la APK de depuración en cada cambio de `apps/android/`; la publicación firmada MUST ocurrir solo con una etiqueta `android-v*` y la variable `FD_PUBLISH_ANDROID` a `true`.

#### Scenario: Repositorio público sin secretos
- **WHEN** alguien clona el repositorio público y ejecuta `./gradlew assembleRelease`
- **THEN** obtiene una APK sin firmar y ningún archivo de clave

### Requirement: Ajustes y licencia
Los ajustes de la app SHALL ser distintos de los de la cuenta, valer para todas las cuentas del teléfono y enlazar estos. SHALL permitir el tiempo de bloqueo, impedir capturas (`FLAG_SECURE`, desactivado por defecto), el idioma (sistema, español, inglés) y el tema (sistema, claro, oscuro), y MUST mostrar la licencia AGPLv3, la atribución «Fer's Drive, por Fernando Alcaraz» enlazada a <https://github.com/MarcosAlcaraz> y el enlace al código fuente.

#### Scenario: Atribución
- **WHEN** el usuario abre los ajustes de la app
- **THEN** ve la licencia, la atribución y el enlace al código fuente

#### Scenario: Tema propio
- **WHEN** el usuario elige el tema oscuro con el sistema en claro
- **THEN** las pantallas nativas pasan a oscuro y la web conserva el suyo

### Requirement: Aviso de versión nueva
La app SHALL buscar al abrirse y al volver a primer plano, como mucho cada 15 minutos, la última release `android-v*` con una APK adjunta del repositorio de referencia y, si es más nueva, anunciarla a la web y ofrecer abrir su página. La búsqueda SHALL poder desactivarse en Ajustes y sus fallos MUST ser silenciosos, conservando el último resultado; MUST NOT descargar ni instalar nada sin el usuario.

#### Scenario: Versión nueva
- **WHEN** existe la release `android-v0.2.0` con una APK y la app es 0.1.0
- **THEN** el selector y los ajustes muestran «Versión 0.2.0 disponible», que abre la página de la release en el navegador, y la web recibe `update.available`

#### Scenario: Release sin APK
- **WHEN** la release más nueva no tiene ninguna APK adjunta
- **THEN** no se anuncia

#### Scenario: Consulta limitada
- **WHEN** la app vuelve a primer plano 5 minutos después de la última respuesta de GitHub
- **THEN** no consulta de nuevo y mantiene el último resultado

#### Scenario: Búsqueda desactivada
- **WHEN** el usuario desactiva «Buscar versiones nuevas»
- **THEN** la app no consulta a GitHub y el aviso desaparece

### Requirement: Inicio de sesión nativo
La app SHALL pedir usuario, contraseña y, si la cuenta lo tiene, el código TOTP en pantallas propias. MUST derivar la contraseña en el teléfono con el suelo y el techo de Argon2id y enviar solo `authKey`. MUST instalar la cookie en el perfil de la cuenta solo después de abrir la MK y comprobar la identidad. Un fallo en cualquier paso MUST dejar la cuenta sin sesión.

#### Scenario: Cuenta con TOTP
- **WHEN** el usuario escribe su contraseña y después un código válido
- **THEN** la web de la cuenta se abre con la sesión iniciada y la contraseña no llega ni al servidor ni a la web

#### Scenario: Parámetros rebajados
- **WHEN** el servidor responde con parámetros de Argon2id por debajo del suelo
- **THEN** la app no envía nada derivado de la contraseña y muestra un error

#### Scenario: Fallo tras autenticarse
- **WHEN** las claves públicas del servidor no cuadran con las privadas
- **THEN** la app cierra la sesión en el servidor y no instala ninguna cookie

### Requirement: Entrega única de claves a la web
La app SHALL entregar la MK a la web solo después de un inicio de sesión que el usuario acaba de completar en la app, sellada a la clave pública que envía la web. La entrega MUST estar ligada a la cuenta, el origen, el documento que pidió la pantalla, el usuario y un nonce, caducar a los 60 segundos y consumirse en el primer intento. MUST NOT existir otra forma de que la web obtenga claves de la app. Si la página cambia o la web no confirma, el intento MUST anularse.

#### Scenario: Petición sin inicio de sesión
- **WHEN** la web envía `login.claim` sin un inicio de sesión nativo recién completado
- **THEN** la app responde `no_handoff` y no entrega nada

#### Scenario: Segundo intento
- **WHEN** la web repite `login.claim` con el mismo nonce
- **THEN** la app responde `no_handoff`

#### Scenario: Intento anulado
- **WHEN** la web no confirma o el intento se cancela a mitad
- **THEN** la app cierra esa sesión en el servidor y borra su cookie, pero no la de una sesión posterior

#### Scenario: La página se recarga
- **WHEN** el documento cambia antes de recibir las claves
- **THEN** el vale se anula, la sesión se cierra y se vuelve a pedir el inicio de sesión

### Requirement: Claves guardadas con Android Keystore
Tras una entrega confirmada la app SHALL guardar las claves envueltas con una clave no exportable de Android Keystore propia de la cuenta y con el secreto de la sesión, ligadas a cuenta, origen y usuario. MUST borrarlas al cerrar o caducar la sesión y al quitar la cuenta. Si Keystore no funciona, el inicio de sesión MUST completarse sin guardarlas.

#### Scenario: Sesión revocada
- **WHEN** la sesión se revoca en el servidor
- **THEN** las claves guardadas no se pueden abrir sin iniciar sesión de nuevo

### Requirement: Recuadro de Turnstile
En servidores con Turnstile el inicio de sesión nativo SHALL mostrar la comprobación en un WebView aparte, con un perfil sin datos de ninguna cuenta y sin el puente. Ese WebView MUST NOT recibir la contraseña, claves ni cookies de la cuenta, y MUST cargar solo el documento del widget y Cloudflare. Sin perfiles de WebView la app MUST usar el formulario web.

#### Scenario: Servidor sin Turnstile
- **WHEN** el servidor no tiene Turnstile
- **THEN** no se crea ningún recuadro web

### Requirement: Alta, configuración y recuperación nativas
La app SHALL ofrecer en pantallas propias el alta con invitación, la primera configuración y la recuperación, con los pasos y reglas de la web, incluido el TOTP obligatorio del admin. MUST NOT enviar la cuenta ni la contraseña nueva antes de que el usuario confirme su clave de recuperación. La contraseña y esa clave MUST NOT salir de la app salvo que el usuario copie o guarde la clave.

#### Scenario: Alta con invitación
- **WHEN** el usuario elige usuario y contraseña, acepta el aviso y confirma su clave
- **THEN** la cuenta se crea en una sola petición y la web se abre con la sesión iniciada

#### Scenario: Abandono antes de confirmar
- **WHEN** la página cambia o la app se cierra con la clave a la vista
- **THEN** no se ha creado nada y el enlace sigue sirviendo

#### Scenario: Recuperación
- **WHEN** el usuario recupera su cuenta y confirma la clave nueva
- **THEN** el servidor cierra las demás sesiones y solo valen la contraseña y la clave nuevas

### Requirement: Cuenta creada sin poder abrirse
Si el servidor aplicó el alta o la recuperación pero la entrega a la web falla, o si no se sabe si las aplicó y el enlace ya no vale, la app MUST cerrar la sesión de ese intento y SHALL llevar al inicio de sesión explicando qué hacer. Un reintento tras una respuesta perdida MUST usar las mismas claves que el usuario confirmó.

#### Scenario: Respuesta perdida
- **WHEN** el envío se aplicó sin que llegara la respuesta y el usuario reintenta
- **THEN** la app pide iniciar sesión en lugar de decir que el enlace no es válido

### Requirement: Clave de recuperación en pantalla
La app SHALL mostrar la clave de recuperación una sola vez y exigir que se teclee un grupo al azar. MUST NOT registrarla ni guardarla, tampoco en el estado de la actividad, y MUST impedir capturas mientras dure la pantalla. Al copiarla MUST marcarla como sensible. El kit de emergencia SHALL guardarse donde elija el usuario con el selector del sistema.

#### Scenario: Intento anulado con el selector abierto
- **WHEN** el intento se anula antes de elegir dónde guardar el kit
- **THEN** la app no escribe la clave y borra el documento vacío

### Requirement: Regla de contraseñas en la app
La app SHALL aplicar a una contraseña nueva la misma regla que la web, con el mismo medidor incluido en la APK y ejecutado en un proceso aislado sin red. Si el teléfono no puede ejecutarlo, la app MUST dejar el formulario web.

#### Scenario: WebView sin proceso aislado
- **WHEN** la web pide el alta en un teléfono que no admite el medidor
- **THEN** la app rechaza la petición y la web muestra su formulario

### Requirement: Enlace de alta en la app
«Añadir servidor» SHALL aceptar un enlace de invitación o de configuración y abrir su página al añadir la cuenta. El token MUST quedarse en memoria y usarse una sola vez.

#### Scenario: Enlace pegado
- **WHEN** el usuario pega un enlace de invitación y añade el servidor
- **THEN** la cuenta nueva se abre en el alta

### Requirement: Vídeo a pantalla completa
La app SHALL permitir ver a pantalla completa los vídeos del visor, con giro de pantalla y sin que se apague durante la reproducción. Atrás MUST salir de la pantalla completa sin cerrar el visor. Al bloquearse la app, cambiar de cuenta o cerrarse el proceso web, MUST pausar el vídeo, si aún existe, y retirarlo de la pantalla. La opción «Impedir capturas» MUST aplicarse también a pantalla completa.

#### Scenario: Entrar y salir
- **WHEN** alicia pone un vídeo a pantalla completa, gira el teléfono y pulsa atrás
- **THEN** el vídeo sigue en la misma posición dentro del visor

#### Scenario: Bloqueo durante el vídeo
- **WHEN** la app se bloquea con un vídeo a pantalla completa
- **THEN** el vídeo se detiene y solo se ve la pantalla de bloqueo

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

### Requirement: Almacenamiento en el menú del explorador
El menú lateral SHALL mostrar el espacio usado y el que queda, actualizado al abrirlo y tras eliminar elementos o versiones. Con poco espacio SHALL decir cuánto se puede liberar y llevar a la papelera. Sin cuota, lo que queda es lo que admite el servidor y solo se muestra a un administrador. Si no se puede consultar, MUST conservar el último dato o no mostrar nada.

#### Scenario: Cuenta con cuota
- **WHEN** el usuario abre el menú
- **THEN** ve lo usado, su cuota y lo que le queda, y un aviso desde el 90 %

#### Scenario: Administrador sin cuota
- **WHEN** un administrador sin cuota abre el menú
- **THEN** ve lo usado y lo que cabe en el servidor según el tope global y el mínimo libre de los discos

#### Scenario: Poco espacio
- **WHEN** la cuenta pasa del 90 % y el usuario abre el menú
- **THEN** ve lo que ocupan la papelera y las versiones antiguas y un botón para ir a la papelera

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
La app MUST rechazar un nodo cuya epoch, o la de cualquiera de sus carpetas, o la del grant que lo abre, sea menor que la del llavero o la mayor abierta en este teléfono, también si su clave está en caché. Las marcas del teléfono SHALL conservarse al cerrar la sesión y SHALL poder olvidarse, cuenta por cuenta, desde los ajustes de la cuenta, con confirmación. Si el llavero falta tras haberlo visto, retrocede o no coincide, SHALL avisar.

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
Lo que no es nativo (la administración, las importaciones desde USB, la vista previa web, copiar con un servidor antiguo y lo recibido que no cabe) SHALL abrirse en la web, en el elemento o la vista correspondiente, sin recargar una página ya cargada. Atrás SHALL volver al explorador, o al visor si se fue desde él. Lo compartido hacia la app desde otras apps SHALL subirse en nativo si el explorador de esa cuenta está encendido y abierto; si no, SHALL mostrar la web.

#### Scenario: Vista previa
- **WHEN** el usuario elige «Ver en la web» en el visor
- **THEN** la web abre ese archivo en su vista previa y atrás vuelve al visor nativo

#### Scenario: Subida en curso
- **WHEN** la web está subiendo un archivo y el usuario va y vuelve entre el explorador y la web
- **THEN** la subida no se interrumpe

#### Scenario: Explorador sin abrir
- **WHEN** otra app comparte un archivo y el explorador pide la contraseña o está apagado
- **THEN** lo sube la web, como antes

### Requirement: Escritura comprobada en la app
Antes de cada petición que escriba con la clave de una carpeta o un archivo, y en cada reintento, la app MUST comprobar su camino de claves hasta la raíz propia o hasta el grant recibido, que todo está aceptado, el permiso de editor, los suelos de epoch con el llavero al día y que no hay una rotación pendiente; la que conste en el llavero SHALL completarse antes. Si algo falla MUST NOT cifrar nada. Las claves y los nonces MUST ser nuevos en cada creación.

#### Scenario: Carpeta revertida
- **WHEN** el servidor vuelve a servir la carpeta destino con una epoch anterior a su suelo
- **THEN** la app no envía nada cifrado para ella y avisa

#### Scenario: Mover quita acceso
- **WHEN** el usuario mueve un archivo fuera de una carpeta que compartió con alguien
- **THEN** el archivo se mueve y la app le pone claves nuevas, que esa persona no recibe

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

### Requirement: Subidas desde el explorador
El explorador SHALL subir archivos y carpetas elegidos con el selector del sistema, cifrados por trozos en el teléfono, con cola, progreso, pausa, reintento y cancelación. Con un nombre repetido SHALL preguntar si reemplazar (nueva versión) o conservar ambos; una carpeta con el mismo nombre SHALL reutilizarse. Los errores de cuota y límites SHALL mostrarse con los textos de la web. La memoria usada MUST NOT depender del tamaño de los archivos.

#### Scenario: Corte de red
- **WHEN** la conexión se corta a mitad de una subida y vuelve
- **THEN** la subida continúa con los trozos que faltan y no se crea otro archivo

#### Scenario: Final sin respuesta
- **WHEN** el servidor completa la subida pero la respuesta no llega
- **THEN** la app comprueba que el archivo existe y no lo vuelve a subir

#### Scenario: El archivo cambia
- **WHEN** el archivo del teléfono cambia entre dos intentos o durante la subida
- **THEN** lo subido se descarta y se empieza con otra clave de contenido

### Requirement: Reanudar subidas tras cerrarse la app
La app SHALL reanudar las subidas nativas sin terminar cuando se vuelva a abrir el explorador, si conserva el permiso sobre el archivo y este no cambió. Si no, SHALL decirlo y permitir elegirlo de nuevo. El registro local MUST estar cifrado con una clave derivada de la clave maestra y MUST NOT contener claves de contenido. Una subida MUST NOT aplicarse a otra cuenta ni a otra sesión que la que la inició, salvo que sea del mismo usuario y conserve sus claves.

#### Scenario: Android cierra la app
- **WHEN** Android mata la app a mitad de una subida y el usuario la vuelve a abrir
- **THEN** la subida sigue donde estaba

#### Scenario: Archivo sin permiso
- **WHEN** el archivo venía de otra app y la app se cerró
- **THEN** la subida aparece interrumpida y pide elegir el archivo de nuevo

### Requirement: Copias y movimientos con lo vigente
Justo antes de cada movimiento la app MUST sincronizar el árbol, el llavero y las rotaciones pendientes. Tras cada uno SHALL mirar si el servidor marcó una rotación, también si el lote falla; si no puede, SHALL decirlo y repetirlo. Al copiar MUST indicar la versión cuya clave envolvió, y MUST NOT dar por buena una copia que esa clave no abre. Lo que ya no existe MUST NOT contarse como enviado a la papelera ni ofrecer «Deshacer». Una carpeta MUST NOT copiarse dentro de sí misma.

#### Scenario: El original cambia al copiar
- **WHEN** otro dispositivo sube una versión nueva justo antes de la copia
- **THEN** la app sincroniza y copia la versión nueva con su clave

#### Scenario: Servidor anterior
- **WHEN** el servidor no reconoce la versión de origen en la petición de copia
- **THEN** no se copia nada y la app ofrece hacerlo en la web

#### Scenario: Compartido durante un lote
- **WHEN** la carpeta de origen se comparte después de mover el primero de dos archivos
- **THEN** el segundo se mueve y se le ponen claves nuevas

#### Scenario: Rotación que solo pide el servidor
- **WHEN** tras un movimiento el servidor marca una rotación que no consta en el llavero
- **THEN** la app avisa y la inicia el dueño, no la app sola

#### Scenario: Copiar dentro de sí misma
- **WHEN** el destino de la copia es la propia carpeta o algo que contiene
- **THEN** no se crea nada

### Requirement: Registro y permisos de las subidas
La app MUST guardar los identificadores de cada intento de subida antes de pedir al servidor que la cree o la complete; si no puede guardarlos MUST NOT pedirlo. También SHALL guardar lo que no conserva permiso. Un guardado tardío MUST NOT recrear un registro borrado. Un permiso de lectura SHALL soltarse solo cuando ninguna cola de ninguna cuenta lo usa; si una no se puede leer, no se suelta ninguno.

#### Scenario: Teléfono sin espacio
- **WHEN** la cola no se puede guardar
- **THEN** no se crea nada en el servidor y la fila lo dice

#### Scenario: Selección cancelada
- **WHEN** el usuario elige archivos y cancela en la pregunta de duplicados
- **THEN** la app no conserva el permiso sobre ellos

### Requirement: Archivos de apps que no responden
Leer un archivo de otra app SHALL poder cortarse en cualquier momento y MUST fallar si pasa un plazo sin ningún avance. Una lectura lenta que avanza MUST NOT cortarse.

#### Scenario: Archivo en la nube
- **WHEN** la app que guarda el archivo lo entrega despacio pero sin pararse
- **THEN** la subida continúa hasta terminar

### Requirement: Compartido conmigo en la app
El explorador SHALL mostrar lo recibido de los dueños cuyas claves coinciden con las fijadas en el llavero, y MUST NOT pedir ni abrir nada de un dueño sin aceptar o con claves cambiadas: SHALL avisar con su nombre y su huella y ofrecer aceptarlo. La clave MUST salir del grant firmado más cercano. Un nodo recibido MUST NOT sustituir a uno propio ni colgar de otro grant. Lo recibido SHALL acotarse sin afectar a lo propio ni a lo demás recibido. Un grant que cambia MUST dejar de valer en el acto.

#### Scenario: Dueño sin aceptar
- **WHEN** alguien nuevo comparte una carpeta
- **THEN** la app enseña su huella con el botón de aceptar, y hasta entonces no pide ni abre su contenido

#### Scenario: Claves del dueño cambiadas
- **WHEN** el servidor sirve otras claves para un dueño ya fijado
- **THEN** lo suyo deja de verse y la app enseña la huella nueva; si las claves no llevan una firma válida, no se pueden aceptar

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

### Requirement: Rotación de claves en la app
La app SHALL cambiar las claves de un elemento y de todo lo que contiene cuando se quita el acceso a alguien, se revoca un enlace o algo sale de una carpeta compartida. MUST anotarlo en el llavero cifrado antes de quitar el acceso, y borrar la nota solo cuando conste que se hizo.

#### Scenario: Corte a mitad
- **WHEN** la app se cierra o pierde la red en cualquier paso de la rotación
- **THEN** la siguiente sincronización la retoma, todo sigue siendo legible para quien tiene acceso y el excluido no recibe la clave nueva

#### Scenario: Dos dispositivos a la vez
- **WHEN** otro dispositivo rota la misma carpeta entre medias
- **THEN** el plan atrasado se rechaza, la app sincroniza y no se pierde ninguna de las dos exclusiones

### Requirement: Plan de rotación comprobado
Antes de cifrar, la app MUST comprobar que el plan del servidor respeta los suelos de epoch y trae todo lo que el teléfono conoce. La clave nueva MUST NOT ir a quien no consta, tiene alguna de sus dos claves públicas cambiada o está revocado. Cada acceso que no se mantenga SHALL avisarse con su motivo, también al mover, restaurar o escribir.

#### Scenario: Destinatario añadido por el servidor
- **WHEN** el plan trae un permiso que el dueño no firmó, o con una clave pública distinta de la fijada
- **THEN** ese permiso no recibe la clave nueva y la app dice a quién se le quitó

#### Scenario: Elemento que falta en el plan
- **WHEN** el plan del servidor omite un archivo que el teléfono conoce
- **THEN** no se envía nada y la app avisa

### Requirement: Rotación confirmada
La app MUST dar por hecha una rotación solo si, al releer del servidor, nodos, nombres, versiones, permisos, enlaces, solicitudes y lo apartado están como se mandaron. MUST releer el llavero justo antes de enviar y después; si entretanto se revocó a alguien incluido, MUST rotar sin él. Un fallo pasajero SHALL reintentarse solo, cada vez más espaciado; los demás SHALL ofrecer «Reintentar».

#### Scenario: El servidor guarda otra cosa
- **WHEN** el servidor acepta la rotación pero un permiso, un nombre o una versión no quedan como se mandaron
- **THEN** la nota sigue en el llavero y no se escribe en esa carpeta

#### Scenario: Revocación desde otro dispositivo
- **WHEN** otro dispositivo quita a otra persona mientras se rota
- **THEN** esa persona tampoco conserva el acceso

### Requirement: Lo ilegible al rotar
Lo que no se pueda descifrar SHALL bloquear la rotación hasta que el dueño acepte una lista con el nombre y la ruta de cada elemento, o lo que se sepa, y lo que le pasará: ir a la papelera, con cuánto lleva dentro, o quedarse con un nombre provisional y lo demás que aún se lea. La aceptación MUST valer solo para esa lista, tal como se enseñó.

#### Scenario: Aparece otro elemento ilegible
- **WHEN** entre la confirmación y el envío cambia lo que no se puede leer
- **THEN** no se rota y se enseña la lista nueva

### Requirement: Compartir con personas en la app
El dueño SHALL poder buscar a un usuario por su nombre exacto, ver su huella, darle acceso de lector o editor, cambiar su papel y quitarlo, con rotación. La primera clave vista SHALL fijarse al compartir. Una clave cambiada MUST exigir aceptar justo la que se enseñó, y una con la firma mala MUST NOT aceptarse. La app MUST NOT volver a firmar un permiso cuyo contenido no firmó ella antes. Quitar el acceso MUST pedir confirmación.

#### Scenario: Clave de un contacto cambiada
- **WHEN** el servidor da otra clave para una persona ya fijada
- **THEN** se ven la huella anterior y la nueva, y no se comparte hasta marcar que se acepta

#### Scenario: Cambia entre el aviso y la aceptación
- **WHEN** el usuario acepta una clave y el servidor o el llavero traen ya otra
- **THEN** no se comparte nada

#### Scenario: Salir de algo compartido
- **WHEN** el usuario elige «Quitar de compartido conmigo» y confirma
- **THEN** desaparece de su lista y el dueño conserva su archivo

### Requirement: Marcas que sobreviven
Al salir de algo compartido, el teléfono MUST conservar la epoch mayor vista de ese permiso. Si las marcas no se pueden guardar en disco, la app SHALL avisar y reintentarlo, y MUST NOT escribir en lo afectado hasta guardarlas; leer SHALL seguir funcionando. Con la lista de revocados llena, MUST olvidarse solo lo que tenga claves posteriores comprobadas en su carpeta, o cuya carpeta eliminó el usuario desde el teléfono; si no, SHALL rechazarse sin cambiar nada.

#### Scenario: Permiso que vuelve atrás
- **WHEN** el usuario sale de algo compartido y el servidor lo devuelve con una epoch menor
- **THEN** no se abre, y si el dueño lo comparte de nuevo sí

#### Scenario: Teléfono sin espacio
- **WHEN** no se puede guardar la marca de una carpeta
- **THEN** se puede abrir, pero no subir ni cambiar nada en ella, y la app lo dice

#### Scenario: Carpeta de una revocación
- **WHEN** el servidor deja de enseñar la carpeta de un enlace revocado, o dice que era de otra
- **THEN** esa revocación no se olvida

### Requirement: Enlaces públicos en la app
El dueño SHALL poder crear, enseñar, copiar, enviar, editar y revocar enlaces, con contraseña, caducidad y límite de descargas. El fragmento y la contraseña MUST NOT enviarse al servidor, guardarse en disco ni aparecer en registros, y SHALL olvidarse al cerrar el diálogo o bloquear la app. La dirección MUST usar el servidor que añadió el usuario. Revocar SHALL rotar las claves y pedir confirmación.

#### Scenario: Enlace con contraseña
- **WHEN** se crea o se cambia un enlace con contraseña
- **THEN** al servidor solo llegan la prueba derivada, los parámetros y las claves envueltas, y la web lo abre con el fragmento y la contraseña

#### Scenario: Respuesta perdida
- **WHEN** se corta la red al crear un enlace
- **THEN** la app mira si existe antes de repetir, y no quedan dos

### Requirement: Solicitudes de archivos en la app
En sus carpetas, el dueño SHALL poder crear una solicitud con título, caducidad, máximo de archivos y de tamaño, copiar o enviar su enlace, cerrarla y borrarla. Lo recibido SHALL aceptarse al sincronizar, o al tocarlo, solo si la solicitud es de la cuenta y su clave lo abre, y con claves nuevas. Borrarla MUST anotarse antes de tocarla, y retirarse solo si consta que no se borró. MUST NOT darse por borrada con archivos suyos sin aceptar.

#### Scenario: Archivo recibido
- **WHEN** alguien sube un archivo por una solicitud y la app sincroniza
- **THEN** el archivo aparece en la carpeta con su nombre y la web lo abre

#### Scenario: Archivo que no abre
- **WHEN** el servidor sirve como recibido algo que la clave de la solicitud no abre
- **THEN** no se acepta y sigue marcado como sin aceptar

### Requirement: Papelera en el explorador
El explorador SHALL mostrar los elementos propios de la papelera con su fecha de borrado y los días que quedan según el servidor, ordenarlos y restaurarlos, de uno en uno o varios. Abrir algo de la papelera SHALL avisar de que hay que restaurarlo. Si alguien pierde el acceso con ello, la app MUST anotarlo antes, cambiar las claves después y retomarlo si se corta.

#### Scenario: Restaurar en su sitio
- **WHEN** el usuario restaura un archivo y su carpeta existe
- **THEN** vuelve a esa carpeta

#### Scenario: Su carpeta ya no está
- **WHEN** el usuario restaura un archivo cuya carpeta está en la papelera
- **THEN** vuelve a «Mi unidad» y la app lo dice

#### Scenario: Restaurar quitaría acceso
- **WHEN** ese archivo era de una carpeta compartida con alguien
- **THEN** vuelve a «Mi unidad» con claves nuevas y esa persona ya no lo abre

### Requirement: Eliminar para siempre en el explorador
El explorador SHALL eliminar para siempre uno o varios elementos de la papelera, o vaciarla. MUST pedir confirmación y MUST afectar solo a lo que se enseñó al confirmar y que siga en la papelera justo antes de pedirlo. Una rotación anotada, dentro o en paradero desconocido, MUST NOT impedirlo.

#### Scenario: Restaurado en otro dispositivo
- **WHEN** el usuario vacía la papelera y otro dispositivo acaba de restaurar uno de los elementos
- **THEN** ese elemento se conserva y la app lo dice

#### Scenario: Vaciado interrumpido
- **WHEN** la conexión se corta a mitad y el usuario pulsa «Reintentar»
- **THEN** la app sincroniza y elimina solo lo que falta de lo confirmado

### Requirement: Llavero tras eliminar
Tras eliminar algo, la app SHALL quitar del llavero sus permisos, rotaciones anotadas y suelos. MUST anotarlo en el teléfono antes de pedirlo, o no eliminar, hacerlo solo con lo que pidió eliminar y ya no está, y SHALL terminarlo tras un corte, sin repetir la petición. MUST NOT olvidar una revocación porque el servidor diga que su carpeta no existe. Una rotación sobre algo que no se encuentra SHALL avisarse y poder descartarse.

#### Scenario: Corte al limpiar
- **WHEN** se elimina una carpeta compartida y la app se cierra antes de guardar el llavero
- **THEN** al volver a sincronizar se quita lo suyo y nada más

#### Scenario: El servidor deja de enseñar una carpeta
- **WHEN** desaparece algo que el usuario no eliminó desde el teléfono
- **THEN** el llavero conserva sus permisos, suelos y rotaciones

### Requirement: Detalles en el explorador
El explorador SHALL mostrar el tipo, el tamaño, el espacio usado, la ubicación, el dueño, el acceso y las fechas de un elemento, desde su menú, la carpeta actual y el visor; con varios elegidos, cuántos son y lo que ocupan. De lo propio SHALL enseñar personas, enlaces y solicitudes, y abrir «Compartir». SHALL seguir los cambios del árbol, conservarse al girar y, sin conexión, mostrar lo que haya en el teléfono. El remitente de una solicitud MUST mostrarse como declarado por él.

#### Scenario: Desde el visor
- **WHEN** el usuario abre los detalles de un vídeo que está viendo
- **THEN** el vídeo se pausa, y atrás vuelve al visor

#### Scenario: El elemento desaparece
- **WHEN** otro dispositivo elimina el elemento cuyos detalles se ven
- **THEN** el panel se cierra

### Requirement: Versiones en el explorador
Los detalles de un archivo SHALL listar sus versiones y permitir verlas, descargarlas, restaurarlas y eliminarlas. La vigente MUST ser la del árbol sincronizado. Al abrir una versión la app MUST comprobar que es justo la elegida. Restaurar MUST comprobar en cada intento el permiso de escritura, y que se abren la clave y los metadatos de la versión; eliminar SHALL ser solo del dueño, MUST pedir confirmación y MUST NOT admitir la vigente.

#### Scenario: Restaurar una versión
- **WHEN** el usuario restaura una versión antigua
- **THEN** pasa a ser la actual y la anterior se conserva como antigua

#### Scenario: Permiso retirado
- **WHEN** el dueño retira el permiso justo antes de restaurar una versión
- **THEN** la app no envía nada y avisa

#### Scenario: Otra versión en su lugar
- **WHEN** el servidor responde con el contenido de otra versión
- **THEN** la app no lo muestra ni lo guarda

#### Scenario: Compartido de solo lectura
- **WHEN** el usuario ve las versiones de un archivo que recibió como lector
- **THEN** puede verlas y descargarlas, pero no restaurarlas ni eliminarlas

#### Scenario: Bloqueo con una versión abierta
- **WHEN** la app se bloquea mientras se ve una versión antigua
- **THEN** se cierra y se borran sus claves

### Requirement: Ajustes de la cuenta nativos
Con el explorador de una cuenta abierto, la app SHALL ofrecer en pantallas propias lo que la web tiene en sus ajustes: contraseña, verificación en dos pasos, clave de recuperación, sesiones, datos del dispositivo e información del servidor. MUST comprobar la contraseña actual en el teléfono, abriendo con ella la clave maestra y la identidad, antes de enviar nada derivado de ella.

#### Scenario: Contraseña actual equivocada
- **WHEN** el usuario escribe mal su contraseña actual
- **THEN** la app lo dice sin enviar nada al servidor

#### Scenario: Teléfono sin medidor
- **WHEN** el WebView no admite el medidor de contraseñas
- **THEN** cambiar la contraseña abre los ajustes de la web

### Requirement: Secretos en los ajustes de la cuenta
Las contraseñas MUST NOT llegar a la web ni al servidor. Lo que esté a medias MUST borrarse al salir, bloquear la app, cambiar de cuenta o perder la sesión, y la pantalla MUST impedir capturas desde antes de dibujarse. Un secreto copiado SHALL borrarse del portapapeles al minuto o al salir, o al volver a la app si está en segundo plano, solo si sigue siendo lo que puso la app.

#### Scenario: Bloqueo durante la preparación
- **WHEN** la app se bloquea mientras prepara un cambio que aún no se envió
- **THEN** no se envía ni se enseña nada, y al volver la app lo dice

### Requirement: Cambio de contraseña sin pérdida de acceso
La app SHALL envolver la misma clave maestra con la contraseña nueva y MUST comprobar antes de enviarla que la abre. Tras enviarla MUST leer de la cuenta qué contraseña quedó. Mientras no se sepa MUST NOT dar el cambio por hecho ni por fallido, SHALL repetir solo el mismo envío y SHALL avisar de conservar las dos contraseñas. La sesión de este teléfono, sus claves y la web de la cuenta SHALL seguir valiendo.

#### Scenario: Respuesta perdida
- **WHEN** el cambio llega al servidor y se corta la conexión antes de la respuesta
- **THEN** la app comprueba la cuenta y dice que la contraseña cambió

#### Scenario: App cerrada a mitad
- **WHEN** la app muere después de enviar el cambio
- **THEN** al volver a abrirla dice qué contraseña quedó, o que aún no se sabe

#### Scenario: Vale la anterior tras un envío sin respuesta
- **WHEN** la cuenta sigue con la contraseña anterior, pase el tiempo que pase
- **THEN** la app dice que ahora vale la anterior y que se conserve la nueva, hasta comprobar la nueva o un cambio posterior, o hasta que el usuario lo dé por resuelto

#### Scenario: Otro dispositivo se adelanta
- **WHEN** la contraseña se cambia desde otro sitio a la vez
- **THEN** la app dice que su cambio no se hizo

### Requirement: Nota de los cambios en duda
Antes de enviar un cambio de contraseña, de clave de recuperación o de dos pasos, la app MUST dejar escrito en el teléfono, sin secretos, que está en duda; si no puede, MUST NOT enviarlo. Una nota ilegible MUST tratarse como un resultado desconocido.

#### Scenario: Teléfono sin espacio
- **WHEN** la nota no se puede escribir
- **THEN** no se envía nada y la app lo dice

#### Scenario: Aviso resuelto que no se puede quitar del disco
- **WHEN** no se puede borrar la nota ni escribir encima
- **THEN** la app lo dice y conserva el aviso

### Requirement: Clave de recuperación nueva
La app SHALL mostrar la clave nueva y MUST NOT enviarla hasta que el usuario confirme que la guardó. Si no llega una respuesta clara, SHALL permitir repetir el mismo envío y SHALL avisar de conservar las dos claves. Mientras un envío anterior pueda llegar, MUST NOT dar por definitiva otra clave ni generarla sin avisar.

#### Scenario: Otra clave con una en duda
- **WHEN** el usuario genera otra con un envío anterior sin confirmar
- **THEN** la app pide confirmación, dice que se guarden todas y explica cómo resolverlo

#### Scenario: Bloqueo con la clave a la vista
- **WHEN** la app se bloquea antes de confirmar la clave
- **THEN** la clave se descarta, la app lo dice y la anterior sigue valiendo

### Requirement: Verificación en dos pasos desde la app
La app SHALL activar y desactivar la verificación en dos pasos, con el QR, la clave manual y la apertura en la app de códigos. MUST construir la dirección de alta con el secreto recibido y sus propios parámetros, sin usar la del servidor. Sin respuesta afirmativa a la activación MUST NOT decir que se activó con esa clave ni que no, ni pedir que se borre. El administrador MUST NOT poder desactivarla.

#### Scenario: Enlace manipulado
- **WHEN** el servidor devuelve un enlace con otros parámetros u otro secreto
- **THEN** la app no lo usa: muestra y abre el suyo

#### Scenario: Activación sin respuesta
- **WHEN** se envía el código y no llega respuesta
- **THEN** la app pide conservar la clave y comprobar que su código funciona

### Requirement: Sesiones desde la app
La app SHALL enseñar las sesiones de la cuenta, con la actual marcada, y cerrar una, las demás o todas; todas, con confirmación. MUST dar por cerradas solo las que el servidor deje de listar o de aceptar. Al cerrar todas, SHALL borrar la cookie y las claves de esta sesión, también las que guardó la web, sin depender de que el servidor responda, y MUST distinguir si solo quedó limpio este teléfono.

#### Scenario: Cerrar todas sin red
- **WHEN** no se sabe si la petición llegó y la sesión sigue valiendo
- **THEN** la app dice que no consta, conserva la sesión y ofrece cerrarla solo en este teléfono

#### Scenario: Dos cuentas con el mismo almacén web
- **WHEN** termina la sesión de una cuenta y otra del mismo servidor comparte el almacén del WebView
- **THEN** no se borran las claves web de la otra

### Requirement: Avisos de la cuenta en la app
La app SHALL avisar en el explorador y en los ajustes de la cuenta de los intentos fallidos de entrar, hasta que el usuario los dé por leídos, y de los cambios de resultado desconocido.

#### Scenario: Intentos fallidos
- **WHEN** hubo intentos fallidos y el usuario pulsa «Entendido»
- **THEN** el aviso desaparece y no vuelve en otros dispositivos

### Requirement: Datos locales de una cuenta
La app SHALL permitir borrar la copia del árbol, los recientes, las miniaturas y los datos equivalentes de la web de una cuenta, sin tocar sus archivos, sus claves, las subidas pendientes ni los datos de otras cuentas. MUST esperar al resultado.

#### Scenario: Borrado que falla
- **WHEN** los datos de la web no se pueden borrar
- **THEN** la app lo avisa y no lo da por hecho

#### Scenario: Borrar datos locales
- **WHEN** el usuario los borra con una subida en marcha
- **THEN** la subida sigue y los datos vuelven a crearse la próxima vez que se abra la unidad

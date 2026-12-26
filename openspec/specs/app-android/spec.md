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
La app MUST guardar por cuenta solo id, origen, nombre visible, último estado de sesión y fechas; MUST NOT guardar contraseñas, claves ni cookies propias. Cada cuenta SHALL usar un perfil de WebView propio cuando el WebView admite perfiles, de modo que cookies, localStorage e IndexedDB de una cuenta MUST NOT ser visibles desde otra, también en el mismo servidor. Quitar una cuenta MUST pedir confirmación y borrar su perfil.

#### Scenario: Dos cuentas en el mismo servidor
- **WHEN** el usuario inicia sesión como `ana` en una cuenta y como `luis` en otra del mismo servidor
- **THEN** cambiar entre ellas no cierra ninguna sesión y cada una ve solo sus archivos

#### Scenario: Quitar una cuenta
- **WHEN** el usuario confirma quitar una cuenta
- **THEN** su WebView se destruye, su perfil se borra y la cuenta desaparece de la lista; los archivos siguen en el servidor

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
Mientras la web informe `upload.activity` activa, la app SHALL mantener un servicio en primer plano de tipo dataSync con una notificación de progreso y MUST pararlo cuando ninguna cuenta tenga subidas activas. En Android 13+ SHALL pedir el permiso de notificaciones.

#### Scenario: Pantalla apagada
- **WHEN** el usuario sube un archivo grande y apaga la pantalla
- **THEN** la notificación de progreso sigue visible y la subida continúa hasta terminar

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
Los ajustes SHALL permitir el tiempo de bloqueo, impedir capturas (`FLAG_SECURE`, desactivado por defecto) y el idioma (sistema, español, inglés), y MUST mostrar la licencia AGPLv3, la atribución «Fer's Drive, por Fernando Alcaraz» enlazada a <https://github.com/MarcosAlcaraz> y el enlace al código fuente.

#### Scenario: Atribución
- **WHEN** el usuario abre los ajustes
- **THEN** ve la licencia, la atribución y el enlace al código fuente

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

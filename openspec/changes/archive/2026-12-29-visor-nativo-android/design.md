## Contexto

El explorador nativo ya sincroniza, comprueba y descarga con código propio. Falta ver el contenido. Un archivo compartido lo escribe otra persona, así que quien prepara el archivo cuenta como atacante igual que el servidor: los decodificadores de imágenes, PDF y vídeo son la superficie nueva.

## Decisiones

### Una sola vía de descifrado

`Explorer.openContent` pide la versión vigente y la abre por el camino de claves de ahora, con suelos de epoch y permisos. La usan la descarga y el visor. Fotos y textos se bajan con el mismo código que una descarga (`download`), que solo confirma cuando está todo y es auténtico. Vídeo y PDF leen por partes con `ContentReader`, sobre `planRange`, `VerifiedHeader` y `decryptRange`, que ya existían en `crypto/`. Cuánto mide el archivo lo dicen sus metadatos autenticados, no el servidor.

La respuesta a un rango debe ser `206` con exactamente ese `Content-Range` y esa longitud. Un `429` (cupo de transferencias) o un `5xx` se reintenta; un `4xx`, no.

### Proceso aislado para imágenes y PDF

`DecoderService` lleva `android:isolatedProcess="true"`: uid propio, sin permisos, red ni archivos de la app. Recibe contenido ya comprobado y devuelve píxeles por una tubería; nunca claves.

- **Uno por archivo.** En Android 10 o posterior, con `bindIsolatedService` y un nombre distinto. Antes no se puede pedir un segundo proceso: se mata el anterior y se espera a que muera, 2 s como mucho.
- **La app tampoco se fía de él.** Las medidas de la respuesta deben caber en lo pedido y se comprueban antes de reservar. Los píxeles se leen por franjas, sin deserializar objetos de Android. Si el archivo se hace con el proceso, lo más que puede es enseñar otros píxeles.
- **Tope de 20 s**, como la web. Al pasarse, muere el proceso, no la app. La orden de morir va por el hilo de Binder, que nunca decodifica.
- Una imagen solo se decodifica tras un byte final que la app envía cuando el archivo está entero y comprobado.

**El PDF y el descriptor.** `PdfRenderer` necesita un descriptor en el que saltar. Se usa `StorageManager.openProxyFileDescriptor`, respaldado por `ContentReader`: nada en claro en disco. Que un proceso aislado pueda leerlo se comprobó en la política SELinux de AOSP, en las ramas de Android 8 a 16 y `main`: `app.te` concede a `appdomain` leer un `app_fuse_file` ya abierto, e `isolated_app` pertenece a `appdomain` (`app_domain(isolated_app)`). Y `PdfRenderer` funciona aislado: el servicio de impresión de Android (`PrintSpooler`, `PdfManipulationService`) lo usa así. **Falta verlo en un teléfono**; un fabricante podría endurecer su política. Si no se pudiera, el visor lo dice y ofrece abrirlo con otra app o en la web.

`PdfRenderer` puede dar por buena una página aunque haya fallado una lectura. Por eso el lector anota su fallo y la página no se enseña.

Descartado: `SharedMemory` con el PDF entero (hasta 64 MiB en claro por abrir una página) y un archivo temporal (en claro en disco).

### Vídeo y audio

`media3-exoplayer` 1.11.2, la última estable, sin interfaz, sesión, HLS ni red de Media3. Un `DataSource` propio lee de `ContentReader`. Sin caché, sin métricas al sistema y con los registros de Media3 apagados. Búfer de 32 MiB como máximo.

Los contenedores los analiza Media3 en Kotlin/Java dentro de la app, y los códecs corren en el proceso de códecs de Android, no en el nuestro. Aislar también eso exigiría pasar la superficie y el audio entre procesos: no compensa.

Tras un corte, `ContentReader` insiste tres veces. Después se vuelve a abrir el archivo, para comprobar que aún se puede, y se sigue en el mismo punto; dos veces como mucho sin avanzar un segundo (`Recovery`, igual que la web). Luego, un aviso con «Reintentar», que conserva la posición. Un trozo alterado no se reintenta.

La biblioteca añade al manifiesto `WAKE_LOCK`, un permiso normal que Android concede sin preguntar.

Un vídeo del que solo se oye el sonido lo dice. La superficie del vídeo va aparte de la ventana, así que se marca como segura por su cuenta cuando no se permiten capturas. El volumen es el del teléfono.

### Límites

Los de la web: original de imagen de 32 MiB, 50 megapíxeles y 30 000 px de lado; PDF de 64 MiB; texto de 1 MiB; ampliación hasta 8×. Las dimensiones se miran en la cabecera y otra vez en lo que declara el decodificador, antes de reservar. Lo devuelto cabe en 4096 px y 12 megapíxeles (4 con poca memoria); una página de PDF, en 8. Un HEIC con varias imágenes cuenta por la mayor.

Un SVG nunca se decodifica: se enseña su vista previa, si la tiene. Las animaciones necesitan Android 9; antes sale el primer fotograma.

### Vida del visor

`Viewer` vive con el explorador, no con la actividad: girar o recrearla no lo cierra, y nada suyo va al estado que guarda Android. Se cierra al bloquear la app, cambiar de cuenta, perder la sesión o apagar el explorador, y entonces borra claves y bloques en claro, suelta el reproductor y mata el proceso. Los píxeles ya pintados los recoge el sistema: Android no ofrece borrarlos.

Solo se abre el archivo que está a la vista; los de al lado enseñan la miniatura que ya hay en memoria. El orden es el de la lista al abrir. Si el archivo se borra, pasa al siguiente; si se edita en otro sitio, enseña lo nuevo, salvo una reproducción, que acaba con la versión que empezó.

### Texto

UTF-8 si es válido; si no, UTF-16 por su marca o por sus ceros, y en último caso Windows-1252. Se enseña como texto, con el resaltado de la web portado: HTML y Markdown no se interpretan.

## Riesgos

- Sin teléfono ni emulador en el desarrollo: lo que toca Android de verdad (proceso aislado, descriptor, códecs, gestos) queda en la lista manual de `docs/android.md`.
- La APK crece por Media3.

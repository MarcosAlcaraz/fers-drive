## Contexto

El explorador nativo ya sincroniza, comprueba y descarga con código propio. Falta ver el contenido. Un archivo compartido lo escribe otra persona, así que quien prepara el archivo cuenta como atacante igual que el servidor: los decodificadores de imágenes, PDF y vídeo son la superficie nueva.

## Decisiones

### Una sola vía de descifrado

`Explorer.openContent` pide la versión vigente y la abre por el camino de claves de ahora, con suelos de epoch y permisos. La usan la descarga y el visor. Fotos y textos se bajan con el mismo código que una descarga (`download`), que solo confirma cuando está todo y es auténtico. Vídeo y PDF leen por partes con `ContentReader`, sobre `planRange`, `VerifiedHeader` y `decryptRange`, que ya existían en `crypto/`. Cuánto mide el archivo lo dicen sus metadatos autenticados, no el servidor.

La respuesta a un rango debe ser `206` con exactamente ese `Content-Range` y esa longitud. Un `429` (cupo de transferencias) o un `5xx` se reintenta; un `4xx`, no.

Un plazo agotado es un corte de red: se reintenta y, si no hay suerte, queda anotado como fallo. En Java hereda de la misma excepción que una interrupción, así que se distinguen en un solo sitio (`interrupted`). Cerrar corta la conexión en cualquier momento, también mientras conecta, espera las cabeceras o hace la pausa entre intentos (`Exchange`); las descargas y las subidas usan lo mismo.

### Proceso aislado para imágenes y PDF

`DecoderService` lleva `android:isolatedProcess="true"`: uid propio, sin permisos, red ni archivos de la app. Recibe contenido ya comprobado y devuelve píxeles por una tubería; nunca claves.

- **Uno por archivo.** En Android 10 o posterior, con `bindIsolatedService` y un nombre distinto. Antes no se puede pedir un segundo proceso: se mata el anterior y no se manda otro archivo hasta que consta que murió. Si en 2 s no consta, error con «Reintentar»; cada intento vuelve a pedirlo, así que un aviso perdido no deja el visor inservible.
- **La app tampoco se fía de él.** Las medidas de la respuesta deben caber en lo pedido y se comprueban antes de reservar. Los píxeles se leen por franjas, sin deserializar objetos de Android. Si el archivo se hace con el proceso, lo más que puede es enseñar otros píxeles.
- **Tope de 20 s**, como la web, para leer el archivo y contestar. Cuenta lo que se espera al proceso, no a la red: ni lo que tarda en bajar la foto ni las lecturas de un PDF (estas, 5 minutos por página como mucho). Cada fotograma tiene el suyo, más el minuto que puede durar en pantalla. Al pasarse, muere el proceso, no la app. La orden de morir va por el hilo de Binder, que nunca decodifica.
- **Nadie se queda esperando en una tubería.** Se espera con `poll` a trozos de 100 ms, mirando si se cerró. Así no hace falta cerrar un descriptor mientras otro hilo lo usa, que en Android 8 y 9 ni siquiera lo despierta, y cerrar el visor no espera a ninguna lectura.
- **Página que deja de verse.** Se abandona al momento y no retiene el turno. El proceso termina la que estaba pintando, porque no se puede interrumpir, y se salta las que ya no espera nadie; la siguiente tiene por eso hasta el doble de plazo.
- **Los estados** (sin pedir, esperando al anterior, pedido, cerrado) y los plazos están en `DecoderSession`, sin nada de Android, y se prueban con un servicio falso que no lee, no contesta, no muere o muere a mitad.
- Una imagen solo se decodifica tras un byte final que la app envía cuando el archivo está entero y comprobado.

**El PDF y el descriptor.** `PdfRenderer` necesita un descriptor en el que saltar. Se usa `StorageManager.openProxyFileDescriptor`, respaldado por `ContentReader`: nada en claro en disco. Que un proceso aislado pueda leerlo se comprobó en la política SELinux de AOSP, en las ramas de Android 8 a 16 y `main`: `app.te` concede a `appdomain` leer un `app_fuse_file` ya abierto, e `isolated_app` pertenece a `appdomain` (`app_domain(isolated_app)`). Y `PdfRenderer` funciona aislado: el servicio de impresión de Android (`PrintSpooler`, `PdfManipulationService`) lo usa así. **Falta verlo en un teléfono**; un fabricante podría endurecer su política. Si no se pudiera, el visor lo dice y ofrece abrirlo con otra app o en la web.

`PdfRenderer` puede dar por buena una página aunque haya fallado una lectura. Por eso el lector anota su fallo y la página no se enseña.

Descartado: `SharedMemory` con el PDF entero (hasta 64 MiB en claro por abrir una página) y un archivo temporal (en claro en disco).

### Vídeo y audio

`media3-exoplayer` 1.11.2, la última estable, sin interfaz, sesión, HLS ni red de Media3. Un `DataSource` propio lee de `ContentReader`. Sin caché, sin métricas al sistema y con los registros de Media3 apagados. Búfer de 32 MiB, más la muestra que se esté leyendo.

**Riesgo residual aceptado.** Los contenedores los analiza Media3 dentro de la app, que tiene claves; el proceso aislado no cubre el vídeo ni el audio. Son extractores en Java, así que un fallo suyo debería acabar en una excepción y no en ejecución de código, pero no se puede descartar que gaste memoria o CPU. Los códecs, que son nativos, corren en el proceso de códecs de Android. Aislar también el análisis exigiría pasar la superficie y el audio entre procesos: no compensa. A cambio:

- solo los contenedores que abre el visor (`Containers`): MP4, Matroska/WebM, Ogg, FLAC, WAV, AVI, AAC y MP3. Sin subtítulos ni carátulas;
- cada uno va dentro de `Guarded`: 32 MiB de índices, 32 MiB por muestra, 64 pistas, 64 saltos y 10 000 vueltas sin avanzar. Media3 no pone esos topes; al reconocer un MP4 llegaba a guardar en memoria una caja del tamaño que dijera el archivo;
- queda lo que un extractor reserva de una vez por lo que declara el archivo, como una tabla de millones de muestras escrita en veinte bytes. Si no cabe, Media3 recoge el fallo y se ve «no admitido»; si cabe por poco, la app pasa un momento con poca memoria;
- Media3 se mantiene al día.

Tras un corte, `ContentReader` insiste tres veces. Después se vuelve a abrir el archivo, para comprobar que aún se puede, y se sigue en el mismo punto; dos veces como mucho sin avanzar un segundo (`Recovery`, igual que la web). Luego, un aviso con «Reintentar», que conserva la posición. Un trozo alterado no se reintenta.

La biblioteca añade al manifiesto `WAKE_LOCK`, un permiso normal que Android concede sin preguntar.

Un vídeo del que solo se oye el sonido lo dice. La superficie del vídeo va aparte de la ventana, así que se marca como segura por su cuenta cuando no se permiten capturas. El volumen es el del teléfono.

### Límites

Los de la web: original de imagen de 32 MiB, 50 megapíxeles y 30 000 px de lado; PDF de 64 MiB; texto de 1 MiB; ampliación hasta 8×. Las dimensiones se miran en la cabecera y otra vez en lo que declara el decodificador, antes de reservar. Lo devuelto cabe en 4096 px y 12 megapíxeles (4 con poca memoria); una página de PDF, en 8. Un HEIC con varias imágenes cuenta por la mayor.

Un SVG nunca se decodifica: se enseña su vista previa, si la tiene. Las animaciones necesitan Android 9; antes sale el primer fotograma.

### Vida del visor

`Viewer` vive con el explorador, no con la actividad: girar o recrearla no lo cierra, y nada suyo va al estado que guarda Android. Se cierra al bloquear la app, cambiar de cuenta, perder la sesión o apagar el explorador. Entonces corta las lecturas, suelta el reproductor, mata el proceso y borra claves y bloques en claro, en ese orden: el reproductor puede estar esperando una lectura. Los píxeles ya pintados los recoge el sistema: Android no ofrece borrarlos.

Solo se abre el archivo que está a la vista; los de al lado enseñan la miniatura que ya hay en memoria. El orden es el de la lista al abrir. Si el archivo se borra, pasa al siguiente; si se edita en otro sitio, enseña lo nuevo, salvo una reproducción, que acaba con la versión que empezó.

**Permiso retirado.** En cuanto la app se entera, lo que se ve se cierra: si la lista de grants o el árbol ya no lo traen, pasa al siguiente; si el servidor niega una lectura (`401`, `403` o `404`), se para sin gastar lo que quede en el búfer y se quita hasta la vista previa. Si un servidor malicioso oculta la retirada, la app no puede saberlo: seguirá con lo que ya le dio y con lo que le siga dando.

### Texto

UTF-8 si es válido; si no, UTF-16 por su marca o por sus ceros, y en último caso Windows-1252. Se enseña como texto, con el resaltado de la web portado: HTML y Markdown no se interpretan.

## Riesgos

- Sin teléfono ni emulador en el desarrollo: lo que toca Android de verdad (proceso aislado, descriptor, códecs, gestos) queda en la lista manual de `docs/android.md`.
- La APK crece por Media3.

## Context

2a dejó un árbol comprobado y confinado en un hilo (`DriveTree`), una sesión fijada por explorador y descargas con reanudación. La referencia de escritura es la web: `store.ts` (`ensureWritable`, `withAccessCheck`, `move`, `copy`), `pick.ts` y `uploader.ts`. El servidor malicioso es parte del modelo.

## Goals / Non-Goals

**Goals:** escribir y subir en lo propio con el código de la APK; que un corte no pierda ni duplique nada; una sola notificación.

**Non-Goals:** lo compartido por otros, rotar claves, papelera, versiones, compartir, miniaturas al subir (se generan bajo demanda, como con lo compartido desde la app en la web), subir por wifi solamente.

## Decisions

1. **Comprobar y cifrar en el mismo paso.** Antes de cada petición de escritura el hilo del árbol comprueba el destino y cifra sin soltar el turno: cadena hasta la raíz propia, todo aceptado, llavero cargado y al día, suelos de epoch en toda la cadena y ninguna rotación pendiente. También en cada reintento. Es `ensureWritable`, sin su último paso (rotar). Vale lo sincronizado hace menos de 10 segundos, salvo antes de cada movimiento (o de restaurar en otra carpeta), que puede quitar acceso, y al repetir el final de una subida tras una espera: ahí se sincroniza siempre.
2. **Del llavero se leen ahora tres cosas más**: rotaciones comprometidas y grants, para saber si se puede escribir y si mover quita acceso a alguien. Nativo nunca escribe el llavero. Sin llavero de fiar no se escribe nada; leer sigue como en 2a.
3. **Lo que exige rotar va a la web.** Una rotación pendiente bloquea la escritura con un aviso. Mover o deshacer algo que quita acceso a alguien, según los grants del llavero, se rechaza antes de tocar nada: la web anota la intención y rota. Tras cada movimiento confirmado se pregunta si el servidor marcó una rotación, y se avisa también si el lote falla. Si no responde, se dice y se vuelve a preguntar en cada sincronización.
4. **Respuesta perdida: mirar antes de repetir.** Los ids los elige el teléfono. Ante un corte o un 5xx se sincroniza y se busca el resultado (nodo creado, sobre enviado, padre, papelera, destacado); solo si no está se repite. Una acción fallida conserva sus ids y lo ya hecho, y «Reintentar» sigue desde ahí. Una acción en lote se para en el primer fallo y dice cuántos elementos hizo. Al tirar, lo que ha desaparecido se da por eliminado y no se puede deshacer.
   Una copia lleva `sourceVersionId`, la versión cuya CVK se envolvió. Si ya no es la vigente (`409 version_changed`) se sincroniza y se repite una vez; un servidor que no conoce el campo responde `400`, y no se repite sin él: se ofrece la web. Después se leen las versiones de la copia y se abren sus metadatos, ligados a la CVK y al blob: si no se abren, la copia va a la papelera y es un error.
5. **«Deshacer»** vive en el explorador que hizo el cambio: si se cierra o cambia la sesión, desaparece.
6. **Ids de la subida desde que entra en la cola** (nodo, versión y blob). Si una creación pudo llegar, se busca en `GET /api/uploads` y se adopta abriendo la clave con el sobre que devuelve el servidor, ligado a esos ids, y comparando sus metadatos. Si ya no está pero la versión existe, terminó.
7. **Una clave por contenido.** Antes de cada intento y antes de completar se comparan nombre, tamaño y fecha del archivo de origen. Si cambió, se cancela lo subido y se empieza con ids y clave nuevos. Sin fecha fiable no se reanuda: se empieza de cero.
8. **Reanudar tras cerrarse la app.** La cola se guarda en `files/uploads/<cuenta>`, cifrada con `K_local` y uso `uploads`, porque una URI puede llevar el nombre. Se guarda el permiso persistente de lectura de lo elegido con el selector (hasta 100; Android retira los más antiguos si se piden demasiados). Lo compartido desde otra app no admite permiso persistente: la fila pide elegir el archivo de nuevo. No se guarda ninguna clave de contenido: se recupera del servidor con la NK. Solo se ofrecen las subidas de este registro, no las de la web.
   - El registro con los ids de cada intento está en disco (`fsync`) antes de crear o completar; si no se puede escribir, no se pide nada. También se guarda, sin referencia, lo que no tiene permiso.
   - Cada sesión escribe con su generación. Cerrar la sesión o quitar la cuenta la invalida en el acto, antes de borrar: un guardado tardío no recrea el archivo.
   - Un permiso es de toda la app. Se suelta solo comparando con las colas de todas las cuentas; la de una cuenta sin explorador abierto va cifrada con sus claves y no se puede mirar, así que mientras exista no se suelta ninguno. Lo elegido entretanto también lo impide.
9. **Memoria acotada**: dos archivos a la vez, grupos de hasta 8 trozos (la web, 32) y uno por adelantado. Tope de 10 000 archivos y 64 niveles por selección; si se pasa, no se sube nada y se dice, antes de tomar permisos si son archivos sueltos.
10. **Reintentos como la web** (6 con espera creciente; `429` con `Retry-After` no gasta). Sin conexión, además, sigue probando cada 30 s durante unos 10 minutos y, si falla, se reanuda sola en la siguiente sincronización.
11. **Cancelar o completar, no las dos.** Al empezar a completar ya no se puede cancelar ni pausar. Cancelar una cuyo final quedó en duda sincroniza primero.
12. **Servicio único.** `Transfers` suma la actividad de la web y la nativa; `UploadService` la muestra. Solo con la web, la notificación es la de antes. Tipo `dataSync`. Si Android agota su tiempo (6 h al día desde Android 15) o el usuario pulsa «Detener», las subidas nativas quedan en pausa y las descargas, detenidas con «Reintentar». Las pausadas por el límite siguen al volver a la app. Si Android no deja arrancar el servicio, con la app a la vista se sigue sin él; en segundo plano se pausa igual, con su motivo. Las descargas de menos de 8 MiB no lo arrancan.
13. **Bloqueo y sesión.** Bloquear no para nada; lo elegido o compartido con la app bloqueada espera al desbloqueo. Cerrar sesión, que caduque o quitar la cuenta corta las subidas, borra claves, registro y permisos, y al quitar la cuenta intenta cancelarlas en el servidor. Apagar el ajuste las detiene y conserva el registro.
14. **Lo compartido hacia la app** se sube en nativo solo si el explorador de esa cuenta llega a abrirse sin pedir nada; si no, va a la web como hasta ahora.
15. **Otra app puede no responder.** Lo que se lee de otra app va en hilos aparte, con lo que tenga abierto registrado: pausar, cancelar o cerrar lo cierra desde fuera, y nadie espera a ese hilo. El plazo es sin avances (10 minutos al abrir, porque una app en la nube puede bajar el archivo entero antes; 2 al leer), no en total. Demasiadas lecturas seguidas de cero bytes también lo cortan.

## Risks / Trade-offs

- La web abierta en el mismo teléfono ve las subidas nativas a medias como interrumpidas, igual que las de otra pestaña → cancelarlas allí las corta aquí.
- Alguien puede compartir la carpeta entre la última sincronización y el movimiento → el servidor marca la rotación y la web la hace; la app avisa.
- Un servidor malicioso puede servir metadatos correctos de una copia y otro contenido → se detecta al descargarla, no al copiar.
- Con dos cuentas, un permiso puede conservarse de más hasta abrir la otra → nunca de menos; el tope de 100 evita que Android retire los que hacen falta.
- El servidor puede mentir sobre trozos recibidos o borrar lo subido: igual que en la web, afecta a la disponibilidad, no al secreto.
- Dos implementaciones de la escritura → vectores en ambos sentidos y servidor de prueba que descifra lo que recibe.
- Un archivo que cambia sin cambiar tamaño ni fecha no se detecta, como en la web.
- Sin dispositivo en las pruebas: selectores, permisos y servicio, en la lista manual de `docs/android.md`.

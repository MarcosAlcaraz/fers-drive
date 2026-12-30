## Context

El explorador nativo ya tiene un árbol comprobado, una cola de cambios que sincroniza antes de repetir y un visor que abre la versión vigente. La papelera y las versiones usan endpoints que ya existen.

## Goals / Non-Goals

- Goals: lo mismo que la web, por los mismos caminos de comprobación que ya usa la app.
- Non-Goals: rotar claves, compartir y enlaces (4b); ajustes (4c). La web no tiene un botón «subir versión nueva»: se hace subiendo un archivo con el mismo nombre, que la app ya admite, así que no se añade.

## Decisions

- **Qué hay en la papelera**: lo propio con fecha de borrado, también lo que se tiró antes que su carpeta, como `trashed` de la web. Tocar algo, también una carpeta, solo avisa de que hay que restaurarlo.
- **Eliminar es irreversible**: se eliminan los ids que se enseñaron al confirmar, no «lo que haya». Antes de cada petición el árbol del teléfono debe decir que sigue en la papelera; si no, se conserva y se cuenta aparte. El servidor repite esa comprobación.
- **Qué puede entrar en lo confirmado**: el servidor borra la carpeta con todo su contenido. Dentro de la papelera responde `409 trashed` a crear carpetas, empezar archivos nuevos, copiar y mover, y nadie salvo el dueño tiene acceso. Quedan tres casos, todos del propio dueño: una subida que ya estaba en curso termina (su archivo ya existía, sin contenido), se puede subir otra versión de un archivo tirado, y una importación del administrador en marcha sigue llenando su carpeta. También cabe que otro dispositivo restaure la carpeta, le añada algo y la vuelva a tirar mientras se confirma. La web se comporta igual. Cerrarlo del todo exigiría que el servidor comparase el contenido al borrar; no se hace en esta entrega.
- **Rotación comprometida**: eliminar una carpeta con una rotación apuntada en el llavero obliga a quitarla también de él. La app apunta en el teléfono qué va a eliminar, lo pide y, cuando ve que ya no está, lo quita del llavero; un corte se retoma al sincronizar. El llavero se pide de nuevo antes de cada lote y de cada reintento. Una rotación que no se sabe dónde está no bloquea: se avisa y el dueño la descarta.
- **Restaurar**: primero a su sitio, con su clave de siempre. Si su carpeta no está, a «Mi unidad» con la clave envuelta para ella, por el mismo camino que «Deshacer». Si alguien pierde el acceso, se anota antes y se cambian las claves después, con `Rotations.withAccessCheck`.
- **Versiones**: se abren por el camino de las descargas, pero exigiendo el id elegido en vez del vigente. La vigente la dice el árbol; si no está en la lista del servidor, se sincroniza una vez y después falla. Antes de restaurar una se comprueba que se abren su clave y sus metadatos. Restaurar y eliminar comprueban la cadena como cualquier escritura, con el llavero, el grant y la cadena pedidos justo antes de cada intento.
- **«No existe» al borrar una versión**: el árbol no dice qué versiones hay, así que se pide la lista; si no está, ya se borró.
- **Detalles** a pantalla completa y con el explorador, no con la actividad: sobrevive a girar. Ver una versión abre un visor propio encima, con un solo archivo.
- **La lista de versiones** es de una vigente concreta: si cambia, deja de verse en el acto, y una respuesta pedida antes se descarta.
- **Reproducción cortada**: sigue la versión con la que empezó, si aún existe; si no, se cierra y «Reintentar» abre la vigente.
- **Copia del árbol**: se guardan las fechas de creación y borrado, con otra versión de formato. La anterior se sigue leyendo, sin fechas, y la primera sincronización lo pide todo para tenerlas.

## Risks / Trade-offs

- Las fechas, el autor de una versión y el plazo de la papelera los dice el servidor y no van firmados: solo informan. Se acotan para que no rompan la pantalla.
- Al restaurar una versión no se descarga su contenido: podrían ser gigas. Si está dañado, el archivo no se abre hasta volver a la versión anterior, que sigue en la lista.
- El servidor puede no borrar lo que dice haber borrado; no hay forma de comprobarlo.
- Un servidor puede ofrecer solo parte de las versiones antiguas: la app no sabe cuántas hubo.
- La limpieza del llavero no cubre lo que elimine otro dispositivo o el propio servidor al caducar: sobra, pero no abre nada.

## Context

El explorador nativo ya tiene un árbol comprobado, una cola de cambios que sincroniza antes de repetir y un visor que abre la versión vigente. La papelera y las versiones usan endpoints que ya existen.

## Goals / Non-Goals

- Goals: lo mismo que la web, por los mismos caminos de comprobación que ya usa la app.
- Non-Goals: rotar claves, compartir y enlaces (4b); ajustes (4c). La web no tiene un botón «subir versión nueva»: se hace subiendo un archivo con el mismo nombre, que la app ya admite, así que no se añade.

## Decisions

- **Qué hay en la papelera**: lo propio con fecha de borrado, también lo que se tiró antes que su carpeta, como `trashed` de la web. Tocar algo, también una carpeta, solo avisa de que hay que restaurarlo.
- **Eliminar es irreversible**: se eliminan los ids que se enseñaron al confirmar, no «lo que haya». Antes de cada petición el árbol del teléfono debe decir que sigue en la papelera; si no, se conserva y se cuenta aparte. El servidor repite esa comprobación.
- **Rotación comprometida**: eliminar una carpeta con una rotación apuntada en el llavero obliga a quitarla también de él. Eso lo escribe la web; la app no elimina y la ofrece.
- **Restaurar**: primero a su sitio, con su clave de siempre. Si su carpeta no está, a «Mi unidad» con la clave envuelta para ella, por el mismo camino que «Deshacer». Si alguien perdería el acceso se rechaza antes de pedirlo y se ofrece la web. Ese punto es donde 4b engancha la rotación.
- **Versiones**: se abren por el camino de las descargas, pero exigiendo el id elegido en vez del vigente. La vigente la dice el árbol; si no está en la lista del servidor, se sincroniza una vez y después falla. Antes de restaurar una se comprueba que se abre: si no, el archivo quedaría ilegible.
- **«No existe» al borrar una versión**: el árbol no dice qué versiones hay, así que se pide la lista; si no está, ya se borró.
- **Detalles** a pantalla completa y con el explorador, no con la actividad: sobrevive a girar. Ver una versión abre un visor propio encima, con un solo archivo.
- **Copia del árbol**: se guardan las fechas de creación y borrado, con otra versión de formato.

## Risks / Trade-offs

- Las fechas, el autor de una versión y el plazo de la papelera los dice el servidor y no van firmados: solo informan. Se acotan para que no rompan la pantalla.
- El servidor puede no borrar lo que dice haber borrado; no hay forma de comprobarlo.
- Un servidor puede ofrecer solo parte de las versiones antiguas: la app no sabe cuántas hubo.
- Al eliminar no se limpian del llavero los permisos ni los suelos de lo eliminado, a diferencia de la web. Sobran, pero no abren nada; los quita 4b.

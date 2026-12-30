## Why

Fase 4 de la app nativa (`docs/app-nativa.md`), entrega 4a. La papelera, las versiones de un archivo y sus detalles todavía se abren en la página del servidor, así que liberar espacio o recuperar algo saca al usuario de la app.

## What Changes

- Papelera nativa: fecha de borrado y días que quedan, orden, selección múltiple, restaurar, eliminar definitivamente y vaciar, con confirmación.
- Panel de detalles de un elemento, de varios o de la carpeta actual, también desde el visor, con las versiones del archivo: ver, descargar, restaurar y eliminar una.
- El almacenamiento del menú se mide de nuevo al liberar espacio y, si queda poco, dice qué se puede liberar y lleva a la papelera.
- Restaurar algo que exige cambiar claves sigue en la web hasta la entrega 4b.

## Impact

- Specs: `app-android`.
- Código: `apps/android` (`explorer/Details.kt`, `explorer/Changes.kt`, `ui/DetailsScreen.kt`, `ui/TrashScreen.kt` y enganches en el explorador y el visor).
- La copia del árbol en el teléfono cambia de formato: la anterior se sigue leyendo y se renueva al sincronizar.
- Sin cambios en el servidor, la web, la base de datos ni el formato cifrado.

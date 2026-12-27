## Why

Fase 2c, la última del explorador nativo (`docs/app-nativa.md`). Faltan lo compartido por otros, la búsqueda, los recientes, los destacados y las miniaturas; y sin conexión, o mientras se abre, no se ve nada. Con eso el explorador puede ser la pantalla por defecto.

## What Changes

- **Compartido conmigo**: los grants recibidos y sus árboles, con las comprobaciones de la web. Navegar, descargar y, con permiso de editor, cambiar y subir. Aceptar a un dueño nuevo o con claves cambiadas sigue en la web.
- **Búsqueda** por nombre en el teléfono, con los filtros de la web.
- **Recientes y Destacados** nativos.
- **Miniaturas** cifradas que ya existen, y generarlas (con su vista previa) al subir una foto.
- **Copia cifrada del árbol** en el teléfono: la unidad se ve al instante, también sin conexión, solo para consultar.
- **Pantalla por defecto**: el ajuste pasa a estar encendido, salvo para quien lo apagó. Se quita «(en pruebas)». Se puede apagar, y nada del camino web se retira.

## Impact

- Specs: `app-android`.
- Código: `apps/android` (`explorer/`, `files/`, `settings/`, `ui/`, `Explorers`).
- Sin cambios en el servidor, la base de datos ni los formatos. Tres datos locales nuevos, cifrados: copia del árbol, miniaturas y actividad reciente. Sin dependencias nuevas.

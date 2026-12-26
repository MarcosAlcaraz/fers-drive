## Why

Al copiar un archivo, el cliente re-envuelve la clave de la versión vigente y el servidor elige después el contenido, también el vigente. Si entre medias otro dispositivo sube una versión, la copia queda con el contenido nuevo y la clave antigua: no se puede descifrar. Además, la web abre la versión que el servidor marca como actual sin compararla con la del árbol, así que un servidor manipulado podría servir una anterior auténtica.

## What Changes

- `POST /api/nodes/:id/copy` acepta `sourceVersionId`; si ya no es la vigente, `409 version_changed` sin crear nada. Es opcional, para no romper clientes anteriores.
- La web lo envía siempre y, ante ese error, sincroniza y repite una vez con la clave nueva.
- La web solo abre como vigente la versión que dice el árbol; si no coincide, sincroniza una vez y, si sigue igual, falla.

## Impact

- Specs: `descargas`.
- Código: `packages/shared`, `apps/api/src/uploads.ts`, `apps/web/src/drive/store.ts`. Sin cambios de base de datos ni de formatos.
- La app Android nativa usará el mismo campo.

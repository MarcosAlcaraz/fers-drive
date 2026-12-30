## Why

La rotación de claves de la web tenía tres fallos ya resueltos en la app Android. Un contacto con la clave de firma cambiada seguía recibiendo la clave nueva. Un nombre ilegible se sustituía sin avisar. La lista de enlaces y solicitudes revocados olvidaba el más antiguo al llenarse, y el servidor podía resucitarlo.

## What Changes

- Al rotar se exigen las dos claves fijadas. Si no coinciden, ese acceso no se renueva, la rotación sigue y se avisa con el motivo.
- La confirmación de lo ilegible incluye los nombres ilegibles, enseña nombre, ruta y consecuencia de cada elemento, y vale solo para esa lista.
- Al llenarse la lista de revocados solo sale lo que ya no protege nada; si no hay nada así, la operación se rechaza.

## Impact

- Specs: `compartir`, `enlaces-publicos`, `solicitudes-archivos`.
- Código: `packages/crypto/src/rotation.ts` y `apps/web/src/drive`. Sin cambios de servidor, de formatos ni del llavero.
- De qué carpeta y epoch era cada revocación se guarda en el navegador (`localStorage`), como en la app: el llavero solo lleva ids.
- Quien no está en el llavero sigue deteniendo la rotación (`contact_unknown`), como en la app: no se le quita el acceso sin que el dueño lo vea.

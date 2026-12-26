## Why

Fase 2a de la app nativa (`docs/app-nativa.md`). Ver y descargar los archivos propios todavía depende del código que sirve el servidor en cada visita. Un explorador nativo descifra nombres y archivos con el código de la APK firmada, y va más fluido.

## What Changes

- Ajuste **«Explorador nativo (en pruebas)»**, por dispositivo y apagado por defecto. Apagado, la app no cambia.
- Desbloqueo nativo: abre las claves guardadas con la sesión viva o pide la contraseña.
- Sincronización del árbol propio, nombres descifrados en el teléfono y las mismas defensas que la web frente a un servidor manipulado (camino de claves, suelos de epoch, ciclos, límites).
- «Mi unidad» en Compose: lista y cuadrícula, ruta, orden, tirar para actualizar y estados.
- Descargar, abrir con y enviar a otra app, en streaming, con progreso y cancelación.
- Lo que aún no es nativo se abre en la web, en el elemento o la vista correspondiente, y atrás vuelve al explorador.
- La web entiende `/folders/<carpeta>#item=<id>` y `#select=<id>`.

La fase 2 queda dividida en 2a (esto), 2b (escrituras y subidas) y 2c (compartido, búsqueda, recientes, destacados y miniaturas; pasa a ser la pantalla por defecto).

## Impact

- Specs: `app-android`, `explorador-web`.
- Código: `apps/android` (`explorer/`, `ui/Explorer*.kt`, `AppController`, ajustes), `apps/web/src/drive/Drive.tsx`, `packages/crypto/test-vectors/tree.json`.
- Sin cambios en la API, la base de datos ni los formatos guardados. Sin dependencias nuevas.

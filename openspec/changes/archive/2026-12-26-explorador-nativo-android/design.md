## Context

La 1b dejó en el teléfono las claves de la cuenta envueltas (`KeyVault`) y la cookie de sesión en el perfil de WebView. El servidor malicioso es parte del modelo (`docs/criptografia.md` §2.18 y §5): el explorador nativo debe rechazar lo mismo que `apps/web/src/drive/store.ts`.

## Goals / Non-Goals

**Goals:** ver, recorrer y descargar «Mi unidad» sin código servido; apagado, cero cambios.

**Non-Goals:** escrituras, subidas, búsqueda, miniaturas, compartido por otros, caché del árbol en disco, servicio en primer plano para descargas.

## Decisions

1. **Basta con desbloquear; no se inicia sesión de nuevo.** La cookie sigue viva, así que `GET /api/me/keys` da los parámetros y las copias envueltas. La contraseña se deriva en el teléfono, abre la MK y la identidad se comprueba igual que en el inicio de sesión. No se envía nada derivado de ella, ni hacen falta TOTP o Turnstile. Después las claves se guardan en `KeyVault` como tras un inicio de sesión.
2. **La sesión va fijada.** El explorador usa la cookie con la que se abrió, no la que haya en cada momento. Si el perfil pasa a tener otra, se cierra y se abre de nuevo. Un 401 al abrir (sin sesión completa) deja la web a la vista sin tocar la cookie, porque puede haber un formulario web a medias. Un 401 con el explorador abierto borra claves y datos y recarga la web, que pide iniciar sesión.
3. **Un `Explorer` por cuenta**, máquina de estados en el hilo principal detrás de una interfaz (`ExplorerHost`), como `NativeLogin`, para probarla en la JVM. No depende del WebView: si el renderer cae, sigue. Como mucho 3 abiertos; no se cierra el activo ni uno con descargas.
4. **Árbol confinado en un hilo de trabajo.** Las NK nunca salen de él, salvo la CVK de un archivo que se descarga. A la interfaz llegan listas inmutables ya ordenadas.
5. **Camino de claves por identidad.** Cada NK abierta recuerda los campos de envoltura de su nodo y la NK abierta de su padre. Solo vale si esos campos siguen iguales y la del padre es la misma. Equivale a la clave de caché por camino completo de la web. Los nombres siguen la misma regla más su sobre, y los metadatos exactos se guardan por nodo, camino y versión. Tras cada sincronización se borra de memoria lo que ya no tiene camino vigente.
6. **Suelos de epoch** en toda la cadena y en cada uso, también con la NK en caché: el mayor entre el llavero (`enc_prefs`) y las marcas de este teléfono. El llavero se lee entero solo para sus suelos y contador; el resto no se interpreta, para no copiar a medias su lógica. Si falla o retrocede, lo propio se sigue leyendo y se avisa, como en la web. La raíz no deja marca: su sobre no lleva la epoch en el AAD y el servidor podría inflarla. Una marca sigue pendiente hasta que se confirma su escritura.
7. **Las marcas sobreviven al cierre de sesión** y se borran al quitar la cuenta. Solo contienen ids y números. Tras restaurar un respaldo se pueden olvidar desde Ajustes, con confirmación, igual que en la web.
8. **Lo recibido sin aceptar** (`sealed_request`, `sealed_import`) no se abre en nativo: sale como «Recibido, sin aceptar» y se abre en la web, que es quien lo acepta.
9. **Tope de 100 000 elementos** en memoria (unos 60 MB). Por encima se explica y se usa la web. Se revisa en 2c. Una sincronización lee como mucho 1000 páginas; el cursor se conserva y la siguiente continúa.
10. **Descarga de un solo tirón** con `decryptStream`. Si la red se corta, se reanuda con `Range` desde el último byte. El destino se crea al llegar el primer trozo ya comprobado y se borra ante cualquier fallo o cancelación. Bloquear la app no la para; abrir o compartir espera al desbloqueo. Cerrar la sesión sí la cancela, y borra lo que esperaba al selector. Cancelar y publicar compiten por un solo estado: una cancelación aceptada no publica nada. Solo se baja la versión que el árbol da por actual; si el servidor dice otra, se sincroniza una vez y, si sigue sin coincidir, falla.
11. **Ir a la web sin ampliar el puente.** Se usan sus rutas. Para un elemento, el fragmento `#item=<id>` (lo abre) o `#select=<id>` (solo lo selecciona, para compartir, detalles o papelera). Un fragmento no llega al servidor y un servidor anterior abre la carpeta sin más. Con la página cargada se navega con `history.pushState`, sin recargar ni cortar subidas; si aún no está lista, la ruta espera, y solo se recarga si a los 8 segundos no hay un enrutador en marcha. Atrás vuelve al explorador al llegar al punto de entrada, también si Chromium lo pasa de un salto.
12. **Lo compartido hacia la app** desde otras apps lleva a la web, que es quien sube.

### Caché cifrada del árbol en disco

Fuera de 2a. Para 2c conviene: la búsqueda necesita todos los nombres, y permitiría abrir sin red y subir el tope. Iría cifrada con `K_local`, como el índice de la web, y se borraría con las claves.

## Risks / Trade-offs

- Dos implementaciones de las comprobaciones del árbol → vector compartido `tree.json` y pruebas con servidor malicioso en la JVM.
- Sin servicio en primer plano, Android puede parar una descarga larga en segundo plano → no quedan archivos a medias en Android 10 o posterior; llega con las subidas en 2b. En Android 8 y 9, si el sistema mata el proceso, puede quedar el archivo parcial en Descargas.
- Un servidor puede ocultar elementos o servir un estado antiguo: igual que en la web (§5).
- Sin dispositivo en las pruebas automáticas: la interfaz se comprueba con la lista manual de `docs/android.md`.

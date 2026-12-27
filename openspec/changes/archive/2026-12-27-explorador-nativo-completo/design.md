## Context

`DriveTree` guarda y comprueba el árbol propio en un solo hilo; `Changes` y `Uploads` escriben en él. La referencia es la web: `store.ts` (`syncShared`, `key`, `ensureWritable`, `move`, `copy`), `keyring.ts` (`check`), `searchIndex.ts`, `activity.ts` y `previews/`. El servidor malicioso es parte del modelo.

## Goals / Non-Goals

**Goals:** todo lo de cada día sin salir del código de la APK; abrir al instante y sin conexión; que ni una copia vieja ni un dueño sin aceptar abran una puerta.

**Non-Goals:** aceptar dueños o recibidos, compartir, versiones, papelera, vista previa, miniaturas de vídeo o PDF (siguen en la web); escribir el llavero desde la app; archivos disponibles sin conexión.

## Decisions

1. **Dos árboles que nunca se mezclan.** Lo recibido va en mapas aparte. Una cadena no pasa de uno a otro; si un id está en los dos, vale el propio. El padre de un nodo recibido solo se acepta si llegó en la lista del mismo grant y del mismo dueño; si no, queda como raíz.
2. **Confianza antes que red.** Con el llavero al día se comprueba la firma de las claves de cada dueño y se comparan con las fijadas: igual, se abre; sin fijar, pendiente; distintas o el nombre ya era de otro, bloqueado. Solo se piden los árboles de los dueños fijados. Si el llavero no es de fiar, no se abre nada recibido.
3. **Claves de lo recibido.** Se parte del grant más cercano: firma del dueño, mi `pk_enc`, rol, epoch y sobre; de ahí hacia abajo, solo `parent`. Los suelos se miran en toda la cadena, también los de cada grant (llavero y marca del teléfono). La marca de un grant se guarda solo en el teléfono: la app no escribe el llavero.
4. **Escribir en lo recibido** pide un grant de editor en la cadena; mover o tirar, uno por encima del elemento. Mover solo dentro de la misma raíz y del mismo dueño; entre raíces o hacia lo propio se copia. No hay «Deshacer» al tirar algo de otro: su papelera es del dueño.
5. **Cuándo se vuelven a pedir los árboles.** No hay sincronización incremental de lo recibido. La lista de grants se pide en cada sincronización; los árboles, si cambió, al entrar en la vista, al tirar para actualizar, tras un cambio en lo recibido o pasados cinco minutos. La web los pide siempre; aquí se ahorran datos. Va aparte de lo propio, que no lo espera. Una lista pedida antes de un cambio hecho aquí se descarta y se pide otra; si mientras llega se lee otro llavero, la confianza se vuelve a mirar antes de ponerla. Escribir con claves viejas lo rechaza el servidor (`stale_key`), y entonces se piden.
6. **Topes.** 1000 grants, 100 000 elementos en memoria entre lo propio y lo recibido, y páginas que deben avanzar y tienen un máximo. Si lo recibido no cabe, se quita entero y se ofrece la web; lo propio sigue. Un fallo al pedirlo tampoco afecta a lo propio, y no se toma por «no hay nada».
7. **Búsqueda sobre el árbol.** Se descifran en segundo plano los nombres que falten y se recorre por trozos en el hilo del árbol. Normalización, puntuación, filtros y topes (200 caracteres, 2000 resultados) de la web. Un nombre guardado sirve para encontrar candidatos; con las claves abiertas se enseña solo el que se acaba de descifrar. Ver resultados no pide tamaños ni miniaturas: el servidor deduciría qué se busca.
8. **Recientes** usa la actividad de este teléfono (abrir, descargar, subir), cifrada con `K_local` y uso `recent`, hasta 500 entradas, y la fecha de lo propio. La web guarda la suya en cada navegador: no se comparten. Se enseñan los 1000 primeros.
9. **Miniaturas.** Con la versión vigente (que debe ser la del árbol) llega qué derivados tiene. Se baja como mucho lo que mide el mayor permitido, se descifra con la clave del derivado y se comprueban relleno, formato (WebP sin animación o JPEG) y lado antes de dárselo al decodificador. En memoria, 16 MiB; en disco, 64 MiB por cuenta, tal como llega del servidor.
   Al completar la subida de una foto, si el archivo sigue siendo el mismo, se decodifica reducida (una cada vez, 64 MiB, 50 MP, lado máximo de 2048 al decodificar) y se suben `thumb` y `preview` sin EXIF. Si algo falla, la genera la web.
10. **Copia del árbol sin las claves de la cuenta.** Las claves guardadas no se abren sin el secreto de sesión, que da el servidor, así que sin conexión no hay MK. La copia lleva por eso los nombres ya descifrados, nunca una clave. Va cifrada con el formato de archivo de la app y una clave nueva cada vez, derivada de un secreto que envuelve el Keystore y ligada a cuenta, servidor y sesión.
    - Se lee sin red y se enseña enseguida, solo para consultar. Al abrir las claves, la sincronización sigue desde su cursor y los nombres se descifran de nuevo.
    - Los suelos y contadores no salen de ella: los de este teléfono están en su archivo y se comparan con cada nodo. Una copia repuesta solo hace más larga la siguiente sincronización.
    - Escribir exige una sincronización completa en esta sesión, con el llavero leído.
    - Dañada, de otra cuenta, servidor, usuario, raíz o sesión: se descarta. Se borra al cerrar la sesión, si el servidor la rechaza, al quitar la cuenta o al apagar el explorador, con las generaciones de la cola de subidas para que un guardado tardío no la recree.
11. **Encendido por defecto.** Sin valor guardado cuenta como encendido; un «no» guardado se respeta. Hasta leer los ajustes se actúa como apagado. Quien no tenga claves en el teléfono ve el desbloqueo con el motivo, «Seguir en la web» y dónde apagarlo.

## Risks / Trade-offs

- Sin conexión se ven nombres aunque la sesión se haya revocado → hasta que la app conecta; entonces el 401 lo borra todo. El bloqueo de la app sigue delante.
- La copia tiene nombres en claro para quien pueda usar el Keystore de esta app → es lo mismo que puede hacer con la sesión y las claves guardadas. No hay claves dentro.
- El servidor sabe qué elementos están a la vista, porque se piden sus versiones, igual que con la web. La búsqueda no lo revela.
- Un cambio ajeno en lo compartido puede tardar cinco minutos en verse → tirar para actualizar o volver a entrar.
- El epoch de un grant abierto solo aquí no llega a otros dispositivos → lo anota la web al abrirlo.
- Miles de grants piden muchas peticiones la primera vez → de cuatro en cuatro y sin frenar lo propio.

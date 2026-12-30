# compartir Specification

## Purpose

Compartir carpetas y archivos con otros usuarios de la instancia como lector o editor, sin que el servidor pueda leer nada: grants sellados y firmados en el navegador del dueño, directorio mínimo por nombre exacto, llavero TOFU con huellas, autorización centralizada con 404 uniforme, «Compartido conmigo» y revocación con rotación atómica de claves.

## Requirements

### Requirement: Directorio mínimo sin enumeración
Un usuario autenticado SHALL poder buscar a otro solo por su nombre de usuario exacto (`GET /api/users/lookup?username=`) y obtener su id, versión de claves y claves públicas firmadas. El servidor MUST NOT ofrecer listados, prefijos ni búsquedas parciales. Un nombre inexistente, de una cuenta deshabilitada, sin identidad o el propio MUST dar el mismo `404 not_found`. El endpoint MUST tener un límite de ritmo por usuario.

#### Scenario: Búsqueda exacta
- **WHEN** alicia busca `beto`
- **THEN** recibe el id de beto, su `keyVersion`, `pkEnc`, `pkSign` y `pkSig`, y nada más (ni correo, ni rol, ni fechas)

#### Scenario: Sin enumeración
- **WHEN** alicia busca `bet`, un nombre que no existe o una cuenta deshabilitada
- **THEN** recibe en todos los casos el mismo `404 not_found`

#### Scenario: Límite de ritmo
- **WHEN** un usuario supera las búsquedas permitidas en la ventana
- **THEN** recibe `429 rate_limited`

### Requirement: Grants creados y firmados en el navegador del dueño
Solo el propietario de un nodo SHALL poder compartirlo, como `reader` o `editor`. Su navegador MUST sellar la NK para la `pk_enc` del destinatario (`fd/v1/seal-user‖0‖nodeId‖epoch`) y firmar `grantId‖nodeId‖granteeId‖role‖epoch‖granteeKeyVersion‖BLAKE2b(pk_enc)‖BLAKE2b(sealed)` con su `sk_sign`. El servidor MUST guardar sobre y firma sin poder abrirlos.

#### Scenario: Sobre y firma opacos
- **WHEN** alicia comparte un nodo con beto
- **THEN** la petición solo lleva el sobre sellado, la firma, el rol y la epoch, y la NK nunca sale del worker sin sellar

### Requirement: Validación de los grants en el servidor
El servidor MUST rechazar:
- un nodo ajeno, o un destinatario inexistente, deshabilitado o uno mismo: `404`;
- compartir la raíz: `403`;
- un nodo en la papelera: `409 trashed`;
- duplicar un grant directo: `409 conflict`;
- una `keyEpoch` o `granteeKeyVersion` que no sean las vigentes: `409 stale_key`;
- un sobre de tamaño incorrecto: `400`.
#### Scenario: Compartir como lector
- **WHEN** alicia comparte su carpeta «Proyecto» con beto como lector
- **THEN** el servidor guarda el grant y beto lo ve en `GET /api/shares/received` con el sobre, la firma y las claves públicas de alicia

#### Scenario: Un editor no puede volver a compartir
- **WHEN** beto, editor de «Proyecto», intenta compartirla con carla
- **THEN** recibe `403 forbidden` y no se crea nada

#### Scenario: Un ajeno no puede compartir
- **WHEN** carla, sin acceso, intenta compartir «Proyecto»
- **THEN** recibe `404 not_found`, idéntico al de un id inexistente

#### Scenario: Epoch antigua
- **WHEN** el navegador envía un grant sellado con una epoch anterior a la del nodo (lo rotaron entretanto)
- **THEN** recibe `409 stale_key`

### Requirement: Grants verificados por el destinatario
El navegador del destinatario MUST verificar la firma del grant con la `pk_sign` del dueño antes de abrir el sobre. MUST rechazar un rol o una epoch cambiados por el servidor y una firma de otra clave.

#### Scenario: Firma de otra clave
- **WHEN** el servidor entrega un grant firmado con una clave que no es la `pk_sign` del dueño
- **THEN** la apertura falla y la NK no se usa

### Requirement: Llavero de contactos
Las claves públicas de cada contacto MUST comprobarse contra un llavero TOFU guardado cifrado en `enc_prefs` (K_prefs = HKDF(MK, `fd/v1/prefs`)). Se fijan al compartir. Un dueño que comparte algo por primera vez MUST NOT fijarse solo: su grant queda pendiente de aceptar, mostrando su huella. Si las claves cambian, o un nombre conocido llega con otro id, lo compartido MUST quedar bloqueado hasta comparar la huella nueva y aceptarla.
#### Scenario: Rol manipulado
- **WHEN** el servidor devuelve a beto un grant de lector como `editor`
- **THEN** la verificación falla y la web no abre la NK

#### Scenario: Claves del dueño sustituidas
- **WHEN** el servidor entrega a beto unas claves de alicia distintas de las fijadas en su llavero
- **THEN** «Compartido conmigo» muestra un aviso con la huella nueva y no abre lo compartido hasta que beto la acepte

### Requirement: Huella verificable
El diálogo «Compartir» SHALL mostrar la huella (BLAKE2b de `pk_sign‖pk_enc`) del destinatario y su estado en el llavero: nuevo, conocido, verificado o cambiado. Debe permitir marcarla como comparada por otro medio. Compartir con alguien cuyas claves cambiaron MUST exigir aceptar el cambio de forma explícita.

#### Scenario: Claves cambiadas
- **WHEN** alicia busca a beto y sus claves no coinciden con las fijadas
- **THEN** ve «¡La clave cambió!» con la huella anterior y el botón «Compartir» queda desactivado hasta que marque que comprobó la huella nueva

### Requirement: Rol efectivo y herencia
El rol efectivo de un usuario sobre un nodo SHALL ser el mayor de los grants que tenga en ese nodo o en cualquiera de sus ancestros (editor > lector). Un destinatario MUST NOT tener acceso a nada que esté en la papelera, ni el nodo ni ningún ancestro, y MUST NOT ver la papelera del dueño. «Compartido conmigo» MUST listar solo los grants que no caen dentro de otro grant recibido.

#### Scenario: Grant anidado
- **WHEN** alicia comparte «Proyecto» con beto como lector y «Proyecto/Docs» como editor
- **THEN** beto puede escribir en «Docs» y solo leer el resto de «Proyecto»; «Compartido conmigo» muestra solo «Proyecto»

#### Scenario: En la papelera
- **WHEN** alicia pone «Proyecto» en la papelera
- **THEN** beto recibe `404` en todo su contenido y deja de verlo en «Compartido conmigo»

### Requirement: Matriz de autorización
Toda operación SHALL comprobar el acceso con `loadAccessible`, que distingue cuatro niveles:
- `read` (lector): ver, descargar, versiones, destacar para uno mismo y copiar.
- `write` (editor): crear, subir, versión nueva, renombrar y restaurar una versión.
- `structure`: mover y papelera. Lo tiene el dueño, o un editor por un grant de un ancestro estricto.
- `owner`: compartir, rotar, restaurar desde la papelera, borrar definitivamente y eliminar versiones.

#### Scenario: Restaurar desde la papelera
- **WHEN** beto, editor de «Proyecto», intenta restaurar desde la papelera algo que borró
- **THEN** recibe `404` (lo que está en la papelera no es accesible para él) y solo alicia puede restaurarlo

### Requirement: Respuestas uniformes
Sin acceso de lectura, la respuesta MUST ser `404 not_found` con el mismo cuerpo que un id inexistente. Con lectura pero sin el permiso pedido, MUST ser `403 forbidden`.
#### Scenario: Lector
- **WHEN** beto (lector) descarga un archivo, lista sus versiones o lo destaca
- **THEN** se acepta
- **WHEN** beto intenta crear, subir, renombrar, mover, poner en la papelera o restaurar una versión
- **THEN** recibe `403 forbidden` y nada cambia

#### Scenario: Editor
- **WHEN** beto (editor de «Proyecto») crea una carpeta, sube un archivo, sube una versión nueva, renombra o restaura una versión dentro de «Proyecto»
- **THEN** se acepta
- **WHEN** beto mueve o pone en la papelera algo dentro de «Proyecto»
- **THEN** se acepta
- **WHEN** beto intenta poner en la papelera o mover «Proyecto» (la raíz de su grant), borrarlo definitivamente o eliminar una versión
- **THEN** recibe `403 forbidden`

#### Scenario: Ajeno
- **WHEN** carla, sin grants, pide cualquier operación sobre «Proyecto» o su contenido (leer, blob, versiones, crear dentro, renombrar, mover, papelera, compartir, rotar)
- **THEN** recibe `404 not_found` con el mismo cuerpo que para un id inexistente

#### Scenario: Borrado de un editor
- **WHEN** beto (editor) pone en la papelera un archivo de «Proyecto»
- **THEN** el archivo va a la papelera de alicia con `trashedBy` = beto, cuenta en la cuota de alicia y beto no lo ve en ninguna papelera

### Requirement: Mover dentro del árbol compartido
Un editor SHALL poder mover un nodo solo si existe una raíz de grant de editor común que sea ancestro estricto del nodo y ancestro (o el mismo) del destino. Mover a un árbol de otro propietario MUST fallar con `409`; la alternativa es copiar, que se cobra al dueño del destino. Copiar MUST exigir lectura en el origen y escritura en el destino.

#### Scenario: Sacar algo del árbol compartido
- **WHEN** beto intenta mover un archivo de «Proyecto» a su propia unidad o a otra carpeta de alicia que no comparte con él
- **THEN** recibe `409` o `404` y el archivo no se mueve

#### Scenario: Copiar a mi unidad
- **WHEN** beto (lector) copia un archivo de «Proyecto» a su unidad
- **THEN** se crea una copia de beto, cobrada a su cuota, con una NK nueva

### Requirement: Comprobar la firma antes de cambiar un rol
Antes de firmar un cambio de rol, el cliente del dueño MUST comprobar que el sobre que sirve el servidor lleva su propia firma con el rol anterior y la epoch vigente del nodo.

#### Scenario: Sobre sustituido por el servidor
- **WHEN** el servidor entrega a alicia, al cambiar el rol de beto, un sobre que ella no firmó
- **THEN** su navegador no firma nada y avisa de una posible manipulación

### Requirement: Cambiar rol y quitar acceso
El dueño SHALL poder cambiar el rol de un grant con una firma nueva sobre el mismo sobre, sin rotar. También SHALL poder quitar un grant. Al quitarlo, si el destinatario no conserva acceso por otro grant, el servidor MUST registrar una rotación pendiente. Un destinatario SHALL poder dejar un grant recibido sin rotación. Quitar o bajar el rol MUST cancelar las subidas en curso del destinatario que dejan de poder escribirse.

#### Scenario: Bajar a lector
- **WHEN** alicia cambia a beto de editor a lector
- **THEN** beto deja de poder escribir al instante, sus subidas en curso en ese árbol se cancelan y no hace falta rotar

#### Scenario: Quitar a beto
- **WHEN** alicia quita el grant de beto
- **THEN** beto recibe `404` en todo el árbol al instante, deja de verlo en «Compartido conmigo» y el servidor marca el nodo con `rotationRequired`

### Requirement: Revocación con rotación de claves
Tras quitar un acceso, el navegador del dueño SHALL rotar las claves del subárbol, incluidos los nodos en la papelera:
- NK nuevas con epoch + 1;
- `enc_meta` re-cifrado;
- CVK de **todas** las versiones re-envueltas;
- grants restantes re-sellados y firmados con la epoch nueva.

Si no termina, la marca persistente MUST permitir retomarla. La documentación MUST decir que lo ya descargado no se puede revocar.

#### Scenario: Grants que siguen
- **WHEN** alicia quita a beto de «Proyecto», que también comparte con carla
- **THEN** el grant de carla se re-sella con la epoch nueva y carla sigue abriendo «Proyecto»

### Requirement: Confirmación atómica de la rotación
La confirmación MUST ser una sola petición atómica bajo `lockOwner`. El servidor MUST rechazarla con `409 rotation_stale` si el lote no coincide exactamente con el estado actual: nodos con su padre y su epoch, versiones en cualquier estado y grants. Por encima del límite de tamaño MUST responder `409 too_large`.
#### Scenario: Rotación completa
- **WHEN** alicia quita a beto de «Proyecto»
- **THEN** todos los nodos del subárbol pasan a epoch + 1, todas las versiones (también las antiguas) se descifran con las claves nuevas, carla (que sigue) abre su grant re-sellado y la rotación pendiente desaparece

#### Scenario: Versión antigua tras rotar
- **WHEN** alicia restaura una versión antigua de un archivo rotado
- **THEN** la versión se descarga y se descifra correctamente

#### Scenario: Cambio concurrente
- **WHEN** alguien crea un archivo en el subárbol entre el plan y la confirmación de la rotación
- **THEN** la confirmación falla con `409 rotation_stale`, nada cambia, y la web vuelve a pedir el plan y lo reintenta

#### Scenario: Escritura con claves viejas
- **WHEN** tras la rotación un cliente crea, renombra o sube una versión con la epoch anterior
- **THEN** recibe `409 stale_key`

#### Scenario: Rotación interrumpida
- **WHEN** el navegador de alicia se cierra antes de confirmar la rotación
- **THEN** `GET /api/rotations/pending` sigue listando el nodo y la web la retoma al volver a cargar

#### Scenario: Lote manipulado
- **WHEN** la confirmación omite un nodo, una versión o un grant, o incluye uno ajeno
- **THEN** el servidor responde `409 rotation_stale` y no cambia nada

### Requirement: El servidor no aprende nada nuevo
Compartir MUST NOT dar al servidor ni al admin acceso a contenidos, nombres o NK. El servidor solo guarda sobres sellados, firmas, epochs y la relación de quién comparte qué con quién. El admin MUST NOT poder crear ni modificar grants.

#### Scenario: Admin
- **WHEN** el admin consulta la base de datos de un nodo compartido
- **THEN** solo ve el sobre sellado para la clave pública del destinatario, la firma y el rol

### Requirement: Llavero sin reversión
`enc_prefs` MUST llevar un contador monótono, autenticado en el AAD y dentro del contenido cifrado. Cada dispositivo guarda el máximo visto y el hash del blob con ese contador. Un llavero ausente, o con un contador menor que el máximo, MUST rechazarse con un error visible (`keyring_rollback`), y lo compartido queda bloqueado. El mismo contador con otro contenido MUST rechazarse con `keyring_fork`. El primer uso en un dispositivo nuevo, sin protección, queda documentado como residuo.

#### Scenario: El servidor devuelve un llavero antiguo
- **WHEN** el servidor sirve una versión anterior de `enc_prefs`, o ninguna, a un dispositivo que ya vio una más reciente
- **THEN** la web no la usa, muestra el aviso y no abre ni re-sella nada con ese llavero

#### Scenario: Llavero bifurcado
- **WHEN** el servidor sirve un `enc_prefs` con el mismo contador que el último visto en este dispositivo pero con otro contenido
- **THEN** la web lo rechaza con `keyring_fork`

### Requirement: Rotación sin re-sellar a desconocidos
La rotación MUST re-sellar solo grants con la firma del propio dueño sobre su rol, la epoch vigente del nodo, la versión de claves y la `pk_enc` actual del destinatario, cuyas dos claves públicas sean las fijadas en el llavero. MUST NOT re-sellar los revocados en el registro local. El resto MUST descartarse y el servidor los borra en la misma confirmación. Un plan cuya raíz no es el nodo pedido, o con un destinatario ausente del llavero, MUST rechazarse.

#### Scenario: Grant inyectado por el servidor
- **WHEN** el plan de rotación incluye un grant hacia una cuenta del servidor que no firmó el dueño, o el grant de carla con otra `pk_enc` o con el rol cambiado
- **THEN** ese grant no se re-sella, sale como descartado y desaparece tras la confirmación; los legítimos sí se re-sellan

#### Scenario: Grant revocado repetido
- **WHEN** el servidor vuelve a incluir un grant que el dueño acaba de revocar, o uno de una epoch anterior
- **THEN** no se re-sella

#### Scenario: Clave de firma cambiada
- **WHEN** el servidor sirve para carla otra clave de firma con la misma clave de cifrado
- **THEN** la rotación termina, carla no recibe la clave nueva y la web lo dice con ese motivo

### Requirement: Rotaciones comprometidas
Antes de revocar, al sacar algo del alcance de un destinatario o al rotar a mano, la web MUST anotar en el llavero cifrado la intención de rotar. Solo esas rotaciones SHALL retomarse sin preguntar. Las pendientes que pida el servidor sin constar MUST mostrarse al dueño para que decida. Revocar MUST rotar siempre, diga lo que diga el servidor.

#### Scenario: Rotación pendiente no pedida
- **WHEN** el servidor lista como pendiente un nodo que esta cuenta no revocó
- **THEN** la web no pide el plan ni rota sola; avisa con el nombre de la carpeta

### Requirement: Intenciones de rotación conservadas y comprobadas
Una intención MUST borrarse solo tras comprobar, después de sincronizar, que los nodos rotados tienen la epoch nueva y el sobre enviado, o cuando el dueño la descarte. Una intención sobre un nodo que el servidor ya no muestra MUST conservarse y avisarse. Un fallo al retomar una rotación MUST NOT impedir las siguientes.

#### Scenario: El servidor oculta el nodo
- **WHEN** hay una intención anotada sobre un nodo que el servidor deja de devolver
- **THEN** la intención no se borra; la web avisa de que hay una rotación pendiente sobre un elemento que el servidor ya no muestra, hasta que el dueño la descarte

#### Scenario: Confirmación aceptada pero no aplicada
- **WHEN** el servidor responde `200` a la rotación pero sigue sirviendo la epoch y el sobre anteriores
- **THEN** la intención se conserva, la web avisa (`rotation_unverified`) y no escribe en el subárbol con la NK antigua

#### Scenario: Varias pendientes y una falla
- **WHEN** al cargar hay dos rotaciones anotadas y la primera falla
- **THEN** la segunda se hace igualmente y la web resume el fallo

### Requirement: Árboles recibidos aislados
La raíz de un grant recibido MUST llegar sin `parentId` real ni `trashedBy`. La web MUST NOT mezclar hijos propios y recibidos, y MUST derivar cada NK solo de un padre del mismo origen. Un nodo recibido sin grant MUST NOT abrirse con la MK.

#### Scenario: Raíz colgada de una carpeta propia
- **WHEN** el servidor envía la raíz recibida con `parentId` igual a una carpeta propia
- **THEN** la web la trata como raíz recibida y no aparece entre los hijos de esa carpeta

### Requirement: Padres solo del mismo grant
La web MUST poner `parentId = null` a la raíz de todo grant, y a cualquier nodo cuyo padre no llegue en la lista del mismo grant. Nunca MUST usar como padre un nodo de otro grant ni uno propio. Un grant anidado solo se muestra dentro de otro del mismo dueño. El dueño mostrado de un nodo MUST ser el de su grant propio.

#### Scenario: Raíz colgada de otro grant
- **WHEN** el servidor envía la raíz del grant de beto con `parentId` igual a una carpeta que solo llegó en el grant de alicia
- **THEN** la web la trata como raíz propia de su grant, no aparece dentro de la carpeta de alicia y su dueño mostrado es beto

### Requirement: Mover fuera del alcance de un destinatario
Si al mover o restaurar un nodo algún destinatario pierde el acceso heredado, el servidor MUST marcar el nodo con rotación pendiente. La web del dueño MUST decidirlo por su cuenta con los grants que registra en el llavero: si alguien pierde el acceso, anota la intención antes del cambio y rota después, aunque el servidor no lo marque.

#### Scenario: Sacar de una carpeta compartida
- **WHEN** alicia mueve un archivo de «Proyecto» (compartida con beto) a su unidad
- **THEN** el archivo queda con rotación pendiente y la web de alicia la hace

#### Scenario: El servidor no marca la rotación
- **WHEN** alicia saca algo de «Proyecto» y el servidor no lista ninguna rotación pendiente
- **THEN** la web anota la intención antes del `PATCH` y rota igualmente

### Requirement: Elementos indescifrables
Una NK, CVK o `enc_meta` basura MUST NOT bloquear la rotación para siempre. La web MUST enseñar al dueño cada elemento ilegible, con nombre y ruta o lo que se sepa, y lo que le pasará. Su confirmación MUST valer solo para esa lista. Si solo falla el nombre, SHALL quedarse en su sitio con uno provisional. Lo demás MUST pasar, en la misma petición, a la papelera bajo la raíz del dueño, sin rotarse ni borrarse, con su NK antigua y sin sus grants.

#### Scenario: CVK basura de un editor
- **WHEN** un editor sube una versión con la CVK envuelta con otra clave y la dueña revoca a alguien
- **THEN** la web dice qué elementos bloquean y que podría ser una manipulación del servidor; tras confirmar, el archivo pasa a la papelera de la dueña con su NK antigua (sus versiones legibles siguen abriéndose), la rotación termina y la siguiente ya no lo ve

#### Scenario: Nombre ilegible
- **WHEN** el nombre de un archivo no se puede descifrar y la dueña rota la carpeta
- **THEN** no se envía nada hasta que lo confirma; después, el archivo sigue en su sitio con un nombre provisional

#### Scenario: La lista cambia
- **WHEN** entre la confirmación y el envío deja de poder leerse otro elemento, o cambia el nombre o la ruta de uno
- **THEN** no se rota y se enseña la lista nueva

### Requirement: Grants descartados visibles
Cuando una rotación descarta un grant (claves cambiadas, firma, epoch antigua, revocado, ilegible o en cuarentena), la web MUST mostrarlo con el destinatario y el motivo, también si la rotación viene de mover, restaurar o escribir. Se acepta que el servidor pueda provocar descartes: es una denegación de servicio, no una fuga.

#### Scenario: Grant descartado
- **WHEN** la rotación descarta el grant de beto porque no lleva la firma de la dueña
- **THEN** la web muestra «beto» con ese motivo

### Requirement: Escrituras durante una rotación pendiente
Mientras un subárbol tenga una rotación pendiente, el servidor MUST rechazar con `409 rotation_pending` las escrituras de quien no sea el dueño. La web del dueño MUST NOT escribir en ese subárbol con la NK antigua: completa antes la rotación anotada, o bloquea la escritura con `rotation_pending_owner` si solo la marca el servidor. Tras una rotación, `keyEpoch`/`parentKeyEpoch` MUST ser obligatorios (si la epoch es > 0).

#### Scenario: Editor tras una revocación
- **WHEN** alicia revoca a beto y, antes de rotar, carla (editora) crea una carpeta
- **THEN** carla recibe `409 rotation_pending`; alicia sí puede escribir, y su web completa antes la rotación

### Requirement: Revocaciones implícitas y oráculos
Reiniciar la cuenta de un destinatario MUST dejar rotaciones pendientes en los nodos que tenía compartidos. Salir de un grant MUST NOT rotar (documentado). Tras 20 `quota_exceeded` en árboles ajenos en 15 minutos, el usuario MUST NOT poder reservar en ningún sitio durante la ventana. El destacado de un destinatario MUST NOT cambiar el `change_seq` del dueño.

#### Scenario: Destinatario reiniciado
- **WHEN** el admin reinicia la cuenta de beto
- **THEN** sus grants desaparecen y alicia ve una rotación pendiente en «Proyecto»

### Requirement: Rotación con enlaces y solicitudes
El plan de rotación SHALL incluir los enlaces y las solicitudes del subárbol y la forma de envolver de cada nodo. El navegador del dueño MUST re-envolver solo los enlaces y solicitudes cuya copia abre con su MK a la epoch vigente y que no revocó; los demás se descartan y el servidor los borra. Los archivos pendientes de solicitudes válidas MUST quedar envueltos por la NK nueva de su carpeta. La confirmación MUST cubrir exactamente los enlaces y solicitudes actuales (`rotation_stale`).

#### Scenario: Enlace inventado por el servidor
- **WHEN** el servidor añade un enlace o una solicitud que el dueño no creó y se rota
- **THEN** se descartan con motivo `signature` y se borran; los auténticos siguen funcionando con la NK nueva

#### Scenario: Enlace revocado repetido
- **WHEN** el servidor vuelve a presentar un enlace revocado en este navegador
- **THEN** no se re-envuelve (`revoked`) y se borra

### Requirement: Enlaces como accesos al mover
Un enlace SHALL contar como acceso a su subárbol al decidir si mover algo obliga a rotar, en el servidor y en el llavero del dueño.

#### Scenario: Mover fuera de una carpeta enlazada
- **WHEN** alicia saca una subcarpeta de una carpeta con enlace
- **THEN** queda una rotación pendiente de la subcarpeta

### Requirement: Suelos de epoch contra la reversión
Tras comprobar una rotación, la web MUST anotar en `enc_prefs` la epoch nueva de su raíz, y un destinatario MUST anotar la mayor epoch de cada grant cuya firma verificó. Un nodo propio o un grant por debajo de su suelo MUST NOT abrir su NK ni permitir escrituras en él ni en lo que cuelga de él (`key_rollback`), y la comprobación MUST cubrir toda la cadena en cada apertura, también con la NK en caché.

#### Scenario: El servidor vuelve a servir el sobre de antes de rotar
- **WHEN** tras una rotación comprobada a la epoch 1 el servidor sirve la carpeta con la epoch 0 y el sobre anterior
- **THEN** la web no abre su NK ni la de sus hijos, crear dentro falla con `key_rollback` y no se cifra nada

#### Scenario: Grant revertido en el destinatario
- **WHEN** el destinatario abrió un grant en la epoch 2 y el servidor lo trae después con la epoch 1 y otro sobre
- **THEN** el grant y su árbol no se abren ni admiten escrituras

### Requirement: Rotación comprobada con exactitud y plan contrastado
La web MUST rotar solo si la raíz del plan es el nodo pedido, `plan.parentId` es su padre local y la raíz del plan tiene el mismo padre, sobre y epoch que el nodo recién sincronizado (`rotation_stale`). Tras confirmar, cada nodo rotado MUST tener exactamente la epoch, el padre y el sobre enviados; si no, la intención MUST seguir y no se anota el suelo.

#### Scenario: Plan con otro padre o sobre
- **WHEN** el plan trae otro padre, otro sobre o otra epoch para la raíz
- **THEN** no se rota y se responde `rotation_stale`

#### Scenario: Confirmación con otra epoch mayor
- **WHEN** tras un `200` el servidor sirve el nodo con una epoch mayor y otro sobre
- **THEN** la rotación queda `rotation_unverified` y la intención sigue

### Requirement: Re-envolver y escribir solo con los suelos conocidos
Mover y restaurar MUST comprobar los suelos de la cadena del nodo y de la del destino antes de re-envolver. Sin el llavero cargado, la web MUST NOT guardar NK en caché ni escribir.

#### Scenario: Restaurar a la raíz con el llavero caído
- **WHEN** el servidor sirve el árbol de antes de rotar, hace fallar el llavero mientras se abre una NK de dentro y después responde `parent_unavailable` al restaurarla
- **THEN** la NK no queda en caché y restaurar falla con `key_rollback` sin re-envolver nada

### Requirement: Marcas locales de epoch y relectura del llavero
La web MUST recordar en el navegador (compartido por sus pestañas) la mayor epoch con la que abrió de verdad cada nodo propio y cada grant, y MUST tratar una menor como reversión. Cuando el servidor anuncie otra versión del llavero, u otra pestaña haya visto un contador mayor, la web MUST releerlo antes de escribir.

#### Scenario: Otra pestaña con el llavero ya cargado
- **WHEN** una pestaña cargó el llavero antes de que otra rotara y el servidor le sirve después el árbol revertido
- **THEN** crear dentro falla con `key_rollback` (por la marca local o por releer el llavero anunciado), y si le sirve un llavero antiguo falla con `keyring_rollback`

### Requirement: Escrituras del llavero en cola y acotadas
Las escrituras del llavero MUST ir en una cola única por pestaña, y un fallo al anotar un suelo MUST quedar visible. La web MUST olvidar los suelos de lo que el usuario purga y de los grants que abandona (nunca por lo que el servidor deje de mostrar), y MUST avisar cerca del tope de `enc_prefs`.

#### Scenario: Muchos grants rotados abiertos a la vez
- **WHEN** se abren a la vez doce grants con epoch nueva y el usuario revoca un acceso entre medias
- **THEN** la revocación se anota y los doce suelos también

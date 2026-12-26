## MODIFIED Requirements

### Requirement: Subidas largas
Mientras haya subidas de la web, subidas nativas o descargas nativas de 8 MiB o más, la app SHALL mantener un único servicio en primer plano de tipo dataSync con una sola notificación de progreso, sin nombres de archivos, y MUST pararlo cuando no quede ninguna. En Android 13+ SHALL pedir el permiso de notificaciones. Si el sistema agota su tiempo o no lo deja arrancar en segundo plano, o el usuario pulsa «Detener», lo nativo SHALL quedar en pausa con su motivo.

#### Scenario: Pantalla apagada
- **WHEN** el usuario sube un archivo grande y apaga la pantalla
- **THEN** la notificación de progreso sigue visible y la subida continúa hasta terminar

#### Scenario: Límite de tiempo de Android
- **WHEN** Android agota el tiempo diario del servicio durante una subida nativa
- **THEN** la subida queda en pausa y continúa al volver a abrir la app

### Requirement: Claves y datos del explorador en memoria
Las claves y los datos descifrados del explorador MUST borrarse de la memoria al cerrar la sesión, caducar, cambiar por otra, quitar la cuenta o desactivar el explorador. Con el bloqueo de la app activo MUST NOT verse nada descifrado, tampoco en la notificación. Bloquear SHALL NOT cortar las transferencias; cerrar la sesión, que caduque o quitar la cuenta MUST cancelarlas y borrar el registro de subidas.

#### Scenario: Sesión caducada a mitad
- **WHEN** el servidor responde 401 con el explorador abierto
- **THEN** se borran las claves, la lista y las transferencias en curso, y aparece el inicio de sesión

#### Scenario: Bloqueo durante una descarga
- **WHEN** la app se bloquea mientras prepara un archivo para «Abrir con»
- **THEN** la descarga termina, no se ve ningún nombre y el selector de apps aparece al desbloquear

#### Scenario: Sesión cerrada con un selector pendiente
- **WHEN** la sesión se cierra o cambia, o la cuenta se quita, antes de desbloquear
- **THEN** el selector no aparece y el archivo descifrado se borra

### Requirement: Paso a la web desde el explorador
Lo que no es nativo (vista previa, compartir, detalles, papelera, versiones, compartido conmigo, búsqueda y ajustes de la cuenta) SHALL abrirse en la web, en el elemento o la vista correspondiente, sin recargar una página ya cargada. Atrás SHALL volver al explorador. Lo compartido hacia la app desde otras apps SHALL subirse en nativo si el explorador de esa cuenta está encendido y abierto; si no, SHALL mostrar la web.

#### Scenario: Vista previa
- **WHEN** el usuario toca una foto en el explorador
- **THEN** la web la abre en la vista previa y atrás vuelve a la misma carpeta nativa

#### Scenario: Subida en curso
- **WHEN** la web está subiendo un archivo y el usuario va y vuelve entre el explorador y la web
- **THEN** la subida no se interrumpe

#### Scenario: Explorador sin abrir
- **WHEN** otra app comparte un archivo y el explorador pide la contraseña o está apagado
- **THEN** lo sube la web, como antes

## ADDED Requirements

### Requirement: Escritura comprobada en la app
Antes de cada petición que escriba con la clave de una carpeta o un archivo, y en cada reintento, la app MUST comprobar su camino de claves hasta la raíz propia, que todo está aceptado, los suelos de epoch con el llavero al día y que no hay una rotación pendiente. Si algo falla MUST NOT cifrar nada hacia ese destino. Las claves y los nonces MUST ser nuevos en cada creación. Lo que exija rotar claves SHALL rechazarse antes de cambiar nada y ofrecerse en la web.

#### Scenario: Carpeta revertida
- **WHEN** el servidor vuelve a servir la carpeta destino con una epoch anterior a su suelo
- **THEN** la app no envía nada cifrado para ella y avisa

#### Scenario: Mover quita acceso
- **WHEN** el usuario mueve un archivo fuera de una carpeta que compartió con alguien
- **THEN** no se mueve nada y la app ofrece hacerlo en la web, que actualiza las claves

#### Scenario: Compatibilidad con la web
- **WHEN** la app crea, renombra, mueve o sube algo
- **THEN** la web lo abre con el mismo formato, y al revés

### Requirement: Cambios en el explorador
El explorador SHALL crear carpetas, renombrar, mover con un selector propio, copiar, mandar a la papelera y destacar elementos propios, de uno en uno o con selección múltiple. Mover y mandar a la papelera SHALL poder deshacerse. Ante una respuesta perdida MUST sincronizar y comprobar si el cambio ya ocurrió antes de repetirlo. Un lote que falla SHALL decir cuántos elementos completó y reintentar solo el resto.

#### Scenario: Respuesta perdida al crear
- **WHEN** el servidor crea la carpeta pero la respuesta no llega
- **THEN** queda una sola carpeta

#### Scenario: Copia interrumpida
- **WHEN** la conexión se corta a mitad de copiar una carpeta y el usuario pulsa «Reintentar»
- **THEN** la copia continúa en la misma carpeta sin repetir lo ya copiado

#### Scenario: Deshacer con la carpeta borrada
- **WHEN** el usuario deshace un envío a la papelera y la carpeta del elemento también está en ella
- **THEN** el elemento vuelve a «Mi unidad»

### Requirement: Subidas desde el explorador
El explorador SHALL subir archivos y carpetas elegidos con el selector del sistema, cifrados por trozos en el teléfono, con cola, progreso, pausa, reintento y cancelación. Con un nombre repetido SHALL preguntar si reemplazar (nueva versión) o conservar ambos; una carpeta con el mismo nombre SHALL reutilizarse. Los errores de cuota y límites SHALL mostrarse con los textos de la web. La memoria usada MUST NOT depender del tamaño de los archivos.

#### Scenario: Corte de red
- **WHEN** la conexión se corta a mitad de una subida y vuelve
- **THEN** la subida continúa con los trozos que faltan y no se crea otro archivo

#### Scenario: Final sin respuesta
- **WHEN** el servidor completa la subida pero la respuesta no llega
- **THEN** la app comprueba que el archivo existe y no lo vuelve a subir

#### Scenario: El archivo cambia
- **WHEN** el archivo del teléfono cambia entre dos intentos o durante la subida
- **THEN** lo subido se descarta y se empieza con otra clave de contenido

### Requirement: Reanudar subidas tras cerrarse la app
La app SHALL reanudar las subidas nativas sin terminar cuando se vuelva a abrir el explorador, si conserva el permiso sobre el archivo y este no cambió. Si no, SHALL decirlo y permitir elegirlo de nuevo. El registro local MUST estar cifrado con una clave derivada de la clave maestra y MUST NOT contener claves de contenido. Una subida MUST NOT aplicarse a otra cuenta ni a otra sesión que la que la inició, salvo que sea del mismo usuario y conserve sus claves.

#### Scenario: Android cierra la app
- **WHEN** Android mata la app a mitad de una subida y el usuario la vuelve a abrir
- **THEN** la subida sigue donde estaba

#### Scenario: Archivo sin permiso
- **WHEN** el archivo venía de otra app y la app se cerró
- **THEN** la subida aparece interrumpida y pide elegir el archivo de nuevo

### Requirement: Copias y movimientos con lo vigente
Justo antes de cada movimiento la app MUST sincronizar el árbol, el llavero y las rotaciones pendientes. Tras cada uno SHALL mirar si el servidor marcó una rotación y avisar, también si el lote falla; si no puede preguntarlo SHALL decirlo y repetirlo al sincronizar. Al copiar MUST indicar la versión cuya clave envolvió, y MUST NOT dar por buena una copia que esa clave no abre. Lo que ya no existe MUST NOT contarse como enviado a la papelera ni ofrecer «Deshacer».

#### Scenario: El original cambia al copiar
- **WHEN** otro dispositivo sube una versión nueva justo antes de la copia
- **THEN** la app sincroniza y copia la versión nueva con su clave

#### Scenario: Servidor anterior
- **WHEN** el servidor no reconoce la versión de origen en la petición de copia
- **THEN** no se copia nada y la app ofrece hacerlo en la web

#### Scenario: Compartido durante un lote
- **WHEN** la carpeta de origen se comparte después de mover el primero de dos archivos
- **THEN** el segundo no se mueve

### Requirement: Registro y permisos de las subidas
La app MUST guardar los identificadores de cada intento de subida antes de pedir al servidor que la cree o la complete; si no puede guardarlos MUST NOT pedirlo. También SHALL guardar lo que no conserva permiso. Un guardado tardío MUST NOT recrear un registro borrado. Un permiso de lectura SHALL soltarse solo cuando ninguna cola de ninguna cuenta lo usa; si una no se puede leer, no se suelta ninguno.

#### Scenario: Teléfono sin espacio
- **WHEN** la cola no se puede guardar
- **THEN** no se crea nada en el servidor y la fila lo dice

#### Scenario: Selección cancelada
- **WHEN** el usuario elige archivos y cancela en la pregunta de duplicados
- **THEN** la app no conserva el permiso sobre ellos

### Requirement: Archivos de apps que no responden
Leer un archivo de otra app SHALL poder cortarse en cualquier momento y MUST fallar si pasa un plazo sin ningún avance. Una lectura lenta que avanza MUST NOT cortarse.

#### Scenario: Archivo en la nube
- **WHEN** la app que guarda el archivo lo entrega despacio pero sin pararse
- **THEN** la subida continúa hasta terminar

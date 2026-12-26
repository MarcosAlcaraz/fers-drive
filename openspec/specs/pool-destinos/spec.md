# pool-destinos Specification

## Purpose

Varios destinos agrupados en un pool (repartir, espejo o llenar en orden), réplicas con reparación, migración verificada y recuperable entre discos, tolerancia a discos que desaparecen o se cuelgan, y asistente y salud en el panel de admin. El servidor solo mueve blobs cifrados.

## Requirements

### Requirement: Pool de destinos con modos
El servidor SHALL agrupar los destinos activos miembros en un pool `spread` (por defecto: al miembro con más margen sobre su mínimo), `mirror` (2–4 copias en sistemas de archivos distintos) o `fill` (por prioridad, cada uno hasta su mínimo). Los destinos aislados MUST NOT recibir escrituras automáticas y MUST seguir sirviendo lo que tienen. El modo espejo MUST exigir tantos sistemas de archivos distintos entre los miembros como copias.

#### Scenario: Repartir
- **WHEN** el pool tiene dos miembros y uno tiene más espacio libre sobre su mínimo
- **THEN** la siguiente subida se escribe en ese miembro

#### Scenario: Llenar en orden
- **WHEN** el pool está en `fill` y el primer miembro aún tiene espacio sobre su mínimo
- **THEN** la subida va al primero aunque el segundo tenga más espacio libre

#### Scenario: Destino aislado
- **WHEN** un destino no es miembro del pool
- **THEN** no recibe subidas nuevas y sus archivos se siguen descargando

#### Scenario: Espejo en el mismo disco
- **WHEN** el admin pide espejo de 2 copias con dos destinos en el mismo sistema de archivos
- **THEN** el plan devuelve el error `mirror_needs_filesystems` y no se aplica

### Requirement: Réplicas y lecturas con reparación
En espejo, cada blob SHALL tener su copia principal más réplicas en miembros de sistemas de archivos distintos, creadas en segundo plano. Una lectura MUST usar otra copia si la principal falta, tiene otro tamaño o una cabecera ajena, y la copia mala MUST repararse desde una sana. Borrar una versión o un derivado MUST encolar el borrado de todas sus réplicas. Mientras falten copias, el panel MUST mostrar el pool degradado con el número de blobs afectados.

#### Scenario: Copia principal corrupta
- **WHEN** la copia principal de un blob en espejo está dañada y se descarga
- **THEN** la descarga es correcta desde la réplica y el mantenimiento repara la principal

#### Scenario: Sin espacio para la réplica
- **WHEN** crear una réplica dejaría el destino por debajo de su espacio libre mínimo
- **THEN** la réplica no se crea y el panel muestra el pool degradado

### Requirement: Migración verificada y recuperable
Los trabajos (`apply`, `rebalance`, `verify`) SHALL correr en segundo plano, uno a la vez, con ritmo limitado, reanudables y cancelables. Cada blob MUST copiarse, verificarse (sha256) y solo entonces cambiarse en la BD de forma condicional; la copia antigua se borra después por la cola. Una caída en cualquier paso MUST NOT perder la única copia ni dejar huérfanos tras reanudar. La migración MUST NOT necesitar claves: solo mueve blobs cifrados.

#### Scenario: Caída a mitad
- **WHEN** el proceso cae tras copiar, confirmar, verificar o cambiar un blob y luego se reanuda
- **THEN** el trabajo termina, todos los blobs se leen íntegros y no quedan temporales ni copias sin referencia

#### Scenario: Cancelar
- **WHEN** el admin cancela un trabajo a mitad
- **THEN** se detiene tras el blob en curso, limpia la copia a medias y cada blob sigue en un destino válido

#### Scenario: Vaciar un destino
- **WHEN** el admin aplica una configuración que vacía un destino
- **THEN** sus blobs pasan al pool verificados, el destino queda `retired` y sin blobs

### Requirement: Discos que desaparecen o se cuelgan
Toda E/S de un destino SHALL tener concurrencia acotada y plazos por turno y por llamada, por trozos en flujos y copias. Sin turno a tiempo MUST fallar con `busy` (503 reintentable) sin marcar el destino, y en descargas en pocos segundos. Solo un plazo vencido o un error confirmado por sondeo lo marcan; un sondeo correcto lo recupera. Un blob que necesita un destino no disponible MUST saltarse; el trabajo SHALL quedar en `waiting` al final de la pasada.

#### Scenario: Disco desenchufado durante la migración
- **WHEN** el destino de una migración pierde su marcador a mitad
- **THEN** el trabajo pasa a `waiting`, y al volver el marcador termina sin perder nada

#### Scenario: Origen colgado
- **WHEN** leer de un origen no responde en el plazo
- **THEN** el destino queda `io_timeout`, el trabajo espera y los demás destinos siguen respondiendo

#### Scenario: Escritura colgada
- **WHEN** una escritura en el destino no responde en el plazo
- **THEN** el destino queda `io_timeout` y el trabajo pasa a `waiting`

#### Scenario: Cola tras una llamada colgada
- **WHEN** una llamada espera turno detrás de otra que no responde
- **THEN** falla con `unavailable` en un tiempo acotado y la colgada sigue ocupando su turno hasta responder

#### Scenario: Carga sin avería
- **WHEN** una lectura no consigue turno de E/S a tiempo en un destino sano
- **THEN** responde `busy` y el destino sigue disponible

#### Scenario: Disco retirado y desconectado en el espejo
- **WHEN** el trabajo automático encuentra un blob cuyo único origen está en un disco retirado y desconectado
- **THEN** lo salta, los blobs posteriores reciben su réplica y el trabajo queda en espera con el saltado contado

#### Scenario: Copia larga que avanza
- **WHEN** una copia en el mismo destino tarda más que el plazo largo pero cada trozo responde a tiempo
- **THEN** termina y el destino no se marca

#### Scenario: Descarga con el disco muy cargado
- **WHEN** las comprobaciones de una descarga no consiguen turno en la espera interactiva
- **THEN** responde `busy` antes del plazo normal y el destino no se marca

### Requirement: Asistente y salud en el panel
El panel SHALL mostrar modo, espacio útil y estado del pool; por destino, estado, papel, espacio libre, uso con réplicas y última verificación; y el trabajo en curso. Un asistente (es/en) SHALL diagnosticar en solo lectura las rutas de `FD_STORAGE_MOUNTS`, dar de alta la elegida, elegir miembros, modo, copias, orden y destinos a vaciar, mostrar un plan con errores, avisos y volúmenes, y aplicarlo solo con contraseña + TOTP. La app MUST NOT montar ni formatear discos.

#### Scenario: Aplicar sin reautenticación
- **WHEN** el admin envía `PUT /api/admin/storage/pool` sin una reautenticación válida
- **THEN** el servidor responde `403 reauth_required` y no cambia nada

#### Scenario: Diagnóstico de rutas montadas
- **WHEN** una ruta de `FD_STORAGE_MOUNTS` no existe, se solapa o ya es destino
- **THEN** el asistente la muestra con ese estado y no permite añadirla

### Requirement: Quitar copias solo con las que quedan comprobadas
Un trabajo SHALL quitar solo réplicas a vaciar o sobrantes en miembros tras leer enteras las que quedan, contando sistemas de archivos distintos, no copias; MUST NOT quitar nada si faltan copias sanas, ni réplicas de aislados o de solo lectura. Al vaciar, la copia antigua MUST quitarse la última. Lo no quitable SHALL esperar con plazo creciente. La cola MUST NOT borrar una copia de un blob vivo sin otra presente: la aplaza sin contar intento.

#### Scenario: Principal en un disco desconectado
- **WHEN** en espejo el disco de la principal se desconecta y se aplica repartir solo con el de la réplica
- **THEN** la réplica no se quita

#### Scenario: Principal ausente
- **WHEN** falta el archivo de la principal y se pasa a repartir
- **THEN** la réplica no se quita y la principal se repara desde ella

#### Scenario: Disco desconectado durante un trabajo automático
- **WHEN** un miembro con réplicas deja de responder a mitad de un trabajo
- **THEN** sigue siendo miembro y conserva sus réplicas

#### Scenario: Destino a solo lectura o retirado sin sustituto
- **WHEN** un disco del espejo pasa a solo lectura, o a retirado sin otro disco para la copia
- **THEN** sus réplicas se quedan, se cuentan como no quitables y no se releen en cada pasada; cambiar el estado exige reautenticación

#### Scenario: Vaciado con promoción
- **WHEN** se vacía un destino promoviendo una réplica y hace falta otra copia nueva
- **THEN** la copia del destino vaciado no se encola para borrar hasta que la nueva existe y está comprobada

#### Scenario: La principal desaparece antes del borrado
- **WHEN** la cola va a borrar una réplica y la principal ya no está
- **THEN** no la borra y lo reintenta más tarde

#### Scenario: Dos copias en el mismo disco
- **WHEN** en espejo de 2 un blob tiene la principal y una réplica en el mismo sistema de archivos y hay otro disco
- **THEN** cuenta como una copia: se crea la del otro disco y se quita la del mismo disco

#### Scenario: Borrado aplazado
- **WHEN** la cola no encuentra otra copia presente de un blob vivo
- **THEN** aplaza la fila sin contar intento y la borra cuando vence el aplazamiento y hay otra copia

### Requirement: Referencia SHA-256 confirmada
El SHA-256 de referencia de un blob SHALL fijarse al publicarlo (derivados, importación, copia de una versión con referencia; subidas, en segundo plano con dos lecturas de su única copia que coinciden) o con dos lecturas que coinciden. Una lectura única MUST NOT convertirse en referencia ni usarse para reparar otras copias.

#### Scenario: Lectura pasajera mala al replicar
- **WHEN** un blob sin referencia se replica y la primera lectura del origen trae un byte cambiado
- **THEN** no se crea la réplica ni se guarda referencia; en el siguiente intento sí, con dos lecturas iguales

#### Scenario: Dos copias distintas sin referencia
- **WHEN** se verifica un blob sin referencia con dos copias distintas
- **THEN** no se repara ninguna y se informa

#### Scenario: Lectura mala al fijar la referencia de una subida
- **WHEN** al publicar una subida las dos lecturas de su copia no coinciden
- **THEN** no se guarda referencia

### Requirement: Vaciado completo y bloqueo de respaldos
Un trabajo que vacía destinos MUST NOT terminar mientras les quede algún blob o subida en curso: SHALL quedar en espera (`drain_pending`) con el número restante y el destino SHALL mostrarse «vaciándose». El trabajo MUST NOT borrar objetos directamente: todo borrado pasa por la cola (que respeta los respaldos), también una copia que no coincide al comprobarla. Reparar o sustituir una copia MUST hacerse de forma atómica.

#### Scenario: Subida en curso en el destino a vaciar
- **WHEN** al terminar la pasada queda una subida en curso en el destino a vaciar
- **THEN** el trabajo queda en `drain_pending` y, al completarse y retomarse, la mueve y termina

#### Scenario: Respaldo en curso
- **WHEN** hay un respaldo en curso y el destino tiene archivos previos sin usar de los objetos a copiar
- **THEN** no se borra nada: el idéntico a la referencia se adopta y el distinto se sustituye de forma atómica tras comprobar la copia nueva

#### Scenario: Copia escrita que no coincide
- **WHEN** la copia escrita en el destino no coincide al releerla
- **THEN** no se usa y se encola en `blob_deletions`

### Requirement: Barrido de copias huérfanas
El servidor SHALL revisar a diario, fuera del mantenimiento, los objetos de un destino sin fila, con la edad desde que se vieron así. A los 7 días, una copia de un blob vivo MUST leerse entera: con error u ocupado se deja; si coincide con la referencia SHALL adoptarse, con la fila del blob bloqueada, solo en un miembro activo de otro sistema de archivos (si no, se encola solo con otra copia comprobada); distinta, o sin blob vivo, se encola. MUST NOT borrar directamente.

#### Scenario: Objeto sin fila
- **WHEN** un destino tiene un objeto sin ninguna fila visto hace 7 días y otro visto hace menos
- **THEN** el primero se encola y se borra por la cola; el reciente y los vivos no se tocan, aunque su mtime sea antiguo

#### Scenario: Réplica sin fila tras restaurar
- **WHEN** tras restaurar un respaldo un destino conserva una réplica sin fila que coincide con la referencia y otro tiene una copia distinta
- **THEN** la primera se adopta como réplica y la distinta se encola para borrar

#### Scenario: Lectura fallida
- **WHEN** leer la copia sin fila falla o el disco está ocupado
- **THEN** ni se adopta ni se encola; se revisa en el siguiente barrido

#### Scenario: Blob borrado durante la lectura
- **WHEN** el blob se borra mientras se lee la copia a adoptar
- **THEN** no se crea la réplica

#### Scenario: Mismo sistema de archivos
- **WHEN** la copia sin fila está en el mismo sistema de archivos que la principal
- **THEN** no se adopta; se encola solo si la principal se lee entera y coincide

### Requirement: Discos automáticos bajo una raíz de discos
Con `FD_DISKS_ROOT` configurada, el asistente SHALL ofrecer como disco candidato cada subdirectorio inmediato con nombre válido, indicando si está montado, su espacio y su estado, con toda la E/S con plazo. Sin `FD_DISKS_ROOT`, el comportamiento MUST ser el anterior y `FD_STORAGE_MOUNTS` MUST seguir funcionando.

#### Scenario: Disco conectado
- **WHEN** un subdirectorio de la raíz de discos es un punto de montaje escribible sin marcador
- **THEN** el asistente lo muestra `ready` con su espacio y se puede añadir

#### Scenario: Instancia sin raíz de discos
- **WHEN** no hay `FD_DISKS_ROOT` ni `FD_STORAGE_MOUNTS`
- **THEN** el asistente no ofrece candidatas, los destinos no cambian y el panel muestra cómo instalar la parte del host

### Requirement: Nunca escribir en un disco sin montar
Un subdirectorio en el mismo sistema de archivos que la raíz de discos MUST mostrarse `not_mounted` y el servidor MUST NOT darlo de alta como destino ni escribir en él; tampoco la raíz de discos ni una ruta que la contenga.

#### Scenario: Disco desconectado
- **WHEN** un subdirectorio de la raíz de discos está vacío en el mismo sistema de archivos
- **THEN** sale `not_mounted`, el alta se rechaza y el directorio sigue vacío

### Requirement: Sin escrituras tras perder el marcador
Un destino de almacenamiento MUST NOT crear directorios en su raíz si su marcador ya no está (p. ej. el disco se desmontó y queda el punto de montaje vacío); la operación MUST fallar como no disponible.

#### Scenario: Disco desmontado bajo la app
- **WHEN** el disco de un destino desaparece y llega una escritura antes del siguiente sondeo
- **THEN** la escritura falla y no se crea `tmp/` ni `objects/` en el punto de montaje

### Requirement: Comando de etiquetado y aviso de primera instalación
El asistente (es/en) SHALL mostrar el comando exacto `fd-disk label` para el nombre elegido, ya que la app no puede etiquetar, montar ni formatear. Mientras haya un único destino y ningún dato, el panel SHALL proponer de forma descartable elegir dónde guardar los archivos; con datos o con varios destinos MUST NOT mostrarlo.

#### Scenario: Instalación nueva
- **WHEN** el admin abre el almacenamiento con un solo destino y cero bytes usados
- **THEN** ve el aviso y puede abrir el asistente o descartarlo

#### Scenario: Instancia en uso
- **WHEN** hay datos guardados
- **THEN** el aviso no aparece

### Requirement: Objetos que no son archivos normales
Al abrir un objeto de un destino, el servidor MUST NOT bloquearse ante un FIFO o dispositivo y MUST rechazar todo lo que no sea un archivo normal. El marcador que permite crear directorios en un destino MUST ser el de su id, y un respaldo MUST comprobar su propio marcador antes de crear directorios.

#### Scenario: FIFO plantado
- **WHEN** en la ruta de un objeto hay un FIFO
- **THEN** abrirlo falla enseguida sin leer

#### Scenario: Marcador de otro destino
- **WHEN** la raíz de un destino tiene el marcador de otro destino y falta un directorio
- **THEN** la escritura falla sin crear directorios

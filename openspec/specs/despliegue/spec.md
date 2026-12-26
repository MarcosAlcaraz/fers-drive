# despliegue Specification

## Purpose

Despliegue de una instancia desde un clon del repositorio con script, salud comprobada y vuelta atrás a un commit anterior, con la configuración de la instalación fuera del repo; respaldo configurable por CLI sin sesión web, con la misma validación y auditoría que el panel; convivencia con una pasarela de acceso (Cloudflare Access) delante y sin efectos en otros servicios del servidor.

## Requirements

### Requirement: Despliegue reproducible con vuelta atrás
La instalación SHALL desplegarse desde un clon del repositorio con un script que fije el commit (`checkout --detach <ref>`), reconstruya la imagen, levante los servicios y espere a que `GET /api/health` responda. El script MUST guardar el commit anterior y, si la app no queda sana, MUST indicar el comando para volver a él. Desplegar o volver atrás MUST NOT borrar los datos ni la BD.

#### Scenario: Despliegue sano
- **WHEN** el operador ejecuta el script con un ref válido
- **THEN** la app queda en ese commit, `/api/health` responde `ok` y el commit anterior queda guardado

#### Scenario: Despliegue fallido
- **WHEN** la app no responde sana tras desplegar
- **THEN** el script termina con error e imprime el comando que vuelve al commit anterior, sin tocar los datos

### Requirement: Configuración de la instalación fuera del repositorio
El repositorio MUST NOT contener rutas, hostnames ni secretos de una instalación concreta en el código, el Compose de ejemplo, el script de despliegue de ejemplo ni la guía de despliegue genérica. La configuración específica (`.env`, override de Compose, script de despliegue) SHALL vivir fuera del repo y solo documentarse con marcadores (p. ej. `drive.example.com`); el repo SHALL ofrecer un ejemplo genérico del script y una guía de autoalojamiento (`docs/despliegue.md`).

#### Scenario: Ejemplo genérico
- **WHEN** alguien revisa `deploy/deploy.example.sh`, el Compose de ejemplo y `docs/despliegue.md`
- **THEN** no contienen rutas, nombres de host ni hostnames de la instancia del propietario, ni secretos

### Requirement: Respaldo configurable sin la web
El operador con acceso al servidor SHALL poder listar, añadir, activar, desactivar y quitar destinos de respaldo y ver y cambiar la configuración de respaldo desde la CLI, sin sesión de admin. La CLI MUST aplicar la misma validación que el panel (raíz validada y marcada como en el alta; configuración con el mismo esquema) y MUST auditar cada cambio con el evento del endpoint equivalente y el actor `cli`. Una entrada rechazada MUST NOT guardar ni auditar nada.

#### Scenario: Respaldo nocturno por CLI
- **WHEN** el operador ejecuta `backup destination add HDD /backup` y `backup config set --daily 02:00 --timezone UTC --db-retention-days 14`
- **THEN** existe un destino activo con su marcador `.fers-drive-backup`, `backup config show` muestra «diario a las 02:00 (UTC)», 14 días y el próximo respaldo a las 02:00 UTC, y la auditoría tiene `backup_destination_created` y `backup_config_updated` con `actor: cli`

#### Scenario: Ruta o valores no válidos
- **WHEN** el operador intenta añadir una ruta relativa, inexistente, del sistema (`/etc`), dentro del almacenamiento o ya usada por otro destino, o fijar `--daily 25:00`, una zona inexistente, 0 días de retención o más de 8 copias en paralelo
- **THEN** la CLI termina con error, no se crea ni cambia nada y no hay entradas nuevas en la auditoría

### Requirement: Configuración aplicada en caliente
El servidor en marcha MUST aplicar la configuración de respaldo y los destinos cambiados por la CLI sin reiniciarse.

#### Scenario: Cambio con el servidor en marcha
- **WHEN** el operador cambia la hora del respaldo con la CLI mientras la app corre
- **THEN** el siguiente respaldo programado usa la hora nueva sin reiniciar la app

### Requirement: Salud verificable
La app SHALL exponer `GET /api/health` sin autenticación, y el despliegue SHALL publicarla solo en loopback del host (el acceso externo pasa por el túnel). La documentación de la instalación SHALL indicar cómo comprobar salud, estado de los contenedores, registros, uso de recursos frente a los límites y el commit desplegado.

#### Scenario: Comprobación local
- **WHEN** el operador pide `http://127.0.0.1:<puerto>/api/health` en el servidor
- **THEN** recibe `{"status":"ok","version":…}` aunque haya una pasarela de acceso delante del hostname público

### Requirement: Convivencia con una pasarela de acceso
Con una pasarela de acceso delante (p. ej. Cloudflare Access) que redirige a su login cuando su sesión caduca, la web MUST NOT tratar esa redirección como un error de red reintentable: las peticiones a la API MUST detectarla y recargar la página como mucho una vez cada 30 s, y las navegaciones MUST llegar a la red para que la pasarela pueda pedir identificarse (el shell en caché solo sin conexión o con el servidor caído). El manifest de la PWA MUST pedirse con credenciales.

#### Scenario: Sesión de la pasarela caducada
- **WHEN** una llamada a `/api/*` recibe la redirección de la pasarela
- **THEN** falla con `gateway_redirect` sin reintentos y la página se recarga una sola vez; la navegación de la recarga recibe la redirección y el navegador muestra el login de la pasarela

#### Scenario: Sin conexión
- **WHEN** el navegador navega a una ruta de la app sin red
- **THEN** el service worker sirve el shell en caché

### Requirement: Sin efectos en otros servicios
El despliegue MUST NOT modificar otros servicios del servidor (otros contenedores, sus respaldos, sus tareas programadas) ni otros hostnames del proxy o túnel, y la app MUST NOT acceder a Docker. El respaldo programado SHALL poder fijarse en una ventana que no coincida con los respaldos de los demás servicios del host y SHALL ser la única escritura de la app en el disco de respaldo.

#### Scenario: Ventana del respaldo
- **WHEN** el operador fija el respaldo diario a una hora libre de las tareas de los demás servicios del host
- **THEN** el respaldo corre a esa hora y fuera de esa ventana la app no toca el disco de respaldo

#### Scenario: Otros hostnames
- **WHEN** se añade el hostname de la app al proxy o túnel del host y se recarga
- **THEN** los demás hostnames responden igual que antes

### Requirement: Límites del contenedor frente a sus vecinos
El Compose de ejemplo SHALL pasar al contenedor todas las variables de límites que documenta la guía (también `FD_ANON_MAX_PENDING_BYTES`) y MUST, además de acotar la CPU (`cpus`) y la memoria, dar al contenedor de la app un peso de CPU (`cpu_shares`) configurable por `.env` y por defecto menor que el de los demás contenedores (1024), de modo que con el host lleno la app ceda la CPU a otros servicios sin perder rendimiento cuando el host está libre.

#### Scenario: Tope anónimo aplicado
- **WHEN** el `.env` fija `FD_ANON_MAX_PENDING_BYTES=2000000000`
- **THEN** el contenedor arranca con ese valor y no con el de por defecto

#### Scenario: Peso de CPU por debajo de los vecinos
- **WHEN** se despliega con el Compose de ejemplo sin fijar `FD_CPU_SHARES`
- **THEN** el contenedor de la app tiene `cpu_shares` 512, menos que el valor por defecto de los demás contenedores (1024; en cgroup v2 con runc ≥ 1.3, `cpu.weight` ≈ 59 frente a 100)

### Requirement: Montaje automático de discos etiquetados en el host
El repositorio SHALL incluir un instalador idempotente del host con `--dry-run`, `--root`, `--status` y `--uninstall` que deje el directorio de discos como montaje compartido y monte cada sistema de archivos con etiqueta `FDRIVE-<nombre>` en `<dir>/<nombre>` con `nosuid,nodev,noexec,noatime`, ligado al dispositivo, sin entradas en fstab y sin que el arranque espere a un disco ausente. El contenedor MUST seguir sin capacidades ni dispositivos.

#### Scenario: Raíz falsa
- **WHEN** se ejecuta el instalador dos veces con `--root` y luego `--uninstall`
- **THEN** la segunda pasada no cambia ningún archivo y la desinstalación no deja archivos, sin ejecutar `systemctl` ni `udevadm`

### Requirement: Ayudante de discos que nunca formatea
Un ayudante SHALL listar discos en solo lectura y etiquetarlos sin formatear, negándose con dispositivos montados o del disco del sistema; formatear MUST quedar como paso manual documentado.

#### Scenario: Etiquetar el disco del sistema
- **WHEN** se pide etiquetar una partición del disco que contiene `/`
- **THEN** el ayudante se niega sin ejecutar nada

### Requirement: Solo discos autorizados y ajenos a fstab
El ayudante del host MUST montar solo sistemas de archivos cuyo UUID esté en la lista de autorizados, que añaden `fd-disk label` y `fd-disk allow` y quita `fd-disk forget`. Ni el ayudante ni `fd-disk` MUST tocar un dispositivo referenciado en `/etc/fstab` o `/etc/crypttab` por UUID, PARTUUID, LABEL, PARTLABEL o ruta.

#### Scenario: Disco sin autorizar
- **WHEN** se conecta un disco con etiqueta FDRIVE- cuyo UUID no está autorizado
- **THEN** no se monta y el registro indica el comando `fd-disk allow`

#### Scenario: Disco de fstab
- **WHEN** se pide etiquetar o se conecta un disco que aparece en fstab por su etiqueta
- **THEN** `fd-disk` se niega y el ayudante no lo monta

### Requirement: Rutas del host de confianza
El instalador MUST dejar el directorio de discos en root:root 0755 y negarse si él o un ancestro es un enlace, no es de root o es escribible por otros, o si tiene contenido distinto de subdirectorios vacíos. El ayudante MUST negarse a montar sobre un punto de montaje que sea un enlace, no sea de root o no esté vacío, y MUST cambiar el dueño de un disco nuevo solo tras comprobar que en el punto está montado ese dispositivo.

#### Scenario: Punto de montaje enlace
- **WHEN** el punto de montaje de un disco autorizado es un enlace simbólico
- **THEN** el ayudante no monta nada

#### Scenario: Nada montado tras systemd-mount
- **WHEN** tras pedir el montaje no hay nada montado en el punto
- **THEN** no se cambia el dueño de nada

### Requirement: Discos de unidades de systemd y dispositivos virtuales
El ayudante del host y `fd-disk` MUST NOT tocar un dispositivo que designe el `What=` de una unidad `.mount` de systemd (archivo, drop-in o unidad cargada, salvo las del propio directorio de discos), y MUST interpretar las especificaciones de fstab y crypttab con escapes octales, comillas, UUID sin distinguir mayúsculas e `ID=`. El ayudante MUST ignorar los dispositivos `loop`, `nbd`, `zram` y `ram`.

#### Scenario: Unidad de montaje del sistema
- **WHEN** un disco autorizado aparece en el `What=` de una unidad `.mount` de `/etc/systemd/system`
- **THEN** el ayudante no lo monta y `fd-disk label` se niega

#### Scenario: fstab con escapes
- **WHEN** fstab nombra la partición por `PARTLABEL=pool\040part` y la partición se llama «pool part»
- **THEN** el disco se considera del sistema y no se monta

### Requirement: Reversión del dueño
Tras cambiar el dueño de un disco nuevo, el ayudante MUST volver a comprobar que en el punto de montaje sigue montado ese dispositivo y, si no, MUST devolver el directorio a root 0755.

#### Scenario: Desmontado justo después
- **WHEN** el disco se desmonta entre el cambio de dueño y la comprobación
- **THEN** el punto de montaje vuelve a root 0755 y el servicio termina con error

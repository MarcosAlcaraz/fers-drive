# Autoalojar Fer's Drive

Guía para instalar y operar una instancia propia con Docker Compose. Los valores son ejemplos: sustituye `drive.example.com`, `turnstile-drive.example.com`, `/opt/fers-drive` y los puertos por los tuyos. La referencia de cada variable está en [`.env.example`](../.env.example) y en la [tabla de configuración](../README.es.md#configuración).

## Requisitos

- Linux con Docker y Compose v2. Imagen `linux/amd64` o `linux/arm64`.
- 2 CPU y 2 GB de memoria para la app (ajustable), más PostgreSQL.
- Un proxy inverso o túnel con HTTPS delante (Caddy, nginx, Traefik, Cloudflare Tunnel…). La app escucha solo en `127.0.0.1`.
- Espacio en disco para los archivos cifrados (por defecto, tope de 150 GB y 50 GB libres como mínimo; ajustable).

## Estructura recomendada

| Elemento | Ejemplo |
| --- | --- |
| Directorio de la instancia | `/opt/fers-drive/` (del usuario que despliega, permisos 750) |
| Código | `/opt/fers-drive/src/`: clon de este repositorio, desplegado con `git checkout --detach <ref>` |
| Configuración y secretos | `/opt/fers-drive/.env` (permisos 600). **No va al repositorio ni al respaldo**: guarda una copia aparte |
| Archivos cifrados | `/opt/fers-drive/data/` (`FD_DATA_DIR`, uid 1000), visto como `/data` en el contenedor |
| PostgreSQL | `/opt/fers-drive/db/` (`FD_DB_DIR`) |
| Override de Compose | `/opt/fers-drive/compose.override.yml`: tus volúmenes extra (respaldo, más discos, importación) |
| Script de despliegue | `/opt/fers-drive/deploy.sh`, copia de [`deploy/deploy.example.sh`](../deploy/deploy.example.sh) |

Atajo usado en esta guía (desde `/opt/fers-drive`):

```bash
dc() { docker compose -p fers-drive --env-file .env -f src/docker-compose.example.yml -f compose.override.yml "$@"; }
```

## Primera instalación

```bash
sudo install -d -o "$USER" -m 750 /opt/fers-drive && cd /opt/fers-drive
git clone <URL de este repositorio> src
cp src/.env.example .env && chmod 600 .env
cp src/deploy/deploy.example.sh deploy.sh && chmod +x deploy.sh
install -d -m 700 data db && sudo chown 1000:1000 data
printf 'services: {}\n' > compose.override.yml
```

Edita `.env`:

```bash
FD_POSTGRES_PASSWORD=<openssl rand -hex 24>
FD_SERVER_SECRET=<openssl rand -base64 48>
FD_TOTP_ENC_KEY=<openssl rand -hex 32>
FD_PUBLIC_URL=https://drive.example.com
FD_DATA_DIR=/opt/fers-drive/data
FD_DB_DIR=/opt/fers-drive/db
FD_HTTP_PORT=3000
FD_HSTS_MAX_AGE=31536000          # cuando todo vaya por HTTPS
FD_SOURCE_URL=                    # ver «Código fuente» abajo
```

Guarda **fuera de línea** (gestor de contraseñas o papel) `FD_SERVER_SECRET` y `FD_TOTP_ENC_KEY`: sin `FD_SERVER_SECRET` no se puede verificar ni restaurar un respaldo, y quien tenga el disco de respaldo y el secreto podría fabricar un respaldo válido.

Arranca y crea el admin:

```bash
./deploy.sh                                      # construye, levanta y espera a /api/health
dc exec app node dist/cli.js create-admin admin  # imprime el enlace de configuración (un solo uso, 7 días)
```

Abre el enlace, elige la contraseña, guarda la clave de recuperación y activa el TOTP (obligatorio para el admin). Las migraciones de la BD se aplican solas al arrancar.

### Con la imagen publicada (opcional)

Si el proyecto publica imágenes en GHCR, puedes evitar compilar: en `.env`, `FD_IMAGE=ghcr.io/<propietario>/<repositorio>:<versión>` y despliega con `dc pull app && dc up -d --no-build`. La marca del manifest PWA de la imagen es la de por defecto; la de la instancia se sigue aplicando en ejecución (`/api/instance`).

## Proxy inverso o túnel

- `FD_PUBLIC_URL`: la URL pública exacta (`https://drive.example.com`).
- `FD_TRUST_PROXY`: la IP o CIDR **desde la que el contenedor ve llegar al proxy**, como `/32`. Con el proxy en el host y el puerto publicado, es la puerta de enlace de la red del proyecto: `docker network inspect fers-drive_default --format '{{json .IPAM.Config}}'` → `Gateway`. No uses un número de saltos ni `true` (confían en cualquier conexión directa; el panel lo avisa) ni la subred entera (incluye a los demás contenedores). Solo es seguro si el puerto de la app no es accesible sin pasar por el proxy.
- `FD_CLIENT_IP_HEADER`: la cabecera con la IP real si tu proxy la pone siempre (p. ej. `cf-connecting-ip` con Cloudflare). Para comprobarlo: `dc logs --since 10m app | grep remoteAddress` debe mostrar IP públicas, no la de la puerta de enlace.
- Tamaño de petición: las subidas van en trozos de ≤ 50 MB, así que funcionan detrás de túneles que cortan a 100 MB. Si tu proxy limita el cuerpo, permite al menos 64 MB.
- No reescribas `Host` (la app lo usa para el origen de Turnstile) y no almacenes en caché `/api/*`.

Ejemplo con Caddy:

```
drive.example.com {
  reverse_proxy 127.0.0.1:3000
}
```

Ejemplo con Cloudflare Tunnel (`config.yml` de `cloudflared`), antes de la regla final:

```yaml
ingress:
  - hostname: drive.example.com
    service: http://127.0.0.1:3000
  - service: http_status:404
```

Al añadir el hostname a un proxy o túnel compartido, comprueba después que los demás hostnames siguen respondiendo igual.

## Código fuente (AGPLv3 §13)

La AGPLv3 obliga a ofrecer el código a quien usa la instancia por la red. El pie de todas las páginas enlaza a «Código fuente» (sección de «Acerca de»):

- con `FD_SOURCE_URL`, al código que indiques: idealmente la etiqueta o el commit exacto que despliegas (`https://github.com/<tú>/<fork>/tree/v0.1.0`);
- sin `FD_SOURCE_URL`, al repositorio de referencia como «versión sin modificar», con un aviso de que una versión modificada debe publicar su código. El estado del panel muestra `source_url_missing`.

Si cambias el código (aunque sea un texto), publica tu versión y configura `FD_SOURCE_URL`. La atribución «Fer's Drive, por Fernando Alcaraz» no se puede quitar (término 7(b), [LICENSE-ADDITIONAL-TERMS.md](../LICENSE-ADDITIONAL-TERMS.md)).

## Turnstile (opcional)

Cloudflare Turnstile en login, registro, recuperación y solicitudes de archivos. Recomendado en un **origen dedicado**, otro hostname que llega a la misma app (la app solo sirve allí el widget):

1. En Cloudflare → Turnstile → *Add widget*: modo *Managed*, hostnames `turnstile-drive.example.com` y `drive.example.com` (reserva para el modo de compatibilidad). Usa un subdominio de primer nivel si dependes del certificado universal de Cloudflare.
2. Enruta `turnstile-drive.example.com` a la misma app sin reescribir `Host` (otra entrada del proxy o túnel).
3. En `.env`: `FD_TURNSTILE_SITE_KEY`, `FD_TURNSTILE_SECRET` (secreta: nunca al repositorio) y `FD_TURNSTILE_ORIGIN=https://turnstile-drive.example.com`. La app no arranca si el origen tiene ruta, coincide con `FD_PUBLIC_URL`, es `http` con una URL pública `https` o faltan las claves.
4. Comprueba:
   ```bash
   curl -sI https://turnstile-drive.example.com/turnstile.html | grep -i content-security-policy
   curl -s -o /dev/null -w '%{http_code}\n' https://turnstile-drive.example.com/api/health   # 404
   curl -s -o /dev/null -w '%{http_code}\n' https://drive.example.com/turnstile.html          # 404
   ```
   Abre la web y comprueba en la consola del navegador que `navigator.serviceWorker.controller` no es `null`: sin Service Worker, los vídeos se descargan enteros antes de reproducirse.

   En **Panel → Estado y seguridad**, «Turnstile» debe decir «activo en un origen dedicado».

## Cloudflare Access (opcional)

Para tener la instancia cerrada mientras la pruebas, puedes poner Cloudflare Access (aplicación *self-hosted* con política por email) delante. La app lo tolera: al caducar la sesión de Access recarga la página una vez para que Access pida identificarse, y el manifest se pide con credenciales. Ten en cuenta:

- Los enlaces de configuración e invitación llevan el token tras `#`, que se pierde al pasar por el login de Access: identifícate primero en la instancia y luego abre el enlace en la misma ventana.
- No protejas el origen de Turnstile con Access (o añade un *Bypass*), o el widget no carga.
- Para enlaces públicos y solicitudes con terceros, añade un *Bypass* para `/s/*`, `/r/*`, `/api/public/*`, `/api/instance`, `/api/auth/config`, `/api/about`, `/api/notice`, `/about`, `/index.html` (el Service Worker la precarga y sin ella no se instala), `/assets/*`, `/sw.js`, `/manifest.webmanifest`, `/turnstile.html` (modo de compatibilidad) y los iconos, o retira Access al abrir la instancia.

## Abrir la instancia a usuarios

Antes de invitar a usuarios en los que no confías del todo, revisa **Panel → Estado y seguridad** (debe quedar sin errores) y ajusta los topes para que ni uno solo ni todos juntos puedan llenar el disco o la memoria:

| Variable | Valor orientativo | Por qué |
| --- | --- | --- |
| `FD_DEFAULT_QUOTA_BYTES` | `10000000000` (10 GB) | La suma de cuotas e invitaciones pendientes debe quedar por debajo de `FD_STORAGE_MAX_GB` con margen (el panel avisa con `quota_overcommit`) |
| `FD_UPLOAD_MAX_PENDING_BYTES` | ≤ la cuota | Las subidas a medias reservan espacio |
| `FD_MAX_FILE_BYTES` | `5000000000` (5 GB) | Un solo archivo no ocupa media cuota de golpe |
| `FD_MAX_NODES_PER_USER` | `20000` | Acota el árbol, la rotación de claves y el índice de búsqueda |
| `FD_ANON_MAX_PENDING_BYTES` | `2000000000` (2 GB) | Bytes en subida de remitentes anónimos entre todas las solicitudes |
| `FD_ARGON2_CONCURRENCY` | `2` (por defecto) | Logins a la vez; el resto espera o recibe `503` |

Completa también el **aviso de privacidad** (Panel → Aviso: el estado marca los `[[marcadores]]` sin completar), configura un destino de respaldo y, si hace falta cerrar rápido, usa el **modo «solo admin»** (panel o `node dist/cli.js access-mode admin-only`).

## Desplegar y volver atrás

```bash
./deploy.sh            # origin/main
./deploy.sh v0.1.0     # una etiqueta, rama o commit
./deploy.sh "$(cat .previous-commit)"   # volver al anterior
```

El script fija el ref en `src/`, guarda el commit anterior en `.previous-commit`, reconstruye la imagen, levanta los servicios y espera a `/api/health` (60 s); si no queda sana, imprime el comando para volver. Las migraciones solo avanzan: antes de desplegar una versión con migraciones, haz un respaldo (`backup now`); si vuelves a un commit anterior a una migración ya aplicada, restaura ese respaldo o despliega un arreglo hacia delante.

## Salud y registros

```bash
curl -fsS http://127.0.0.1:3000/api/health   # {"status":"ok","version":"…"}
dc ps                                        # estado y healthcheck
dc logs --tail=200 -f app                    # registros JSON (sin contenido ni nombres de archivo)
docker stats --no-stream                     # CPU y memoria frente a los límites
git -C src log --oneline -1                  # commit desplegado
```

## Respaldos

1. Crea un directorio en el disco de respaldo, del uid 1000 y fuera de `data/`: `sudo install -d -o 1000 -g 1000 -m 700 /media/respaldo/fers-drive`.
2. Móntalo en el contenedor desde el override:
   ```yaml
   services:
     app:
       volumes:
         - /media/respaldo/fers-drive:/backup
   ```
   y recrea la app (`dc up -d app`).
3. Configúralo (o desde **Panel → Respaldos**):
   ```bash
   dc exec app node dist/cli.js backup destination add Respaldo /backup
   dc exec app node dist/cli.js backup config set --daily 02:00 --timezone UTC --db-retention-days 14
   dc exec app node dist/cli.js backup now
   dc exec app node dist/cli.js backup verify
   ```

Elige una hora que no coincida con los respaldos u otras tareas pesadas de los demás servicios del host: el programador solo consulta la BD y la app no toca el disco de respaldo fuera de esa ventana. Si el disco no está montado (falta el marcador `.fers-drive-backup`), el respaldo falla sin escribir nada y el panel lo avisa. Los respaldos van firmados con una clave derivada de `FD_SERVER_SECRET`.

Para restaurar, sigue [Restaurar paso a paso (Docker)](../README.es.md#restaurar-paso-a-paso-docker) usando `dc`. Después, **avisa a los usuarios**: sus dispositivos verán las claves del respaldo como una posible reversión y bloquearán lo afectado hasta que, en cada dispositivo, usen Ajustes → «Olvidar las referencias de claves de este dispositivo (solo tras restaurar un respaldo)» ([criptografia.md](criptografia.md) §2.18).

## Importar un disco USB (admin)

Montar discos es tarea del operador; la app solo lee la ruta indicada.

1. Identifica la partición (`lsblk -f`) y móntala de solo lectura en una ruta dedicada, fuera de `data/` y del respaldo: `sudo mount -o ro,nosuid,nodev,noexec /dev/sdX1 /media/fd-import/usb1`.
2. Override: `- /media/fd-import/usb1:/import/usb1:ro`; en `.env`: `FD_IMPORT_ROOTS=usb1=/import/usb1` (opcional `FD_IMPORT_MBPS`). `dc up -d app`.
3. **Admin → Importar** (reautenticación), elige qué importar y acepta la importación al terminar.
4. Quita la línea del override y `FD_IMPORT_ROOTS`, `dc up -d app` y desmonta.

Una llamada colgada en el kernel (disco que no responde) no se puede cancelar: si el disco se queda colgado, desmóntalo y reinicia el contenedor de la app.

## Discos automáticos (recomendado)

Con una instalación de una sola vez en el host, un disco con la etiqueta `FDRIVE-<nombre>` se monta solo al conectarlo y aparece en **Admin → Almacenamiento → Asistente**: sin editar archivos ni recrear el contenedor. El contenedor sigue sin privilegios (`cap_drop: ALL`, sin acceso a dispositivos): **la app nunca monta, etiqueta ni formatea discos**; lo hace el host.

Cómo funciona: el host monta cada disco en `<dir>/<nombre>` (por defecto `/srv/fdrive-disks`); ese directorio es un montaje compartido y el contenedor lo ve en `/disks` con propagación `rslave`, así que los discos que se montan o desmontan después aparecen y desaparecen solos. La app (`FD_DISKS_ROOT=/disks`) ofrece cada subdirectorio, pero **solo si es un punto de montaje** (otro sistema de archivos que `/disks`): un disco desconectado deja un directorio vacío del disco del sistema, que sale «Sin montar» y donde nunca se escribe (además es de root y 0755, y cada destino lleva su marcador `.fers-drive-target`).

1. **Instalar la parte del host** (systemd y udev; una vez). Primero mira qué haría y el estado actual, sin cambiar nada:
   ```bash
   sudo deploy/host/install-disks.sh --status     # solo lectura
   deploy/host/install-disks.sh --dry-run          # lo que escribiría y ejecutaría
   sudo deploy/host/install-disks.sh               # instala (idempotente)
   ```
   El directorio de discos debe ser nuevo (o tener solo subdirectorios vacíos), queda siempre en root:root 0755 y ni él ni sus ancestros pueden ser enlaces o escribibles por otros usuarios. Instala una unidad `.mount` que monta el directorio de discos sobre sí mismo con propagación compartida, una regla udev que, para cada sistema de archivos con etiqueta `FDRIVE-*`, arranca `fd-disk-mount@<dispositivo>.service`, el ayudante que, si el disco está autorizado, lo monta con `systemd-mount` (`nosuid,nodev,noexec,noatime`), y la orden `fd-disk`. No toca `/etc/fstab`: el arranque nunca espera a un disco que falta, y al desconectar un disco su montaje se quita solo. Opciones: `--disks-dir`, `--uid`/`--gid` (dueño de un disco nuevo y vacío al montarlo la primera vez; 1000 = usuario `node` de la imagen) y `--uninstall`.
2. **Activarlo en Compose**, en el `.env`:
   ```bash
   FD_DISKS_DIR=/srv/fdrive-disks
   COMPOSE_FILE=docker-compose.example.yml:deploy/compose.disks.yml
   ```
   y `docker compose up -d app` (recrea la app una vez). Sin estas líneas todo sigue como antes. Si usas `-f`, añade `-f deploy/compose.disks.yml`.
3. **Etiquetar el disco** (no borra nada; se niega con discos montados o del sistema):
   ```bash
   sudo fd-disk list                       # solo lectura: dispositivo, sistema de archivos, etiqueta, tamaño
   sudo fd-disk label /dev/sdX1 disco1     # pide confirmación; --dry-run solo muestra la orden
   sudo fd-disk allow /dev/sdX1            # en vez de label, si ya tiene etiqueta FDRIVE-<nombre>
   ```
   **Solo se montan los discos autorizados**: `label` y `allow` anotan el UUID del sistema de archivos en `/etc/fers-drive/disks.allow` (`fd-disk forget` lo quita). Un disco que aparece en `/etc/fstab`, `/etc/crypttab` o en una unidad `.mount` de systemd (sistema, otros discos del host) nunca se etiqueta ni se monta aquí, y reemplazar una etiqueta que no sea `FDRIVE-*` exige `--force`. La lista no es autenticación: evita montar discos por error, pero quien tenga acceso físico y conozca un UUID autorizado puede imitarlo. Sistemas de archivos admitidos: ext4, xfs y btrfs. El nombre: minúsculas, números, `-` y `_`, hasta 9 caracteres (5 en xfs).
4. **Conectarlo**: se monta en `/srv/fdrive-disks/disco1` y el asistente lo muestra «Listo para añadir» con su espacio. Añádelo, elige el modo del pool (repartir, espejo o llenar en orden), revisa el plan y aplícalo con contraseña + TOTP.

> **Formatear es aparte y BORRA TODO EL DISCO.** `fd-disk` nunca formatea. Solo con un disco nuevo o que quieras vaciar, y tras comprobar tres veces el dispositivo con `fd-disk list` (un error aquí borra otro disco, incluido el del sistema):
>
> ```bash
> sudo mkfs.ext4 -L FDRIVE-disco1 /dev/sdX1    # ⚠ DESTRUCTIVO: borra todo lo que hay en /dev/sdX1
> ```
>
> Un disco recién formateado y vacío pasa al uid de la app al montarlo la primera vez. Un disco con datos no se toca: el asistente lo muestra «Sin permiso de escritura»; crea dentro una carpeta del uid 1000 y usa la alternativa manual de abajo, o vacíalo.

Un espejo exige discos físicos distintos: dos particiones del mismo disco cuentan como sistemas de archivos distintos, pero fallan juntas (`lsblk -no PKNAME /dev/sdX1` muestra el disco físico).

## Añadir un disco a mano (alternativa)

Sigue funcionando para rutas que no estén bajo la raíz de discos.

1. Diagnóstico de solo lectura:
   ```bash
   lsblk -f
   findmnt -no SOURCE,TARGET,FSTYPE,OPTIONS /media/disco2
   stat -c '%d %n' /media/disco2 /opt/fers-drive/data      # mismo número = mismo sistema de archivos
   lsblk -no PKNAME "$(findmnt -no SOURCE /media/disco2)"    # disco físico (espejo: distintos)
   ```
   Un espejo en el mismo disco físico (aunque sean particiones distintas) no protege de nada.
2. Monta la partición con `nosuid,nodev,noexec` (en `/etc/fstab` por `UUID=` con `nofail`) y crea un directorio dedicado: `sudo install -d -o 1000 -g 1000 -m 700 /media/disco2/fers-drive`.
3. Override: `- /media/disco2/fers-drive:/disks/disco2`; en `.env`: `FD_STORAGE_MOUNTS=disco2=/disks/disco2`. `dc up -d app`.
4. **Admin → Almacenamiento → Asistente de configuración**: añade el disco, elige el modo del pool, revisa el plan y aplícalo con contraseña + TOTP.

Si un disco se desconecta, sus archivos dejan de leerse (salvo copia en espejo) y las migraciones lo saltan y reintentan; al volver a montarlo en la misma ruta (con los discos automáticos, al reconectarlo), el marcador `.fers-drive-target` lo identifica. Nunca borres el marcador ni copies a mano entre destinos.

**Primera instalación**: mientras haya un solo destino y ningún archivo, el panel de almacenamiento propone «Elige dónde guardar los archivos»: quedarte con `/data/storage` o elegir un disco detectado en el asistente (añádelo y deja solo ese disco en el pool). Desaparece al descartarlo o en cuanto hay datos.

## Convivir con otros servicios

- El Compose de ejemplo limita la app a `FD_CPU_LIMIT` CPU y `FD_MEM_LIMIT` de memoria, con un peso de CPU (`FD_CPU_SHARES=512`) menor que el de los demás contenedores: con el host lleno, cede.
- Restricciones del contenedor: `cap_drop: ALL`, `read_only`, `no-new-privileges`, `pids_limit` y registros rotados.
- La app no accede a Docker ni modifica otros servicios. Los límites por usuario (subidas simultáneas, ancho de banda, peticiones) se ajustan en caliente en **Admin → Límites de uso**.
- Para medir el impacto antes de abrir, usa el [generador de carga](../tools/load/README.md) contra una instancia de pruebas, nunca contra producción.

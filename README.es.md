# Fer's Drive

Servicio de archivos autoalojado, estilo Google Drive, **cifrado de extremo a extremo** y de **código abierto** (AGPLv3). Cualquiera puede clonarlo, desplegarlo y personalizarlo (nombre, logo, color); conserva unos créditos discretos a su autor.

[English](README.md) · **Español**

**Estado:** versión 0.2.0: cuentas por invitación con TOTP, explorador estilo Drive, subidas reanudables, papelera, versiones y cuotas, compartir con usuarios, enlaces públicos y solicitudes de archivos, búsqueda y vistas previas generadas en el navegador, protecciones contra abuso, respaldos firmados, importación desde USB, pool de discos con migración verificada y app Android ([docs/android.md](docs/android.md)). Cambios: [CHANGELOG.md](CHANGELOG.md).

## Documentos

| Documento | Para qué |
| --- | --- |
| [docs/despliegue.md](docs/despliegue.md) | Guía de autoalojamiento: instalación, proxy, Turnstile, respaldos, discos, actualización y vuelta atrás |
| [docs/criptografia.md](docs/criptografia.md) | Diseño criptográfico y modelo de amenazas |
| [SECURITY.md](SECURITY.md) | Cómo informar de una vulnerabilidad |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Cómo contribuir (proceso con OpenSpec, comprobaciones, estilo) |
| [CHANGELOG.md](CHANGELOG.md) | Cambios por versión |
| [tools/load/README.md](tools/load/README.md) | Generador de carga y abuso |
| [openspec/specs/](openspec/specs/) | Especificaciones del comportamiento actual |
| [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) | Licencias de las dependencias |

Los comentarios del código y las specs citan las decisiones de diseño por su identificador (`D-0xx`); el registro de decisiones todavía no se publica.

## Stack

TypeScript · Node 22 · Fastify 5 · PostgreSQL + Drizzle (postgres.js) · React 19 + Vite (PWA) · i18next · pnpm · Vitest · Playwright · Docker Compose.

## Estructura

```
apps/
  api/        Fastify: API, CLI de administración, migraciones Drizzle; en producción sirve la web
  web/        React + Vite PWA: explorador, cifrado en el navegador (worker), admin
packages/
  shared/     Esquemas zod y tipos compartidos
  crypto/     Cifrado de extremo a extremo (ver docs/criptografia.md)
tools/load/   Generador de carga y abuso
e2e/          Pruebas Playwright
openspec/     Especificaciones (specs/) y changes en curso (changes/)
```

## Desarrollo local

Requisitos: Node 22+, Corepack (incluido en Node) y Docker.

```bash
corepack enable            # activa pnpm (versión fijada en package.json)
pnpm install
pnpm db:up                 # PostgreSQL de desarrollo en 127.0.0.1:55440 (proyecto Compose fers-drive-dev)
pnpm dev                   # API en :3000 (migra al arrancar) y web en http://localhost:5173
```

La API de desarrollo lee `apps/api/dev.env` (valores locales, no secretos). Para cambiar el puerto de Postgres: `FD_DEV_DB_PORT=55441 pnpm db:up` y ajusta `FD_DATABASE_URL`.

### Comandos

| Comando | Qué hace |
| --- | --- |
| `pnpm lint` | ESLint + Prettier (comprobación) |
| `pnpm format` | Formatea con Prettier |
| `pnpm typecheck` | TypeScript estricto en todos los paquetes |
| `pnpm build` | Compila shared, crypto, API y web |
| `pnpm test` | Vitest (unidad e integración; los de BD se saltan si no hay Postgres, salvo con `FD_REQUIRE_DB=1`) |
| `pnpm test:pool1` | Suite de la API con un pool de una conexión (detecta lecturas del pool dentro de transacciones) |
| `pnpm test:browser` | Vectores de cripto y worker en navegador real (Vitest browser mode + Playwright; `FD_BROWSERS=chromium,firefox,webkit`) |
| `pnpm e2e` | Playwright contra la API compilada sirviendo la web (requiere `pnpm build` y Postgres) |
| `pnpm db:generate` | Genera una migración a partir de `apps/api/src/db/schema.ts` |
| `pnpm db:down` | Para el Postgres de desarrollo (`docker compose down -v` borra también sus datos) |

La primera vez, instala el navegador de Playwright: `pnpm exec playwright install chromium`.

## Configuración

Variables con prefijo `FD_` validadas al arrancar (un valor inválido detiene la API indicando la variable, sin mostrar su valor):

| Variable | Por defecto | Descripción |
| --- | --- | --- |
| `FD_DATABASE_URL` | — (obligatoria) | URL `postgres://` |
| `FD_HOST` / `FD_PORT` | `0.0.0.0` / `3000` | Dirección de escucha |
| `FD_LOG_LEVEL` | `info` | Nivel de log (pino) |
| `FD_WEB_DIST` | — | Carpeta del build de la web que sirve la API (la imagen Docker la fija) |
| `FD_BRAND_NAME` | `Fer's Drive` | Nombre de la instancia |
| `FD_BRAND_COLOR` | `#0b7a6e` | Color principal `#rrggbb` |
| `FD_BRAND_LOGO_URL` | — | Logo (URL `https` o ruta `/…`) |
| `FD_SERVER_SECRET` | — (obligatoria, ≥ 32 caracteres) | Secreto del servidor (salts ficticios del prelogin). `openssl rand -base64 48` |
| `FD_TOTP_ENC_KEY` | — (obligatoria) | Clave AES-256 (32 bytes en hex o base64) que cifra los secretos TOTP. `openssl rand -hex 32` |
| `FD_PUBLIC_URL` | — | URL pública; la CLI la usa para imprimir enlaces de configuración |
| `FD_COOKIE_SECURE` | `true` | Cookie de sesión `Secure` (`__Host-fd_session`). `false` solo en desarrollo sin HTTPS |
| `FD_SESSION_IDLE_HOURS` / `FD_SESSION_REMEMBER_DAYS` | `12` / `30` | Caducidad por inactividad y con «recordar dispositivo» |
| `FD_SESSION_MAX_DAYS` | `90` | Caducidad absoluta de una sesión desde el login, aunque haya actividad (≥ `FD_SESSION_REMEMBER_DAYS`) |
| `FD_HSTS_MAX_AGE` | `0` | `Strict-Transport-Security` en segundos (0 = no se envía). En producción, `31536000` |
| `FD_TRUST_PROXY` | `false` | Proxies de confianza para la IP del cliente: `true`, `false`, nº de saltos o lista de IP/CIDR. **Solo es seguro si el puerto de la app no es accesible sin pasar por el proxy** (si no, cualquiera falsifica su IP y esquiva el límite de intentos) |
| `FD_CLIENT_IP_HEADER` | — | Cabecera con la IP real que pone el proxy (p. ej. `cf-connecting-ip`). Solo se lee en peticiones que llegan de un proxy de confianza; exige `FD_TRUST_PROXY` |
| `FD_TURNSTILE_SITE_KEY` / `FD_TURNSTILE_SECRET` | — | Cloudflare Turnstile opcional (ambas o ninguna) |
| `FD_TURNSTILE_ORIGIN` | — | Origen dedicado del widget de Turnstile (p. ej. `https://turnstile-drive.example.org`), otro hostname que apunta a la misma app. Exige las claves y `FD_PUBLIC_URL`; distinto del origen público |
| `FD_SOURCE_URL` | — | URL del código fuente de la instancia, mostrada en «Acerca de» (AGPLv3 §13) |
| `FD_STORAGE_ROOT` | `data/storage` (imagen: `/data/storage`) | Raíz del **destino inicial** de almacenamiento. Solo se usa al arrancar si aún no hay ningún destino; después los destinos se gestionan desde el panel |
| `FD_STORAGE_MAX_GB` | `150` | Tope global por defecto de datos cifrados (GB decimales: versiones, subidas en curso y papelera). El admin puede cambiarlo en el panel |
| `FD_STORAGE_DENY_PATHS` | — | Rutas absolutas extra (separadas por comas) que nunca pueden ser destino. Siempre se deniegan las del sistema (`/etc`, `/usr`, `/proc`, `/var/lib/postgresql`…), el directorio de la app y la raíz por defecto |
| `FD_DISKS_ROOT` | — (con `deploy/compose.disks.yml`: `/disks`) | Raíz de discos: cada subdirectorio que sea un punto de montaje sale en el asistente como disco (D-039). En el host: `FD_DISKS_DIR` y `deploy/host/install-disks.sh` ([guía](docs/despliegue.md#discos-automáticos-recomendado)) |
| `FD_STORAGE_MOUNTS` | — | Alternativa manual: rutas montadas que ofrece el asistente, `nombre=/ruta` separadas por comas |
| `FD_TREE_MAX_DEPTH` | `256` | Profundidad máxima de carpetas (al crear, mover y restaurar) |
| `FD_MAX_NODES_PER_USER` | `200000` | Carpetas y archivos máximos por usuario |
| `FD_UPLOAD_TTL_HOURS` | `72` | Horas que vive una subida sin completar (1–144); después se cancela y libera su espacio |
| `FD_UPLOAD_MAX_ACTIVE` | `100` | Subidas sin completar a la vez por usuario |
| `FD_UPLOAD_MAX_PENDING_BYTES` | `25000000000` | Bytes cifrados que pueden reservar a la vez las subidas (y copias) sin completar de un usuario (25 GB) |
| `FD_ANON_MAX_PENDING_BYTES` | `10000000000` | Bytes cifrados en subida de remitentes anónimos de solicitudes, entre todas (10 GB); además hay topes fijos por solicitud (2 GB), por dueño (4 GB) y por archivo (2 GB) |
| `FD_MAX_FILE_BYTES` | `0` | Tamaño cifrado máximo de un archivo en bytes; `0` = sin límite propio (solo el tope global y la cuota) |
| `FD_UPLOAD_ORPHAN_MINUTES` | `30` | Minutos tras los que una copia interrumpida (versión sin terminar y sin subida) libera su espacio |
| `FD_DEFAULT_QUOTA_BYTES` | `20000000000` | Cuota inicial por defecto de los usuarios en bytes cifrados (20 GB); `unlimited` (o `0`) = sin límite; si no, al menos `1000000` (1 MB). El admin no tiene cuota salvo que se le fije una. Editable en el panel |
| `FD_VERSION_KEEP_COUNT` | `10` | Versiones de cada archivo que se conservan siempre (contando la actual). Editable en el panel |
| `FD_VERSION_KEEP_DAYS` | `30` | Días durante los que se conserva cualquier versión antigua. Editable en el panel |
| `FD_TRASH_RETENTION_DAYS` | `30` | Días en la papelera antes de eliminarse para siempre. Editable en el panel |
| `FD_AUDIT_RETENTION_DAYS` | `90` | Días que se conservan los registros técnicos de seguridad (tabla `audit_log`: bloqueos, cambios de admin, respaldos…) antes de purgarse en el mantenimiento, cada 10 minutos y por lotes (mínimo `7`). Es el número que declaras en «Conservación» del aviso de privacidad; el panel lo muestra junto al editor del aviso, con los días de respaldo de la BD |
| `FD_STORAGE_MIN_FREE_GB` | `50` | Espacio libre mínimo por defecto en el disco de cada destino; al alcanzarlo se rechazan escrituras con `insufficient_storage` (507). Cambiable en el panel y por destino |

El modo de desarrollo (`apps/api/dev.env`) trae valores de ejemplo públicos para los secretos; nunca los uses en producción.

### Primer administrador

Las claves de cada cuenta se generan en el navegador: la CLI solo crea el admin pendiente e imprime un enlace de configuración de un solo uso (7 días), donde se elige la contraseña, se guarda la clave de recuperación y se activa el TOTP (obligatorio para el admin).

```bash
pnpm --filter @fers-drive/api cli create-admin admin           # desarrollo
docker compose -f docker-compose.example.yml exec app node dist/cli.js create-admin admin   # Docker
```

Si el admin pierde el TOTP: `… cli reset-admin-totp admin` (o `node dist/cli.js reset-admin-totp admin`); al volver a entrar lo reactiva desde Ajustes. Los testers entran por invitaciones de un solo uso que el admin crea en el panel.

### Turnstile (opcional)

Con `FD_TURNSTILE_SITE_KEY` y `FD_TURNSTILE_SECRET` se exige Cloudflare Turnstile en login, recuperación, registro, configuración de cuenta y sesiones de solicitudes. El widget se carga en `turnstile.html`, un documento propio con su CSP (solo Cloudflare) dentro de un iframe con `sandbox="allow-scripts allow-same-origin"`, que pasa el token a la página por `postMessage` (se comprueban el origen y la ventana de cada mensaje).

- **Origen dedicado (recomendado)**: con `FD_TURNSTILE_ORIGIN=https://turnstile-drive.example.org` (otro hostname que lleva a la misma app), el documento se sirve solo en ese origen (allí no existe nada más: ni API ni web) con `frame-ancestors` limitado al origen de la app, y la página principal solo enmarca ese origen. El script de Cloudflare queda en otro origen, separado de la app por el navegador. Hay que añadir ese hostname al widget en Cloudflare y enrutarlo hasta la app sin reescribir `Host`. Guía: [docs/despliegue.md](docs/despliegue.md#turnstile-opcional).
- **Compatibilidad**: sin `FD_TURNSTILE_ORIGIN`, el documento va en `/turnstile.html` del mismo origen que la app (un sandbox de origen opaco rompe el widget), así que activar Turnstile implica confiar en el script de Cloudflare. El estado del panel lo marca como aviso.

Sin las claves no se carga nada de terceros. La E2E prueba los dos modos con las claves de prueba públicas de Cloudflare (`FD_E2E_TURNSTILE=0` las omite sin conexión).

### Apertura a usuarios (change 15)

- **Panel → Estado y seguridad**: versión, tiempo en marcha, espacio, último respaldo, cuentas y una lista de comprobaciones antes de abrir; bloqueos activos por intentos fallidos (con desbloqueo); interruptor del **modo «solo admin»**.
- **Modo «solo admin»**: bloquea login, registro, sesiones abiertas y enlaces públicos de todos menos los admins (con un mensaje es/en) y corta sus transferencias; no borra nada. También por CLI: `node dist/cli.js access-mode admin-only --message-es "…" --message-en "…"`, `access-mode open`, `access-mode show` (tarda hasta 10 s en aplicarse si se usa la CLI).
- **Bloqueo progresivo**: tras varios fallos de contraseña, TOTP, clave de recuperación o contraseña de enlace, la cuenta (por IP y en general), la IP o el enlace se bloquean un rato; cada bloqueo seguido dura el doble. El usuario ve los intentos fallidos al entrar. El bloqueo por nombre no afecta a un dispositivo conocido de la cuenta (cookie `__Host-fd_device` tras un login completo) ni a una IP con login correcto reciente. Sin panel: `node dist/cli.js locks clear [--user <usuario>]` (≤ 10 s).
- **Invitaciones** con nota y cuota inicial; **sesiones activas** en Ajustes; **primeros pasos** (`/welcome`) tras el alta; **«Acerca de»** (`/about`) con versión, licencia, código fuente y créditos; comprobación del navegador al arrancar.
- Endpoints nuevos: `GET /api/about`, `GET /api/me/sessions`, `DELETE /api/me/sessions/:id`, `POST /api/me/security/ack`, `GET /api/admin/status`, `GET`/`DELETE /api/admin/security/locks[/:id]`, `GET`/`PUT /api/admin/access-mode`.
- Guía para abrir la instancia a usuarios: [docs/despliegue.md](docs/despliegue.md#abrir-la-instancia-a-usuarios).

### Almacenamiento

Los archivos se guardan cifrados (el servidor nunca tiene las claves) como archivos sueltos bajo uno o varios **destinos**: directorios de discos ya montados. Al primer arranque se crea el destino `principal` en `FD_STORAGE_ROOT`. Dentro de cada destino:

- `.fers-drive-target`: marcador con el id del destino. Si falta (p. ej. el disco no está montado y el punto de montaje está vacío) o es de otro destino, el destino queda «no disponible»: no se lee ni se escribe en él. No lo borres.
- `objects/ab/cd/<uuid>`: blobs cifrados; la ruta depende solo del id (nunca de nombres ni de datos del usuario). Permisos 0700/0600.
- `tmp/`: temporales de subidas en curso; los de subidas vivas se conservan y los huérfanos sin escribir desde hace 24 h se borran solos.

En el panel de admin (**Almacenamiento**) se ven los destinos con su estado, espacio libre, uso (incluidas las réplicas) y última verificación, el uso global y por usuario (bytes cifrados, nunca nombres), y se ajustan el tope global y el espacio libre mínimo.

#### Varios discos: pool y migración (change 18, D-035)

Los destinos pueden estar **en el pool** o **aislados** (conservan y sirven lo que tienen, pero no reciben archivos nuevos). El pool funciona en uno de tres modos:

- **Repartir** (por defecto): cada archivo nuevo va al disco del pool con más margen sobre su espacio libre mínimo.
- **Espejo**: cada archivo se guarda en 2–4 discos **distintos** (sistemas de archivos distintos: dos carpetas del mismo disco no valen, y dos particiones del mismo disco físico pasan la comprobación pero fallan juntas: compruébalo). Una lectura que encuentra una copia ausente o dañada usa otra y la copia mala se repara sola. Las copias extra se crean en segundo plano; mientras falten, el panel muestra «espejo degradado». No es un respaldo: un borrado se propaga a todas las copias.
- **Llenar en orden**: se llena el primer disco (hasta su mínimo) antes de pasar al siguiente.

Topes: el **tope global** (`FD_STORAGE_MAX_GB`, 150 GB) cuenta cada archivo una vez, aunque tenga varias copias (como las cuotas, que no cambian); el **espacio libre mínimo** (`FD_STORAGE_MIN_FREE_GB`, 50 GB, o el del destino) se respeta en **cada sistema de archivos**, contando las subidas en curso de todos los destinos que lo comparten.

Para añadir un disco: con los **discos automáticos** (instalación única en el host, `deploy/host/install-disks.sh`), basta con etiquetarlo y autorizarlo (`sudo fd-disk label /dev/sdX1 disco1`, o `sudo fd-disk allow /dev/sdX1` si ya tiene etiqueta `FDRIVE-`) y conectarlo: aparece solo en el asistente, que nunca escribe en un disco sin montar. Como alternativa manual, se monta en el host y en el contenedor y se declara en `FD_STORAGE_MOUNTS` (ver [docs/despliegue.md](docs/despliegue.md#discos-automáticos-recomendado)). En **Admin → Almacenamiento → Asistente de configuración**: el asistente diagnostica (solo lectura) las rutas declaradas, añade la elegida, deja elegir los discos del pool, el modo (con explicación), las copias, el orden y qué discos **vaciar** para retirarlos, muestra un plan (qué se mueve o copia, espacio útil, errores y avisos) y lo aplica con contraseña + TOTP.

La migración corre en segundo plano (una a la vez, `FD_STORAGE_MIGRATION_MBPS`): cada archivo se copia, se verifica (sha256) y solo entonces se cambia y se borra la copia antigua; se reanuda tras un reinicio y se puede cancelar sin perder nada. Si un disco desaparece o deja de responder (`FD_STORAGE_IO_TIMEOUT_SEC`), queda «no disponible»: el trabajo salta lo que lo necesita, sigue con el resto y **espera** a que vuelva. Un disco muy cargado no se marca: una descarga que no consigue turno en `FD_STORAGE_IO_INTERACTIVE_WAIT_SEC` (8 s) recibe `503 server_busy` y la web reintenta; un disco desconectado sigue siendo miembro del pool y nunca se quitan copias de otros discos por su ausencia. Antes de quitar una copia que sobra se leen enteras las que se quedan; las copias de destinos aislados o de solo lectura nunca se quitan solas. Un destino que se vacía sale «vaciándose» hasta que no le queda nada. «Verificar ahora» lee todas las copias y repara las dañadas; «Reequilibrar» (repartir y llenar) mueve archivos entre discos. El servidor solo mueve blobs cifrados: no necesita claves.

### Subidas y descargas

- **Subidas**: el navegador cifra cada archivo en trozos de 1 MiB (AES-256-GCM, clave nueva por versión) y los sube en peticiones de hasta 32 trozos (máximo 47, menos de 50 MB: el túnel de Cloudflare rechaza peticiones de más de 100 MB), cada una con su SHA-256. El tamaño de cada petición se adapta a la velocidad. El servidor reserva el espacio al empezar (tope global, espacio libre mínimo y cuota del usuario) y solo publica el archivo cuando han llegado todos los trozos con el tamaño exacto.
- **Reanudar**: si se corta la conexión, se reintenta solo; si se recarga la página, la bandeja muestra la subida como interrumpida y basta con volver a elegir el mismo archivo para subir solo lo que falta (si es otro archivo, se sube como versión nueva). Una subida sin terminar caduca a las `FD_UPLOAD_TTL_HOURS`.
- **Límites por usuario**: `FD_UPLOAD_MAX_ACTIVE` subidas sin terminar que entre todas reservan como mucho `FD_UPLOAD_MAX_PENDING_BYTES`, archivos de hasta `FD_MAX_FILE_BYTES` (si se fija), 600 altas y 1200 peticiones de trozos por minuto, más los límites ajustables en caliente (ver «Límites de uso y métricas»). El admin puede cancelar todas las subidas en curso de un usuario desde **Almacenamiento** (se audita; solo ve cuántas son y cuánto reservan).
- **Duplicados**: al subir un nombre que ya existe en la carpeta, «Reemplazar (nueva versión)» o «Conservar ambos», con «Aplicar a todos».
- **Descargas**: el navegador pide el archivo cifrado por rangos y lo descifra en streaming; lo guarda con la API de acceso a archivos (Chrome/Edge), con un stream del Service Worker o, como último recurso, en memoria (hasta 1 GB). Varios archivos o una carpeta se descargan como zip generado en el navegador (sin compresión, ZIP64).
- **Vídeo y audio**: el Service Worker sirve `/_stream/<id>` con Range, descifrando solo lo necesario con las claves de ese archivo; sin Service Worker se reproduce desde memoria (hasta 256 MiB).

### Límites de uso y métricas

- **En caliente**: en **Admin → Límites de uso** se fijan los valores por defecto de los usuarios (subidas simultáneas, transferencias simultáneas, ancho de banda de subida y de bajada en Mbps, peticiones por minuto, altas de carpetas y archivos por minuto, enlaces vigentes y solicitudes abiertas), los topes globales y los del tráfico anónimo. En **Uso y límites por usuario** cada fila tiene «Límites» para un override (por defecto, sin límite o propio). Todo rige desde la siguiente petición sin reiniciar; las transferencias en curso adoptan el nuevo ancho de banda al momento. Deshabilitar o reiniciar a un usuario corta las suyas y las anónimas de sus enlaces y solicitudes; cerrar todas las sesiones, cambiar la contraseña o recuperar la cuenta corta las de las sesiones revocadas. El admin no tiene límites salvo que se le fijen. Cada cambio se audita.
- **Respuestas**: `429` con `Retry-After` y un código (`rate_limited` con `limit: requests|nodes|copy`, `upload_concurrency`, `transfer_concurrency` con `limit: user|link`, `server_busy`); `409 link_limit` al pasar de los enlaces o solicitudes permitidos. La web reintenta las subidas tras el `Retry-After` sin darlas por fallidas y la bandeja muestra «Esperando turno».
- **Protección del servidor**: topes globales de ancho de banda (subida 400 Mbps, bajada 80 Mbps por defecto) repartidos por turnos entre usuarios, transferencias simultáneas (64; las demás esperan turno hasta 20 s, como mucho 60, y luego reciben `429 server_busy`). Un mismo usuario no ocupa más de la mitad de los huecos globales ni tiene más de 8 transferencias en curso o esperando (4 por enlace o solicitud): la siguiente recibe `429 transfer_concurrency` al momento, así la cola no crece sin límite ni agota las conexiones. Tráfico anónimo por enlace, por dueño y total. La copia de un archivo dentro del servidor cuenta como E/S en la subida del usuario y en la global (con deuda acotada; si queda deuda, `429` con `limit: copy`). El tope global de ancho de banda no puede ser tan bajo que una porción de 256 KiB repartida entre todas las transferencias tarde más de 20 s. En el proceso: conexiones máximas, tiempo para recibir cabeceras (slowloris), petición completa e inactividad de socket (`FD_MAX_CONNECTIONS`, `FD_*_TIMEOUT_SEC`; la inactividad, al menos 90 s). Detrás de `cloudflared` todas las conexiones llegan desde el túnel: `FD_MAX_CONNECTIONS` debe quedar por encima de lo que suman los topes por usuario (el panel y `/metrics` muestran las conexiones abiertas frente al máximo). Los respaldos siguen con su propio tope.
- **Métricas**: por usuario, bytes cifrados subidos y bajados, peticiones, 429 recibidos, subidas activas, uso de cuota y último acceso, en ventanas de 1 hora, 24 horas y 30 días, con una gráfica de las últimas 24 h y eventos de abuso (umbral de 429 por hora, inicios de sesión y códigos fallidos). Solo contadores: ni nombres, ni rutas, ni IP. Se guardan por hora en la BD cada minuto y se purgan a los 35 días. `GET /api/admin/metrics` (admin) da lo mismo en JSON; `GET /metrics` (Prometheus, solo totales del servidor) responde solo si se define `FD_METRICS_TOKEN` y con `Authorization: Bearer <token>` (si no, 404).

### Cuotas, versiones y papelera

- **Cuotas**: cada usuario tiene una cuota de bytes cifrados (20 GB por defecto; el admin, ninguna). Cuentan los archivos, sus versiones antiguas, la papelera y las subidas en curso. Una subida, versión nueva o copia que no cabe se rechaza con `quota_exceeded`; restaurar de la papelera no consume cuota. La barra lateral muestra «X de 20 GB usados», avisa al 90 % y al 100 % indica cuánto se libera vaciando la papelera o eliminando versiones antiguas. En **Almacenamiento** el admin ve uso, cuota y % de cada usuario y fija la cuota de cada uno («por defecto», «sin límite» o propia; bajarla no borra nada).
- **Versiones**: subir un archivo con un nombre que ya existe y elegir «Reemplazar» crea una versión nueva. Se conservan siempre las últimas 10 (contando la actual) y cualquier versión de los últimos 30 días; las demás se eliminan solas al subir otra versión y en el mantenimiento (cada 10 minutos). Desde **Detalles** se descarga cualquier versión, se restaura una antigua (pasa a ser la actual; la actual se conserva como antigua) o se elimina. El servidor lo hace sin claves: restaurar solo cambia qué versión es la actual.
- **Papelera**: lo borrado se queda 30 días (mínimo 1; la vista Papelera muestra cuántos le quedan a cada elemento) y después se elimina para siempre con su contenido. El admin puede lanzar ya la purga y la retención (`POST /api/admin/storage/maintenance`, con su contraseña y TOTP, como mucho 5 veces cada 15 minutos).
- **Política**: cuota por defecto, versiones, días de versiones y días de papelera se ajustan en **Almacenamiento → Cuotas y retención** (las variables `FD_DEFAULT_QUOTA_BYTES`, `FD_VERSION_KEEP_*` y `FD_TRASH_RETENTION_DAYS` solo dan los valores iniciales). La cuota por defecto es «sin límite» o un valor de al menos 1 MB (en la API, `defaultQuotaBytes: null` o ≥ `1000000`; `0` se rechaza). **Endurecer** la política (menos versiones, menos días de versiones o de papelera) pide la contraseña y el TOTP del admin y no borra nada durante 24 horas: hasta entonces sigue rigiendo la anterior y el cambio se puede revertir sin borrar nada; después se aplica en el siguiente mantenimiento (cada 10 minutos). Los blobs que se eliminan esperan si hay un respaldo en curso.
- **Usuarios que ya superan la cuota**: al instalar o actualizar, quien ya use más de la cuota por defecto (20 GB) no pierde nada; solo no puede subir hasta liberar espacio o hasta que el admin le suba la cuota (o la ponga «sin límite») en **Almacenamiento**. Lo mismo al bajar una cuota.
- Los tamaños se muestran en unidades decimales (1 GB = 10⁹ bytes), como en la configuración y en los discos.

### Respaldos

El módulo de respaldo copia la **base de datos** (volcado lógico de todas las tablas salvo las sesiones) y los **archivos cifrados** a uno o varios destinos de respaldo: directorios de discos ya montados, distintos de los destinos de almacenamiento. Todo sigue cifrado de extremo a extremo: quien tenga el respaldo no puede leer contenido ni nombres.

En el panel de admin (**Respaldos**):

- **Destinos**: añade la ruta (debe existir, ser escribible y no solaparse con ningún destino de almacenamiento ni de respaldo). Se crea el marcador `.fers-drive-backup`: si falta (disco sin montar), el respaldo falla sin escribir nada. No lo borres. Al quitar un destino se borra su marcador (los respaldos se quedan) y el directorio se puede volver a añadir.
- **Programación**: diaria a una hora (con zona horaria), cada N horas o solo manual; si el servidor estaba parado a la hora prevista, el respaldo diario solo se recupera durante la hora siguiente. Fuera del respaldo no se toca el disco de respaldo (el panel muestra el espacio medido en el último).
- **Retención**: días que se conservan los volcados de la BD (14 por defecto); los archivos que ya no referencia ningún volcado conservado se borran del respaldo. Además: espacio libre mínimo que debe quedar (1 GB), velocidad máxima de copia (100 MB/s; 0 = sin límite), copias en paralelo (2) y verificación opcional releyendo cada copia.
- **Topes de tiempo**: por archivo (2 h) y por respaldo (12 h); al pasarlos el respaldo se aborta y libera sus bloqueos.
- **Respaldar ahora**, historial y alertas (sin destino, nunca respaldado, último fallido o demasiado antiguo).

Los archivos se copian de forma incremental (solo los nuevos: son inmutables) con escritura atómica; un volcado aparece en `db/<fecha>/` solo cuando sus archivos ya están copiados. Estructura del destino: `db/<AAAAMMDDTHHMMSSZ>/` (tablas `*.copy.gz`, índice `objects.jsonl.gz` y `manifest.json` con SHA-256), `objects/ab/cd/<id>` y `.fers-drive-backup`.

**Integridad**: cada volcado lleva `manifest.hmac`, una firma HMAC del manifiesto con una clave derivada de `FD_SERVER_SECRET` (y el manifiesto lleva el SHA-256 de cada archivo del volcado). `restore` y `backup verify` la comprueban antes de nada: sin el mismo `FD_SERVER_SECRET` no se puede verificar ni restaurar. Solo en una emergencia (perdiste el secreto) existe `restore --insecure-skip-hmac`, que avisa y queda en la auditoría. Aun así, trata el disco de respaldo como algo de confianza: guárdalo donde solo tú puedas escribir.

**Guarda aparte (el respaldo no los incluye)**: `FD_SERVER_SECRET`, `FD_TOTP_ENC_KEY` y la contraseña de PostgreSQL (tu `.env`). Sin `FD_TOTP_ENC_KEY` los TOTP no se pueden descifrar tras restaurar (cada usuario lo vuelve a configurar; el admin con `reset-admin-totp`); los archivos siguen siendo legibles por sus dueños con su contraseña o clave de recuperación.

CLI (dentro del contenedor: `docker compose -f docker-compose.example.yml exec app node dist/cli.js …`):

| Comando | Qué hace |
| --- | --- |
| `backup now` | Respalda ya a los destinos activos (espera a que termine) |
| `backup destination list [--json]` | Destinos de respaldo con id, estado y último respaldo correcto |
| `backup destination add <nombre> <ruta>` | Añade un destino (misma validación y marcador que el panel) |
| `backup destination enable\|disable <id>` · `remove <id>` | Activa, pausa o quita un destino (los respaldos se quedan) |
| `backup config show [--json]` | Configuración y próximo respaldo |
| `backup config set [--daily HH:MM \| --interval <h> \| --manual] [--timezone <tz>] [--db-retention-days <n>] …` | Cambia la configuración (también `--min-free-bytes`, `--max-bytes-per-second`, `--concurrency`, `--verify-copies on\|off`, `--object-timeout-seconds`, `--run-timeout-minutes`), validada como en el panel |
| `backup verify [--from <dir>] [--at <fecha>] [--all] [--deep]` | Comprueba los checksums del volcado y que estén todos sus archivos (`--deep`: también su SHA-256) |
| `restore --from <dir> [--at <fecha>] [--map <idDestino>=<ruta>]… [--allow-missing] [--insecure-skip-hmac]` | Restaura un respaldo en una BD vacía y sus archivos en los destinos de almacenamiento (las rutas se validan como al dar de alta un destino) |

Los comandos `backup destination` y `backup config` permiten configurar los respaldos por SSH sin sesión de admin; quedan en la auditoría con `actor: cli`. Ejemplo (respaldo diario a las 02:00 UTC con 14 días de volcados):

```bash
docker compose -f docker-compose.example.yml exec app node dist/cli.js backup destination add HDD /backup
docker compose -f docker-compose.example.yml exec app node dist/cli.js backup config set --daily 02:00 --timezone UTC --db-retention-days 14
```

`<fecha>` es el nombre de un volcado, un día `AAAA-MM-DD` (el último de ese día, UTC) o un instante ISO; por defecto, el último.

#### Restaurar paso a paso (Docker)

1. Monta el disco del respaldo en el host y añádelo al servicio `app` como volumen (ver `docker-compose.example.yml`, p. ej. `- /mnt/respaldo/fers-drive:/backup`).
2. Recupera tu `.env` con **los mismos** `FD_SERVER_SECRET` (sin él no se puede verificar la firma del respaldo) y `FD_TOTP_ENC_KEY`.
3. Empieza con una BD vacía y sin arrancar la app (si reutilizas la máquina, para todo y borra los volúmenes de datos: `docker compose -f docker-compose.example.yml down -v`, **irreversible**):
   ```bash
   docker compose -f docker-compose.example.yml up -d db
   ```
4. Comprueba el respaldo y restaura (el contenedor de la CLI no arranca el servidor):
   ```bash
   docker compose -f docker-compose.example.yml run --rm app node dist/cli.js backup verify --from /backup
   docker compose -f docker-compose.example.yml run --rm app node dist/cli.js restore --from /backup
   ```
   Si los destinos de almacenamiento cambian de ruta, usa `--map <idDestino>=/nueva/ruta` (los ids están en `manifest.json` → `storageTargets`). La restauración verifica checksums antes de tocar nada, se niega si la BD tiene datos o si el respaldo es de una versión más nueva de la app, y al final comprueba que cada versión tenga su archivo.
5. Arranca la app: `docker compose -f docker-compose.example.yml up -d`. Todos los usuarios vuelven a iniciar sesión (las sesiones no se respaldan); las subidas a medias se descartan.
6. Avisa a los usuarios: sus dispositivos verán las claves y el llavero del respaldo como una reversión y bloquearán lo afectado. En cada dispositivo, Ajustes → «Olvidar las referencias de claves de este dispositivo (solo tras restaurar un respaldo)» y recargar ([criptografia.md](docs/criptografia.md) §2.18).

Prueba la restauración de vez en cuando en una máquina o base de pruebas.

La marca efectiva es la del entorno más el override que el admin guarde en la tabla `instance_settings` (clave `brand`).

### Compartir

- **Cómo se comparte**: «Compartir» en el menú de un elemento propio. Se busca a la persona por su **nombre de usuario exacto** (no hay listado de usuarios), se compara su **huella** por otro medio y se elige el rol:
  - **Lector**: ver, descargar, destacar y copiar a su unidad.
  - **Editor**: además, crear, subir, renombrar y restaurar versiones; mover y tirar a la papelera dentro de la carpeta compartida.
- **Claves**: el navegador del dueño sella la clave de la carpeta para la clave pública de la otra persona y firma el permiso. El servidor guarda ambos sin poder leerlos.
- **Para quien recibe**: lo compartido aparece en «Compartido conmigo» y se descifra con ese permiso. Lo que borra un editor va a la papelera del dueño, y lo que sube cuenta en la cuota del dueño.
- **Quitar el acceso**: corta las descargas al momento y **rota las claves** de la carpeta en el navegador del dueño: claves nuevas para todo el subárbol y todas las versiones. Lo que la otra persona ya descargó no se puede revocar.
- **Llavero**: las claves públicas de cada contacto se fijan la primera vez que se ven. Si cambian, la web avisa y bloquea lo compartido hasta comparar la huella nueva.

### Enlaces públicos y solicitudes de archivos

- **Enlace**: en «Compartir», sección «Enlace». Crea una URL `…/s/<id>#<secreto>` de solo lectura para cualquiera, sin cuenta. El secreto va tras `#`, que el navegador no envía al servidor; el servidor solo guarda la clave de la carpeta cifrada con ese secreto.
  - Opcional: **caducidad**, **contraseña** (se deriva en el navegador con Argon2id; el servidor solo comprueba una prueba y limita los intentos) y **tope de descargas**.
  - La página pública (`/s/:id`) lista la carpeta, descarga archivos sueltos o un zip y previsualiza imágenes y texto. Todo se descifra en el navegador del visitante.
  - **Revocar** borra el enlace y **rota las claves** del subárbol, como quitar a una persona. Los demás enlaces siguen funcionando: se re-envuelven solos con las claves nuevas.
- **Solicitar archivos** (solo carpetas): crea una URL `…/r/<id>#<clave>` con un título (cifrado), caducidad (hasta 90 días), máximo de archivos y de tamaño total y, si se quiere, el nombre de quien envía.
  - Quien la abra sube archivos **sin cuenta**; se cifran en su navegador para la clave de la solicitud. El servidor no ve nombres ni contenido.
  - Los archivos aparecen en la carpeta y cuentan en **tu cuota**; al remitente nunca se le muestran tus cifras. Al abrir la carpeta, tu navegador los acepta (los re-cifra con la clave de la carpeta).
  - Límites: Turnstile (si está configurado), ritmo por IP, un tope global de 10 GB en subidas anónimas sin terminar, caducidad y cierre manual (que cancela lo que esté a medias).
- **Cloudflare Access**: si la instancia está detrás de Access, los visitantes necesitan una excepción (*bypass*) para `/s/*`, `/r/*`, `/api/public/*`, `/api/instance` y `/api/auth/config`, además de los recursos estáticos; ver [docs/despliegue.md](docs/despliegue.md#cloudflare-access-opcional).

### Miniaturas y vistas previas

- Al subir una imagen (JPEG, PNG, WebP, GIF, AVIF; HEIC/AVIF de una sola imagen si el navegador la decodifica), un SVG, un vídeo, un PDF o un texto, **tu navegador** genera una miniatura (256 px) y una vista previa (1024 px). Las cifra con una clave derivada de la del archivo y las sube. El servidor nunca las ve en claro.
- Los archivos subidos antes se completan solos cuando alguien que puede editarlos los ve en la cuadrícula. Lectores y visitantes de enlaces solo ven las que ya existen.
- Se re-codifican sin EXIF ni GPS y se rellenan antes de cifrar, para que su tamaño no identifique el contenido.
- Se quedan con el icono:
  - las imágenes enormes (más de 50 MP);
  - los SVG con entidades XML o demasiados `<use>`, filtros o elementos;
  - lo que tarde más de 20 s en decodificarse.

  Tu navegador recuerda esas versiones para no reintentarlo.
- Un editor puede crear la miniatura que falte, pero solo el dueño (o quien subió la versión) la sustituye: en el visor, «Regenerar vista previa».
- Cuentan en la cuota del dueño (`Vistas previas` en el uso), se borran con su versión, entran en los respaldos y se ven también en la página pública de un enlace.
- **Visor**: anterior y siguiente (← →); zoom de imágenes (+ − 0); PDF página a página (RePág/AvPág, pintado con pdf.js en un canvas); vídeo y audio en streaming; texto y código con resaltado básico. Mientras se descifra el original se ve la vista previa reducida.
- Si la instancia está detrás de Cloudflare Access, la excepción para visitantes debe incluir también `/pdfjs/*`.

### Explorador

«Mi unidad» sigue la distribución de Google Drive con la identidad de la instancia (nombre, color y logo configurables; iconos Lucide y SVG propios, sin recursos de Google):

- **Barra superior**: marca, buscador (ver «Búsqueda») y menú de la cuenta (ajustes, idioma, tema, administración, cerrar sesión).
- **Barra lateral**: «Nuevo» (carpeta nueva, subir archivo, subir carpeta), Mi unidad, Recientes, Destacados, Compartido conmigo, Papelera y uso de almacenamiento.
- **Zona principal**: migas de pan, lista (nombre, propietario, modificado, tamaño; clic en la columna para ordenar) o cuadrícula, panel de detalles, barra de acciones al seleccionar, menú contextual (clic derecho o «⋮»), arrastrar para mover (a carpetas, migas, Mi unidad o Papelera) y para subir desde el escritorio, vista previa de imágenes, texto, audio y vídeo, avisos con «Deshacer» y bandeja de subidas.
- **Móvil**: la barra lateral es un cajón, la barra de acciones va abajo y un toque largo selecciona.

| Atajo | Acción |
| --- | --- |
| ↑ ↓ ← → · Inicio · Fin | Moverse entre elementos |
| Mayús + flechas / clic | Ampliar la selección |
| Ctrl/⌘ + clic · Ctrl/⌘ + flechas y Espacio | Añadir o quitar de la selección |
| Intro · Alt + ↑ | Abrir · carpeta superior |
| Ctrl/⌘ + A · Esc | Seleccionar todo · quitar selección |
| F2 · Supr | Renombrar · mover a la papelera |
| Mayús + F10 | Menú contextual |
| Mayús + N | Carpeta nueva |
| `/` · `?` | Buscar · ayuda de atajos |

### Búsqueda, Recientes y Destacados

- **Búsqueda por nombre** en todo Mi unidad y Compartido conmigo. El servidor no ve nombres, así que el índice se construye **en tu navegador** con los nombres ya descifrados y se actualiza con cada sincronización (solo descifra lo nuevo, renombrado o rotado). Sin mayúsculas ni acentos, por partes del nombre («canci» encuentra «Canción.mp3»), con todas las palabras.
- **Sugerencias** mientras escribes (↑/↓, Intro, Esc), con la ruta de cada resultado. Intro sin elegir abre la página de resultados, con chips de **tipo**, **propietario**, **fecha de modificación** (hoy, 7 días, 30 días, este año, rango) y **ubicación** (la papelera solo si la eliges).
- La consulta no va en la URL (se guarda en el historial de la pestaña): nunca viaja al servidor, tampoco al recargar, y ver los resultados no pide nada por cada uno.
- Si al entrar marcas «Recordar este dispositivo», el índice se guarda en el navegador **cifrado** con una clave derivada de tu clave maestra (K_local), para no descifrarlo todo en cada recarga; nunca en claro. Sin marcarlo (equipo compartido) vive solo en memoria y se borra al cerrar sesión. Ajustes → «Borrar datos locales de este dispositivo».
- **Recientes**: lo que modificaste o subiste y lo que abriste (vista previa o descarga) en este dispositivo, también de lo compartido contigo. Lo abierto se recuerda solo en este navegador (cifrado, y guardado solo si recuerdas el dispositivo); no se sincroniza entre dispositivos ni se envía al servidor.
- **Destacados**: tus estrellas, también en carpetas y archivos compartidos contigo.
- **Rendimiento** (Chromium, 200 000 nombres; `apps/web/src/drive/search.browser.test.ts`): cada búsqueda tarda 35–70 ms en trozos de ≤20 ms (no bloquea la interfaz); la primera indexación descifra ~0,06 ms por nombre en segundo plano (≈13 s para 200k) y después solo lo que cambia. Detalle en el design del change 12.

### Importar desde un disco USB (solo admin)

El admin puede pasar a su unidad el contenido de un disco conectado al servidor sin subirlo desde el navegador. **Excepción a la regla de que el servidor nunca ve el claro** (D-031): mientras dura la importación, el servidor lee los archivos y sus nombres para cifrarlos; después no queda nada en claro (ni temporales, ni nombres en la BD, ni en los registros), y el navegador del admin acepta lo importado con claves nuevas que el servidor no conoce. Úsalo solo con discos tuyos.

1. **Monta el disco en el host** de solo lectura (lo hace quien administra la máquina; la app nunca monta nada):
   ```bash
   lsblk -f                                   # identifica la partición, p. ej. /dev/sdX1
   sudo mkdir -p /mnt/usb1
   sudo mount -o ro,nosuid,nodev,noexec /dev/sdX1 /mnt/usb1
   ```
2. **Añádelo a Compose** como volumen `:ro` con un override, y declara la fuente:
   ```yaml
   # compose.import.yml
   services:
     app:
       volumes:
         - /mnt/usb1:/import/usb1:ro
   ```
   ```bash
   # .env
   FD_IMPORT_ROOTS=usb1=/import/usb1
   ```
   `docker compose -f docker-compose.example.yml -f compose.import.yml up -d` recrea la app. La fuente debe ser un **montaje dedicado** (el disco entero o una partición, no una carpeta del host): no puede ser `/`, una ruta del sistema ni solaparse con el almacenamiento, los destinos o los respaldos, y los archivos con más de un enlace duro se omiten. Si se puede escribir, el panel avisa.
3. En **Admin → Importar**: reautentícate (contraseña + TOTP, 15 min), explora la fuente (carpetas, archivos, tamaños y totales), elige carpetas o archivos, calcula los totales, elige destino y nombre de la carpeta («Importado de USB – fecha») e inicia. El trabajo corre en segundo plano (uno a la vez) con ritmo limitado (`FD_IMPORT_MBPS`, más el reparto global de subida) para no afectar a otros servicios; se puede cancelar y se reanuda tras un fallo o un reinicio (un trabajo fallido que no se reanuda en 7 días se da por cancelado y se borra su estado). Los enlaces simbólicos, los dispositivos, los nombres no UTF-8 y los archivos que cambian durante la lectura se omiten y aparecen en el informe final (sellado para el admin). Rigen el tope global de almacenamiento y el espacio libre mínimo.
4. **Acepta la importación**: al abrir la carpeta importada se acepta sola, o con «Aceptar importación» en el panel (con progreso). Hasta entonces no se puede crear nada dentro ni rotar sus claves.
5. Al terminar, quita la fuente de `FD_IMPORT_ROOTS` y del override, recrea la app y desmonta el disco (`sudo umount /mnt/usb1`).

## Despliegue

```bash
cp .env.example .env       # define FD_POSTGRES_PASSWORD, FD_SERVER_SECRET, FD_TOTP_ENC_KEY, FD_PUBLIC_URL
docker compose -f docker-compose.example.yml up -d --build
curl http://127.0.0.1:3000/api/health
docker compose -f docker-compose.example.yml exec app node dist/cli.js create-admin admin
```

Una sola imagen (API + web, usuario no root) y PostgreSQL. Límites del contenedor con `FD_CPU_LIMIT` / `FD_MEM_LIMIT` (por defecto 2 CPU y 2 GB) y `FD_CPU_SHARES` (peso de CPU 512 frente a 1024 de otros contenedores; en cgroup v2 con runc ≥ 1.3, `cpu.weight` ≈ 59 frente a 100: cede cuando el host va lleno). Prueba de carga y abuso reproducible en [`tools/load`](tools/load/README.md). Expón la app con tu proxy inverso o túnel HTTPS (con `FD_TRUST_PROXY` y, detrás de Cloudflare, `FD_CLIENT_IP_HEADER=cf-connecting-ip`).

Para desplegar desde un clon local con vuelta atrás, usa [`deploy/deploy.example.sh`](deploy/deploy.example.sh): espera a que la app esté sana y, si no lo está, indica el comando para volver al commit anterior. Configura después el respaldo con la CLI (`backup destination add` y `backup config set`, ver [Respaldos](#respaldos)).

Guía completa (estructura de directorios, proxy, valores recomendados, respaldos, discos, imágenes de GHCR): [docs/despliegue.md](docs/despliegue.md).

## Licencia y créditos

[GNU AGPLv3](LICENSE) (`AGPL-3.0-or-later`) con un [término adicional de la sección 7(b)](LICENSE-ADDITIONAL-TERMS.md): toda instancia, aunque cambie de nombre o marca, debe mostrar de forma visible la atribución **«Fer's Drive, por Fernando Alcaraz»** con enlace a [github.com/MarcosAlcaraz](https://github.com/MarcosAlcaraz). La web la incluye en el pie de página, junto al enlace al código fuente (AGPLv3 §13: configura `FD_SOURCE_URL` si ejecutas una versión modificada). Licencias de las dependencias: [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md); declaración REUSE: [REUSE.toml](REUSE.toml).

Copyright (C) 2026 Fernando Alcaraz.

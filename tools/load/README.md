# Generador de carga y abuso (`tools/load`)

Mide qué aguanta una instancia de Fer's Drive con sus límites y si degrada a otros servicios del mismo host. **Úsalo solo contra una instancia de pruebas**, nunca contra producción.

## Método


Paquete `@fers-drive/load` del workspace, en TypeScript, sin dependencias nuevas (usa `packages/crypto`, `packages/shared` y `otpauth`, ya en el lockfile). Conduce la API **con el protocolo del navegador**:

- alta del admin con la CLI (`create-admin`) y su TOTP obligatorio; invitaciones y registro de testers con material de cuenta generado en el cliente;
- login real: `prelogin` → Argon2id en el cliente → `authKey` → TOTP si hace falta → apertura de la MK, la raíz y la identidad (`/api/me/keys`) → `session/unlock`;
- carpetas y archivos con metadatos cifrados y NK envueltas; **trozos cifrados de verdad** (AES-GCM, formato v1, `x-fd-sha256`), subidas reanudables (un corte a mitad de petición y reanudación leyendo `received`);
- descargas con `Range` de un trozo, **descifradas** con la CVK del cliente (prueba de integridad extremo a extremo), y descargas enteras;
- compartir con NK sellada y grant firmado; enlaces públicos con la clave fuera del servidor; visitantes anónimos con su IP;
- papelera y restauración, sincronización incremental y entera (lo que hace la búsqueda), uso de cuota.

Cada usuario y cada visitante tiene su propia IP simulada en la cabecera del proxy de confianza (`cf-connecting-ip`, como detrás de Cloudflare), así que los límites por IP se aplican como en producción. Las IP simuladas están en 198.18.0.0/15, el rango reservado para pruebas de rendimiento (RFC 2544): nunca coinciden con un cliente real.

Salvaguardas: `--base` es obligatorio (no hay destino por defecto) y el generador lo imprime al empezar; `setup`, `abuse` y `smoke` piden `--yes`. **`abuse` ejecuta `locks clear --all`** con la CLI del admin, que borra los bloqueos y contadores de intentos de **toda** la instancia (también los de usuarios reales): úsalo solo contra una instancia de pruebas. El estado (cuentas de prueba con sus contraseñas) va por defecto a `os.tmpdir()`; `fd-load-state.json` y `fd-load-*.json|md` están en `.gitignore`. `--admin-cli` y `--docker-cmd` se ejecutan sin shell (palabras separadas por espacios, sin comillas); `--db-cmd` es un comando de shell que da el operador.

Argon2id del cliente (64 MiB) es síncrono en libsodium y bloquearía el bucle de eventos del generador: se calcula **una vez por cuenta y proceso** y se reutiliza en los siguientes logins. El servidor hace su propio Argon2 en cada login, que sí se mide entero.

```bash
pnpm --filter @fers-drive/load build
node tools/load/dist/cli.js setup    --base URL --admin-cli "CMD" --state estado.json --users 10 --yes
node tools/load/dist/cli.js baseline --duration 300 --probe vecino=URL --out base.json
node tools/load/dist/cli.js mix      --base URL --state estado.json --testers 10 --duration 600 \
  --baseline-file base.json --container NOMBRE --docker-cmd "sudo -n docker" --db-cmd "CMD" \
  --probe vecino=URL --disks <disco1>,<disco2> --nice 10 --out informe.json
```

Escenarios (todos con tamaño configurable):

| Escenario | Qué hace | Opciones principales |
| --- | --- | --- |
| `mix` (a) | Testers con una mezcla realista: sincronizar (delta y entera), subir pequeños (≤ 2 MiB) y grandes (40 MiB, la mitad con corte y reanudación), Range descifrado, descarga entera, compartir, enlace + visitante, compartidos conmigo, papelera/restaurar, uso, carpetas, relogin; pausa de 0,5–1,5 s entre acciones | `--testers`, `--think-ms`, `--large-mib`, `--duration` |
| `upload` (b) | Cada usuario abre más flujos de subida de los que admite (4) con archivos de 64 MiB; reintenta cada 429 tras su `Retry-After` | `--users`, `--streams`, `--file-mib`, `--chunks` |
| `download` (c) | Cada usuario descarga su archivo con más flujos de los que admite (8) y visitantes anónimos (cada uno con su IP) descargan por los enlaces públicos | `--users`, `--streams`, `--visitors`, `--file-mib` |
| `abuse` (d) | `brute` (fuerza bruta 1 IP y muchas IP, consecuencias), `argon2` (inundación de logins falsos), `anon` (cuerpos anónimos de 64 KiB), `slow` (300 sockets parados sin sesión + 135 cuerpos de 1 MiB parados con sesión), `notfound` (300 sockets enviando 1 MiB a rutas inexistentes), `quota`, `nodes` (ritmo de altas, árbol de 20 000 nodos, sincronización y árbol de un enlace) | `--only`, `--flood-seconds`, … |
| `soak` (e) | `mix` a ritmo moderado durante N minutos (fugas de memoria, conexiones) | `--testers 5 --think-ms 2000` |
| `smoke` | Todo lo anterior a escala mínima; lo ejecuta la CI contra el servidor del e2e | — |

## Informe

Por operación: n, p50/p95/p99/máx, peticiones por segundo, Mbps y estados con su código (`429 upload_concurrency`, `503 server_busy`…). Además, cada 2 s:

- **servidor**: memoria (`memory.current`, que incluye la caché de páginas de lo que escribe, y `anon`, lo que de verdad ocupa el proceso) y CPU del cgroup v2 del contenedor (o `/proc` del proceso);
- **BD**: conexiones (`pg_stat_activity`);
- **host**: CPU, iowait, memoria disponible, carga y E/S por disco (`/proc/stat`, `/proc/meminfo`, `/proc/loadavg`, `/proc/diskstats`);
- **vecinos**: sondas suaves de solo lectura cada 2 s desde **un proceso aparte** que no hace nada más (medidas desde el proceso del generador incluirían sus propias esperas).

**Vigilante**: con una referencia sin carga, para el escenario si una sonda falla o si el p95 de sus últimas 30 muestras (60 s) supera el doble del de referencia, con un suelo de 10 ms. Con 30 muestras el p95 es la segunda peor: un pico suelto (también los hay sin carga) no basta.

## Instancia de pruebas

1. Construye la imagen desde tu rama y levanta un proyecto de Compose aparte con su propio `.env` (secretos de usar y tirar, un puerto local libre, `FD_DATA_DIR`/`FD_DB_DIR` en un directorio temporal, `FD_TRUST_PROXY` a las redes privadas y `FD_CLIENT_IP_HEADER=cf-connecting-ip`) y los mismos límites que producción. **Nunca** el proyecto, el puerto ni la BD de producción.
2. `setup --yes`, `baseline` de 4–5 min y luego los escenarios con `--base`, `--baseline-file`, `--container`, `--db-cmd`, las sondas y `--nice 10` (`abuse --yes` borra los bloqueos de toda la instancia). Evita las ventanas de respaldo y otras tareas pesadas del host.
3. Desmonta: `docker compose -p <proyecto> down -v` y borra el directorio de datos.

Los informes JSON incluyen la serie temporal (`--timeline true`) para cortar por ventanas (las de cada parte del abuso van en `facts.<parte>Window`).

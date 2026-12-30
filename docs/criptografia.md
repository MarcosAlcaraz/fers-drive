# Diseño criptográfico de extremo a extremo (v1)

Base de los changes `02-criptografia-cliente`, `03-cuentas-sesiones` y siguientes. Decisión D-016. Cualquier cambio de este diseño se documenta en este archivo, con sus vectores de prueba, y en el registro de decisiones del proyecto.

> **Camino de claves y suelos de epoch (D-032)**: §2.18. Las cachés de NK, nombres y metadatos de la web se indexan por el camino de claves completo; el worker etiqueta cada NK por su origen (propia, sellada, de un grant, de un enlace) y solo cifra con la que corresponde; tras una rotación comprobada, una epoch menor se rechaza (también la de un grant en el destinatario). Corrige la contradicción entre §2.7 («aunque se compinche con el servidor») y §5 («retroceso»).
>
> **Vistas previas (`13-vistas-previas`)**: §2.17 implementado (D-028). Los derivados (miniatura de 256 px y vista previa de 1024 px) se cifran con `HKDF(CVK, "fd/v1/deriv/thumb" | "fd/v1/deriv/preview")` en formato FDRV v1 con el `blobId` de la versión. Solo se admiten WebP o JPEG en claro. Se guardan en la tabla `derivatives` de §3.1. Los PDF se pintan con pdf.js en un canvas, sin iframe (§5).
>
> **Papelera, versiones y cuotas (`07-papelera-versiones-cuotas`)**: §2.14 implementado. Restaurar una versión mueve `current_version_id` (sin fila nueva: el AAD de la CVK incluye `versionId` y `nodeId`); retención, eliminación de versiones y purga de la papelera las hace el servidor sin claves (D-023).
>
> **Subidas y descargas (`05-subidas-descargas`)**: §2.11–2.13 implementados; tabla `uploads` de §3.1 con creador, temporal, trozos totales y recibidos y caducidad. La cabecera va en el alta de la subida y el SW recibe claves derivadas no extraíbles, no la CVK (D-020).
>
> **Árbol y almacenamiento (`04-almacenamiento-destinos`)**: esquema de §3.1 implementado (sin `uploads`, que llega en el 05); el objeto físico de una versión se nombra por su `versionId` (D-019).
>
> **Implementado en `02-criptografia-cliente`** (`packages/crypto`). Las concreciones de codificación (AAD, checksum de la RK, relleno, firmas) y dos endurecimientos —cabecera del sobre en el AAD y `K_mkwrap = HKDF(MK, "fd/v1/mk-wrap")` para envolver sk y NK_raíz en lugar de la MK directa— están en D-017 y en `packages/crypto/README.md`. El `blobId` del formato de archivo y la copia con CVK compartida, en D-018.

## 0. Decisiones principales

- **Autenticación separada de las claves**: el cliente aplica Argon2id a la contraseña y deriva con HKDF dos subclaves: `authKey` (se envía al servidor para el login) y `KEK_pw` (nunca sale del navegador). Sin OPAQUE en el MVP (§7.3).
- **Jerarquía de claves por nodo**: cada carpeta o archivo tiene una clave aleatoria `NK`, envuelta por la `NK` de su padre. Mover = re-envolver una clave; compartir una carpeta = entregar una `NK` (todo el subárbol).
- **Clave de contenido por versión** (`CVK`, aleatoria, de un solo uso). Contenido en trozos de 1 MiB con AES-256-GCM (WebCrypto); nonce aleatorio por trozo e índice + marca de final en el AAD: permite Range y detecta reordenación y truncado.
- **Objetos pequeños** (claves envueltas, metadatos): XChaCha20-Poly1305 (libsodium), nonce aleatorio de 24 B. **Clave pública**: X25519 sealed box + firmas Ed25519.
- **Sin deduplicación.**

## 1. Jerarquía de claves

```
contraseña ──Argon2id(salt_u, 64 MiB, t=3, p=1)──► PRK_pw (32 B)
                     ├─HKDF "fd/v1/auth"   ──► authKey ──► servidor guarda argon2id(authKey)  [solo login]
                     └─HKDF "fd/v1/pw-kek" ──► KEK_pw ─────────┐
                                                               │ envuelven (XChaCha20-Poly1305)
RK clave de recuperación (128 bits aleatorios)                 ▼
   ├─HKDF "fd/v1/rec-auth" ──► recAuth ──► servidor: hash   MK  clave maestra (32 B aleatoria)
   └─HKDF "fd/v1/rec-kek"  ──► KEK_rec ──────────────────►   │
                                                             ├─envuelve─► sk_enc  (X25519)   pk_enc  público
                                                             ├─envuelve─► sk_sign (Ed25519)  pk_sign público (firma pk_enc)
                                                             ├─HKDF "fd/v1/prefs" ─► K_prefs (llavero de contactos fijados, ajustes)
                                                             ├─HKDF "fd/v1/local" ─► K_local (índice local en IndexedDB)
                                                             ├─HKDF "fd/v1/owner-wrap" ─► K_owner ─envuelve─► linkSecret‖K_link (copia del dueño de cada enlace)
                                                             │                                     └envuelve─► sk_req (cada solicitud de archivos)
                                                             └─envuelve─► NK_raíz («Mi unidad»)
NK_nodo (32 B aleatoria; nunca se usa directamente)
   ├─HKDF "fd/v1/wrap" ─► K_wrap ─envuelve─► NK_hijo … (recursivo)
   │                              └─envuelve─► CVK_versión (archivo)
   └─HKDF "fd/v1/meta" ─► K_meta (nombre, tipo…)
CVK_versión (32 B aleatoria, inmutable)
   ├─HKDF "fd/v1/content" ─► K_content (AES-256-GCM, trozos)
   ├─HKDF "fd/v1/commit"  ─► K_commit (HMAC de cabecera = compromiso de clave)
   ├─HKDF "fd/v1/vmeta"   ─► K_vmeta (tamaño real, mtime, mime, sha256 opcional)
   └─HKDF "fd/v1/deriv/thumb" | "fd/v1/deriv/preview" ─► CVK de derivados (mismo formato)

Accesos externos a una NK:
  compartir     : sealed_box(pk_enc_destinatario, "fd/v1/seal-user"‖nodeId‖epoch‖NK) + firma Ed25519 del que comparte
  enlace        : XChaCha(K_link(linkSecret[, Argon2id(pw_enlace)]), NK)
  solicitud     : sealed_box(pk_req, "fd/v1/seal-req"‖nodeId‖requestId‖NK_archivo_subido)
  importar USB  : sealed_box(pk_enc_admin, "fd/v1/seal-import"‖nodeId‖importId‖NK_raíz_importación)
```

| Clave | Generación | Dónde vive | Protección |
|---|---|---|---|
| PRK_pw | Argon2id(contraseña, salt_u 16 B) en el worker | memoria, se borra tras derivar | — |
| authKey | HKDF(PRK_pw) | se envía en login; servidor guarda argon2id(authKey) | TLS; nunca en logs |
| KEK_pw | HKDF(PRK_pw) | memoria del worker, efímera | nunca sale del navegador |
| RK | `randombytes(16)`, Crockford base32 (§4) | papel/gestor del usuario | — |
| recAuth / KEK_rec | HKDF(RK) | recAuth: hash en servidor; KEK_rec efímera | — |
| MK | `randombytes(32)` al registrarse | BD `wrapped_mk_pw`, `wrapped_mk_rec`; sesión: memoria del worker + IndexedDB con doble envoltura (§2.3) | XChaCha, AAD `fd/v1/mk‖userId‖kind` |
| sk_enc, sk_sign | `crypto_box_keypair`, `crypto_sign_keypair` | BD envueltas por MK | AAD `fd/v1/sk‖userId‖keyVersion‖tipo` |
| NK | `randombytes(32)` por nodo en el cliente | BD `nodes.wrapped_key` | K_wrap del padre, AAD `fd/v1/nk‖childId‖parentId‖epoch`; raíz por MK, AAD `fd/v1/nk-root‖userId‖nodeId` |
| CVK | `randombytes(32)` por contenido cifrado (blob); nunca se reutiliza para otro contenido (copiar comparte CVK y blobId con el mismo contenido, D-018) | BD `file_versions.wrapped_cvk` | K_wrap del nodo, AAD `fd/v1/cvk‖versionId‖nodeId‖epoch` |
| sk_req / pk_req | X25519 por solicitud | sk_req envuelta por K_owner (MK) en `file_requests.owner_key`; pk_req en claro y en el `#` | AAD `fd/v1/req-owner‖requestId‖folderId‖epoch` (D-026) |
| linkSecret | `randombytes(32)` por enlace | fragmento `#`; copia `linkSecret‖K_link` envuelta por K_owner (MK) en `links.owner_copy` | AAD `fd/v1/link-owner‖linkId‖nodeId‖epoch` (D-026) |
| deviceKey | WebCrypto AES-GCM no extraíble | IndexedDB del dispositivo | no exportable |
| sessionSecret | servidor, 32 B por sesión | tabla `sessions`; solo con cookie válida | se borra al cerrar/revocar |

Etiquetas HKDF-SHA256 con prefijo `fd/v1/`, salt vacío, contexto en `info`.

## 2. Flujos

### 2.1 Registro por invitación (y alta del admin)
1. `GET /invite/:token` valida el token.
2. Nombre, contraseña (≥ 12 caracteres y zxcvbn-ts ≥ 3: defensa principal ante robo de BD) y aceptación del aviso.
3. En el worker: salt, Argon2id, authKey, KEK_pw; MK, RK, recAuth, KEK_rec, pares X25519/Ed25519 (`sig = Ed25519(sk_sign, "fd/v1/pk"‖userId‖pk_enc)`); NK_raíz y metadatos cifrados de la raíz.
4. Se muestra la RK; el usuario la descarga/imprime y confirma tecleando un grupo al azar. **No se envía nada antes**: cerrar la pestaña no consume la invitación.
5. `POST /auth/register` en una transacción: token, username, salt, parámetros KDF, authKey, recAuth, wrapped_mk_pw, wrapped_mk_rec, pk_enc, pk_sign, sig, sk envueltas, nodo raíz. El servidor guarda argon2id(authKey), sha256(recAuth) y consume el token.
- **Admin inicial**: la CLI crea el usuario `pending_setup` e imprime un enlace de configuración de un solo uso; mismo flujo + TOTP obligatorio antes de terminar. El servidor nunca genera claves de usuario.
- **En la app Android**: los mismos pasos y el mismo material, generado en la app; la recuperación (§2.5) también. Después abre la cuenta con lo que devuelve el servidor, comprueba que la MK es la suya y la entrega al worker como en §2.2.

### 2.2 Login (con TOTP)
1. `POST /auth/prelogin {username}` → `{salt, kdf}`. Usuario inexistente: salt `HMAC(server_secret, username)[:16]` y parámetros por defecto (no revela cuentas).
2. El cliente aplica un **suelo codificado** (m ≥ 64 MiB, t ≥ 3, salt 16 B) y rechaza rebajas.
3. `POST /auth/login {username, authKey, turnstile}`; con TOTP, sesión `pending_totp` y `POST /auth/totp`.
4. Solo con sesión `full`: `GET /me/keys`. El cliente desenvuelve MK y sk y pone a cero PRK_pw y KEK_pw.
5. Si los parámetros guardados son inferiores a los actuales: re-derivar, re-envolver MK, `POST /auth/rekdf`.
- **Inicio de sesión en la app Android**: los mismos pasos, en la app. Después entrega la MK al worker de la web una sola vez, en una sealed box hacia un par X25519 efímero del worker: `"fd/v1/app-handoff" ‖ 0 ‖ nonce(32) ‖ pk(32) ‖ BLAKE2b-256(origen) ‖ userId(16) ‖ MK(32)`. Nonce, clave y vale sirven una vez y 60 segundos. El worker comprueba todo el prefijo y abre la identidad con la MK recibida; si algo no cuadra, se cierra la sesión. Contrato en [puente-nativo.md](puente-nativo.md).
- El secreto TOTP es credencial del servidor, cifrado en reposo con `TOTP_ENC_KEY` del `.env`; no forma parte del E2E.

### 2.3 Sesión y recarga
- MK, sk y caché de NK solo en la **memoria del worker de cripto**; el hilo principal pide operaciones por identificador.
- En el login el worker genera `deviceKey` (AES-GCM no extraíble, IndexedDB) y guarda `XChaCha(sessionSecret, AES-GCM(deviceKey, MK‖sk))`. `sessionSecret` lo da `POST /session/unlock` (cookie `HttpOnly; Secure; SameSite=Strict` + cabecera CSRF).
- App Android: `XChaCha(sessionSecret, AES-GCM(clave de Android Keystore no exportable, MK ‖ sk_enc ‖ semilla))`, con AAD `"fd/v1/app-keys" ‖ 0 ‖ BLAKE2b-256(cuenta) ‖ BLAKE2b-256(origen) ‖ userId` en las dos capas. Se borra al cerrar la sesión o quitar la cuenta. El explorador nativo las abre con la sesión viva; si no puede, pide la contraseña, la deriva en el teléfono con los parámetros de `GET /api/me/keys` (mismos suelo y techo) y comprueba la identidad, sin enviar nada derivado de ella.
- **Copia del árbol en la app Android** (abrir al instante y consultar sin conexión): los nodos cifrados tal como llegan y sus nombres descifrados, sin ninguna clave. Como sin sesión no hay MK, no usa `K_local`: `u16 longitud ‖ AES-GCM(clave de Android Keystore, secreto(32)) ‖ blob(16) ‖ archivo`, con el formato de §3.2 y la clave `HKDF-SHA256(secreto, info = contexto)`, donde el contexto, que es también el AAD del primer sobre, es `"fd/v1/app-tree" ‖ 0 ‖ BLAKE2b-256(cuenta) ‖ BLAKE2b-256(origen) ‖ BLAKE2b-256(sesión)`. Secreto y blob son nuevos en cada guardado. Solo sirve para enseñar: con la MK abierta los nombres se descifran otra vez, los suelos y el contador del llavero no salen de ella, y no se escribe hasta sincronizar. Un nombre solo se enseña si toda su cadena, grants incluidos, está en su suelo o por encima. Reponer una copia antigua no consigue nada más que una sincronización más larga. Residuo aceptado: con la sesión revocada y sin conexión, los nombres se siguen viendo hasta que la app conecta y recibe el 401.
- Recarga: leer IndexedDB, pedir sessionSecret, quitar las dos capas. 401 → borrar IndexedDB y volver al login.
- Hace falta a la vez el IndexedDB del dispositivo y una sesión viva; cerrar sesión en todo deja las copias locales inútiles.
- Duración: 12 h de inactividad; 30 días con «recordar dispositivo» (configurable).
- Un worker por pestaña (sin SharedWorker). El Service Worker de streaming solo recibe la CVK del archivo en reproducción.
- Nada secreto en sessionStorage/localStorage. Operaciones sensibles piden la contraseña otra vez.

### 2.4 Cambio de contraseña
Contraseña actual → authKey viejo; salt, authKey y KEK_pw nuevos; re-envolver MK. `POST /auth/password {oldAuthKey, newAuthKey, salt, kdf, wrapped_mk_pw}` atómico y revoca las demás sesiones. O(1).

### 2.5 Recuperación con la clave
1. RK normalizada y con checksum → recAuth, KEK_rec.
2. `POST /auth/recover/start {username, recAuth, turnstile}` (+ TOTP si activo), límite estricto → wrapped_mk_rec + token temporal.
3. Desenvolver MK, contraseña nueva, salt/authKey/wrapped_mk_pw nuevos; se recomienda RK nueva.
4. `POST /auth/recover/finish` actualiza y revoca todas las sesiones.
- TOTP perdido: el admin lo quita tras verificar identidad fuera de banda; el del admin, por CLI.

### 2.6 Reinicio por el admin
Doble confirmación y auditoría. Transacción: borrar nodos y versiones (blobs en trabajo posterior), enlaces, solicitudes, grants recibidos y concedidos, claves y `auth_hash`; estado `pending_setup` y enlace de configuración nuevo.

### 2.7 Compartir y revocar
- **Compartir N con B**:
  1. Obtener y verificar `pk_enc_B`, `pk_sign_B` y su firma.
  2. Compararlas con el llavero fijado: aviso si cambiaron, con la huella para comprobarla fuera de banda.
  3. `sealed = crypto_box_seal("fd/v1/seal-user"‖nodeId‖epoch‖NK_N, pk_enc_B)`.
  4. `sig = Ed25519(sk_sign_A, "fd/v1/grant"‖grantId‖nodeId‖granteeId‖role‖epoch‖granteeKeyVersion‖BLAKE2b(pk_enc_B)‖BLAKE2b(sealed))`.
  5. `POST /api/nodes/:id/shares`.

  B verifica la firma (con su propia `pk_enc` y versión de claves) y después abre el sobre comprobando nodeId y epoch (`openGrant`).
- **Lector/editor**: ACL del servidor; el servidor rechaza las escrituras de los lectores.
- **Revocar**: borrar el grant (el servidor deja de servir el subárbol a B) y **rotación** (por defecto en carpetas):
  - NK nuevas y `epoch`+1 en el subárbol;
  - re-cifrar enc_meta y re-envolver hijos;
  - re-envolver la CVK de todas las versiones, incluida la papelera;
  - re-envolver sk_req y linkSecret;
  - re-sellar los demás grants.

  Va en una transacción con epochs esperados y bloqueo. **El contenido no se re-cifra.**
  - Garantiza: B no obtiene blobs nuevos ni puede leer lo creado después, aunque se compinche con el servidor y le sirva a quien escribe el sobre de antes de la rotación: lo impiden los suelos de epoch de §2.18 (D-032), en cualquier pestaña o dispositivo que haya visto la epoch nueva (marca local) o un llavero posterior a la rotación.
  - No garantiza: un dispositivo que nunca vio la epoch nueva ni un llavero posterior (p. ej. uno recién estrenado al que el servidor sirve el árbol y el llavero de antes) no tiene con qué comparar. Es el mismo residuo que A2.
  - No garantiza: lo ya descargado, ni las versiones existentes si B consigue su texto cifrado. Tampoco lo escrito desde un dispositivo nuevo (sin llavero visto) al que el servidor sirva el llavero y el árbol de antes de la rotación (residuo de A2).

**Implementado en el change 10 (D-025):**
- **Quién comparte**: solo el dueño (grantor = owner); un editor no puede volver a compartir. Rol efectivo = el mayor grant del nodo o de un ancestro. Nada en la papelera es accesible para un destinatario.
- **Directorio**: `GET /api/users/lookup?username=` solo con el nombre exacto, con 404 uniforme y límite de ritmo.
- **Llavero TOFU**: va en `users.enc_prefs`, cifrado con `K_prefs = HKDF(MK, "fd/v1/prefs")` y AAD `fd/v1/prefs‖userId`, con versión optimista (`prefs_version`). Si cambian las claves de un dueño, sus grants quedan bloqueados en la web hasta aceptar la huella nueva. Si cambian las de un destinatario, compartir o rotar exige aceptarlo explícitamente.
- **Cambiar el rol**: firma nueva sobre el mismo sobre, sin rotar. Antes se comprueba que el sobre que sirve el servidor lleva la firma propia con el rol anterior y la epoch vigente; si no, el servidor podría hacer firmar una NK suya y leer lo que el destinatario suba después.
- **Rotación**: es **una sola petición atómica** (`GET`/`POST /api/nodes/:id/rotation`), no por lotes.
  - El servidor comprueba que el lote coincide exactamente con el subárbol (con papelera), todas las versiones (cualquier estado) y los grants, con el padre y la epoch de cada nodo. Si no, `409 rotation_stale` y nada cambia.
  - Topes: 20 000 nodos, 100 000 versiones y 64 MB, o `409 too_large`.
  - Si la rotación no se completa, `pending_rotations` la deja marcada y la web la retoma.
  - Las mutaciones llevan `keyEpoch`/`parentKeyEpoch`: con una epoch vieja, `409 stale_key`.
  - sk_req y linkSecret llegan en el 11: su rotación deberá añadirse al plan y a la confirmación.
- **Limitación aceptada**: el árbol compartido se pide entero (paginado) en cada sincronización, no de forma incremental.

**Endurecimiento frente a un servidor malicioso (revisión de seguridad del PR #12, D-009):**
- **Re-sellar solo lo que firmó el dueño (A1)**:
  - El plan de rotación trae el sobre, la firma, la epoch y la versión de claves de cada grant.
  - El worker del dueño solo re-sella un grant si verifica **su propia** firma sobre esos campos, con la `pk_enc` actual del destinatario. Además, la epoch del grant debe ser la vigente del nodo (un grant revocado y ya rotado no se puede repetir) y el grant no puede constar como revocado en el registro local.
  - Lo demás sale en `dropped` y el servidor lo borra en la misma confirmación: un grant inventado, con otro rol, sellado para otra clave del destinatario o revocado.
  - Si las claves de un destinatario cambiaron, su grant se pierde y hay que volver a compartir, que es la aceptación explícita.
  - El rol re-firmado es siempre el verificado.
- **Comprobaciones del plan en la web**: `plan.rootId` debe ser el nodo pedido, y un destinatario que no está en el llavero («nuevo») es un error. Desde D-032, además, `plan.parentId` y el padre, el sobre y la epoch de la raíz del plan deben ser los del nodo recién sincronizado (`rotation_stale` si no).
- **Rotaciones comprometidas (A1)**:
  - Antes de revocar, al sacar algo de lo compartido o al lanzar una rotación a mano, la web anota en `enc_prefs` la intención de rotar y los grants revocados.
  - Al cargar, solo se retoman solas esas. Las pendientes que pide el servidor sin constar aquí solo se avisan, y el dueño las lanza desde «Compartir».
  - Revocar rota siempre, diga lo que diga `rotationRequired`.
  - Un fallo en una rotación pendiente no detiene las demás: se sigue y se resumen los fallos al final.
  - Una intención sobre un nodo que el servidor ya no muestra **no** se borra sola. Se avisa («rotación pendiente sobre un elemento que el servidor ya no muestra») hasta que el dueño la descarta. Purgar algo uno mismo sí borra sus intenciones.
- **Rotación comprobada (Media 2)**:
  - Un `200` del servidor no basta para borrar la intención.
  - Tras sincronizar, cada nodo rotado debe tener exactamente la epoch nueva, el padre y el sobre enviados (D-032: ya no se admite una epoch mayor cualquiera ni otro sobre «porque se movió»).
  - Si no, la intención sigue (`rotation_unverified`) y no se escribe con la NK antigua; la siguiente escritura vuelve a rotar.
  - Comprobada, la epoch de la raíz queda como suelo en `enc_prefs` (§2.18).
- **Sin escribir con la NK antigua (Baja 4)**:
  - Antes de crear, subir, renombrar, mover, copiar dentro o compartir algo propio, la web mira si su cadena tiene una rotación pendiente.
  - Las anotadas en el llavero se completan primero, de la más alta a la más baja.
  - Una que solo marca el servidor bloquea la escritura (`rotation_pending_owner`) hasta que el dueño la confirma en «Compartir».
- **Grants propios en el llavero (Media 3)**:
  - El llavero guarda los grants que el dueño creó o re-selló: id, nodo y destinatario. Se anotan **antes** de crearlos en el servidor.
  - Al mover o restaurar algo propio, la web calcula con ese registro si algún destinatario pierde el acceso heredado. Si es así, anota la intención antes del `PATCH` y rota después.
  - Lo que diga el servidor ya no decide. Su marca en `pending_rotations` sigue como defensa en profundidad y también provoca la rotación.
- **Llavero sin reversión (A2)**:
  - `enc_prefs = u64 counter ‖ sobre`, con el contador también en el AAD y dentro del JSON.
  - Cada dispositivo guarda en `localStorage` el máximo visto y el SHA-256 del blob con ese contador. Un llavero ausente o con un contador menor se rechaza (`keyring_rollback`), y lo compartido queda bloqueado con un aviso visible.
  - Bifurcación (Baja 1): el mismo contador con otro contenido se rechaza (`keyring_fork`). Dos escrituras legítimas no pueden compartir contador porque `expectedVersion` las serializa.
  - Un nombre de usuario ya fijado con otro id cuenta como «claves cambiadas».
  - Un dueño visto por primera vez **no** se fija solo: su grant queda «pendiente de aceptar» en «Compartido conmigo», con su huella, y no se abre ni se escribe en él hasta aceptarlo.
  - **Residuo**: el primer uso en un dispositivo nuevo, o tras borrar los datos del navegador, no tiene un máximo ni un hash con que comparar, así que no hay protección contra reversión ni bifurcación. Ahí el servidor podría servir un llavero antiguo, que de todos modos fue legítimo. Cerrarlo exigiría un canal fuera del servidor.
- **Árboles recibidos aislados (M1)**:
  - La raíz de un grant llega con `parentId = null` (el servidor tampoco expone el padre real ni `trashedBy`, B6).
  - La web trata cada grant por separado (Media 4). La raíz de cada grant queda con `parentId = null`, y cualquier otro nodo también, salvo que su padre llegue en la lista del **mismo** grant. Nunca cuelga de un nodo de otro grant ni de uno propio.
  - Un grant anidado en otro solo se muestra dentro si los dos son del mismo dueño.
  - El dueño que se muestra sale del grant propio del nodo, el más cercano en su cadena, no del más alto.
  - Nunca se mezclan hijos propios y recibidos.
  - Una NK solo se deriva de un padre del mismo origen: propio con propio, recibido con el mismo árbol.
- **Mover o restaurar (M2)**: si algún destinatario pierde el acceso heredado, el servidor marca `pending_rotations` y la web del dueño rota. La web lo decide además por su cuenta (Media 3).
- **Elementos indescifrables (M3)**:
  - Una CVK, NK o `enc_meta` basura (de un editor malicioso) ya no bloquea la rotación.
  - Un nombre ilegible se rota con un nombre provisional (`recuperado-<id>`), también solo tras confirmarlo: el dueño conserva el elemento en su sitio, pero pierde el nombre. De `enc_meta` se conserva lo que aún se lea (hoy solo lleva además el remitente declarado de una solicitud). El tamaño, el tipo y la fecha van en `enc_vmeta`, con la CVK, y no cambian.
  - Cuarentena, sin borrar nada (Baja 2): la web enseña cada elemento ilegible con su nombre y su ruta (o lo que se sepa) y lo que le pasaría, y pide confirmación, advirtiendo que podría tratarse de una manipulación del servidor. La confirmación vale solo para esa lista, tal como se enseñó (también nombres y rutas): si cambia antes de enviar, se vuelve a pedir. Un elemento ilegible es un nodo cuya NK no abre (con su subárbol) o un archivo con alguna versión cuya CVK no abre.
  - Tras confirmar, la misma petición atómica los lista en `quarantine`. El servidor los saca del subárbol: cuelgan de la raíz del dueño, en la papelera, y no se rotan.
  - Un archivo cuya NK sí abre viaja con esa NK **antigua** re-envuelta para la raíz, así que sus versiones legibles siguen descargándose. Un nodo con la NK ilegible conserva su sobre.
  - Sus grants se borran. La siguiente rotación ya no los ve.
  - **Residuo**: lo apartado conserva la NK antigua, que conocían los destinatarios. Si se restaura y se sigue usando, lo nuevo queda bajo esa NK. Lo recomendable es descargar lo legible y eliminarlo.
  - No sirve dejarlo en la papelera dentro del subárbol: la papelera también se rota y volvería a bloquear.
- **Grants descartados (Baja 3)**: se acepta que el servidor pueda provocar un descarte (una denegación de servicio es preferible a una fuga). La web muestra cada grant descartado con el destinatario y el motivo: claves cambiadas (cualquiera de las dos, comparadas con las fijadas en el llavero: la firma del grant solo cubre la de cifrado), firma, epoch antigua, revocado, ilegible o en cuarentena. También los de una rotación que no se pidió por su nombre (mover, restaurar o completar una pendiente antes de escribir), y aunque falle la comprobación posterior.
- **Durante una rotación pendiente (B5)**: solo el dueño escribe en ese subárbol; los demás reciben `409 rotation_pending`.
- **Epoch obligatoria tras rotar (B4)**: `keyEpoch`/`parentKeyEpoch` son obligatorios cuando el nodo o el padre tienen epoch > 0.
- **Destinatario reiniciado (B1)**: reiniciar la cuenta de un destinatario deja rotaciones pendientes (no confirmadas) a sus dueños.
- **Salir de un grant (B2)**: no rota. Quien sale ya tenía las NK; el dueño puede rotar a mano.
- **Oráculo de cuota (B3)**: cada `quota_exceeded` sin cifras de un editor cuenta. Pasados 20 en 15 min, el usuario no puede reservar en ningún sitio durante la ventana, así que la respuesta deja de revelar nada.
- **Destacados (B6)**: el destacado de un destinatario no cambia el `change_seq` del nodo del dueño.

### 2.8 Enlace público
Change 11, D-026.
- URL: `https://host/s/<linkId>#<linkSecret base64url>`. El fragmento nunca viaja en una petición ni en un `Referer` (`Referrer-Policy: no-referrer` global; la página no carga nada de terceros). La web no lo borra de la barra de direcciones, para poder recargar o guardar el enlace: es el mismo secreto que el dueño compartió.
- Claves:
  - Sin contraseña: `K_link = HKDF(linkSecret, "fd/v1/link/wrap")` y `linkAuth = HKDF(linkSecret, "fd/v1/link/auth")`.
  - Con contraseña: `pwk = Argon2id(NFC(pw), link_salt, 64 MiB, t3)`, `K_link = HKDF(linkSecret‖pwk, …/wrap)` y `linkAuth = HKDF(linkSecret‖pwk, …/auth)`. El visitante rechaza parámetros fuera de `KDF_LIMIT`.
- Servidor: guarda `wrapped_nk = XChaCha(K_link, NK)` (AAD `fd/v1/link-nk‖linkId‖nodeId`) y `sha256(linkAuth)`. Con el `linkId` solo se obtienen los parámetros de la contraseña. `POST /api/public/links/:id/session {linkAuth}` compara en tiempo constante y emite un token HMAC sin estado de 2 h (`linkId‖exp‖nonce`, MAC sobre el hash vigente: cambiar la contraseña invalida los tokens). Sin token no hay NK envuelta, ni árbol, ni blobs. Los fallos cuentan por IP, por IP+enlace y por enlace.
- Caducidad, tope de descargas y revocación los aplica el servidor (`410 link_expired` / `410 link_exhausted`, `404` si no existe). Una descarga cuenta la primera vez que una sesión pide una versión (rangos y vista previa no vuelven a contar; cada archivo de un zip cuenta).
- Copia del dueño: `linkSecret‖K_link` (64 B) con `K_owner = HKDF(MK, "fd/v1/owner-wrap")` y AAD con la epoch del nodo. Sirve para volver a copiar la URL, cambiar la contraseña (mismo `linkSecret`, salt nuevo) y, sobre todo, para la rotación (abajo). Ni el servidor ni un editor (que conoce la NK) pueden fabricar una copia válida.
- Revocar borra la fila y deja `pending_rotations`: quien tuviera la URL conocía la NK. El id revocado se anota en el llavero (`enc_prefs`, bajo su contador anti-reversión) dos veces: en la intención de rotar y en la lista `gone`, que sobrevive a borrar la intención. Nunca se vuelve a re-envolver, ni se enseña su URL, ni se le dan credenciales nuevas.
- **Caducar, agotarse, cambiar la contraseña o cerrar no rotan.** El servidor deja de dar acceso, pero quien tuvo la URL (y la contraseña) conoce la NK de esa epoch y puede leer lo que se escriba con ella si consigue los sobres (p. ej. con ayuda del servidor). Para cortarlo del todo hay que revocar: la web marca los enlaces caducados o agotados y ofrece «Revocar y rotar».
- La copia del dueño solo se abre con la epoch vigente del nodo (el worker usa la del nodo, no la que diga el enlace): una copia de antes de una rotación (un enlace revocado que el servidor resucita) no abre, así que su secreto nunca recibe la NK nueva.
- **Tope de `gone`** (5000 ids, enlaces y solicitudes): al llegar, solo se olvidan los que ya no protegen nada: su nodo tiene un suelo de epoch posterior a la de su copia, o el usuario lo eliminó para siempre desde este navegador. Que el servidor deje de mostrarlo no cuenta, porque puede volver a servirlo. El llavero solo guarda ids; de qué nodo y epoch era cada uno lo recuerda el navegador que lo quitó (`localStorage`, `fd.gone.<raíz>`), y lo que no conste ahí cuenta como que protege. Si no se puede olvidar ninguno, revocar o borrar se rechaza (`gone_full`) sin cambiar nada.
  - **Salida con la lista llena**: rotar una carpeta de la que se borraron solicitudes libera las que consten en ese navegador (revocar un enlace ya rota, así que las suyas quedan libres solas). Rotar no libera las que no consten: hay que hacerlo desde el dispositivo donde se quitaron. Si ese registro se perdió, no hay forma de saber de qué carpeta eran y la plaza no se recupera.
  - **Borrar una solicitud** reserva la plaza antes de cerrarla. Solo la devuelve si el servidor contesta que aún tiene archivos (`request_pending`), o si el borrado no llegó a pedirse y la solicitud sigue estando. Con un resultado incierto se queda, y al reintentar decide el servidor.
- **Rotación**: el plan incluye los enlaces del subárbol. Solo se re-envuelven los que abren con la MK del dueño a la epoch vigente y no están revocados aquí; se re-envuelve la NK nueva con su `K_link` y la copia del dueño pasa a epoch + 1. La URL sigue valiendo. Los demás (inventados por el servidor, repetidos tras una revocación, ilegibles) se borran.
- Los enlaces cuentan como accesos para «mover algo fuera» (como un grant: `link:<id>` en el servidor y en el llavero).

### 2.9 Solicitud de archivos
Change 11, D-026.
1. El dueño crea `(pk_req, sk_req)` en su navegador. `sk_req` va cifrada con `K_owner` (AAD `fd/v1/req-owner‖requestId‖folderId‖epoch`) y, al abrirla, se comprueba que corresponde a la `pk_req` publicada.
2. URL: `/r/<requestId>#base64url(pk_req‖reqSecret)` con `reqSecret = HKDF(sk_req, "fd/v1/req/fragment")`. Para abrir una sesión de remitente hay que probar el fragmento: `reqAuth = HKDF(reqSecret, "fd/v1/req/auth")`; el servidor guarda `sha256(reqAuth)` y compara en tiempo constante (fallos limitados por IP). Con solo el id no se sube nada. El título va cifrado con `K_title = HKDF(reqSecret, "fd/v1/req/title")`, AAD `fd/v1/req-title‖requestId`: el remitente lo lee, el servidor no. El remitente usa la `pk_req` del fragmento, nunca una del servidor.
3. El remitente (sin cuenta) genera NK y CVK por archivo, cifra contenido y `enc_meta` (nombre y, si se pide, su nombre) y sella la NK: `wrapped_key = crypto_box_seal("fd/v1/seal-req"‖nodeId‖requestId‖NK, pk_req)`, `wrap_kind = sealed_request`, `wrap_ref = requestId`.
4. El servidor: prueba del fragmento y Turnstile (si está configurado) para obtener un token HMAC de remitente; límites de ritmo por IP (también al cancelar); caducidad, cierre manual, máximo de archivos y de bytes (contados al reservar, devueltos si se cancela); cuota del dueño sin cifras (los `quota_exceeded` cuentan por IP, por solicitud y por dueño); topes de bytes anónimos en subida por archivo, por solicitud, por dueño y global (`FD_ANON_MAX_PENDING_BYTES`, 10 GB); una subida anónima sin progreso caduca en 1 h (cada trozo la renueva) y, en todo caso, a las 24 h de crearse. Cada token identifica una sesión: solo esa sesión continúa o cancela sus subidas. Cerrar cancela las subidas en curso.
5. **Aceptación diferida, con NK nueva.** La NK sellada la eligió el remitente, o el servidor (que puede sellar lo que quiera hacia `pk_req`): conservarla le dejaría leer lo que el dueño escriba después en ese nodo. Aceptar es como rotar el archivo: el navegador del dueño abre la NK sellada con `sk_req`, genera una NK nueva envuelta por la carpeta a epoch + 1, re-cifra `enc_meta` y re-envuelve la CVK de todas las versiones; `POST /api/nodes/:id/adopt` lo aplica en una transacción y comprueba la epoch del archivo y la de la carpeta, que sea un archivo hoja sin enlaces, que todas sus versiones estén completas y que el lote las cubra exactamente.
   - Cuarentena: el navegador no acepta (ni cuenta como recibido) lo que una solicitud no crea: algo que no sea un archivo, con hijos o con más de una versión. Tampoco lo de una solicitud borrada aquí ni lo de una cuya `sk_req` no sea de la epoch vigente de la carpeta. En la rotación, eso mismo se trata como ilegible.
   - La respuesta de `adopt` solo se acepta si trae exactamente lo enviado: el sobre nuevo, la epoch + 1, la misma carpeta y `wrap_kind = parent`. Si no, la web vuelve a sincronizar y el archivo sigue pendiente (`adopt_unverified`, D-032).
   - Hasta aceptarlo, el archivo se muestra (se abre con `sk_req`, marcado como «recibido, sin aceptar»), pero nada nuevo se escribe con su NK. La web lo impide por su cuenta, porque un servidor malicioso puede hacer fallar `adopt` a propósito: rechaza renombrar, mover, restaurar en otro sitio, versión nueva o «reemplazar», compartir y enlazar, y el diálogo de duplicados solo ofrece «conservar ambos». Copiar sí se puede (la copia lleva NK nueva). La opción «Aceptar primero» reintenta la aceptación y enseña el error si falla. El servidor también rechaza renombrarlo, moverlo, restaurarlo en otro sitio, versiones nuevas, compartirlo o enlazarlo (`409 request_pending` o `conflict`).
   - Lo ven solo el dueño: a destinatarios y editores no se les sirven los archivos sin aceptar en el árbol compartido, ni `wrap_ref`, ni el tipo real de envoltura.
   - El nombre del remitente es texto libre que pone quien sube: la web lo enseña como «declarado por el remitente», nunca como identidad.
   - Borrar una solicitud exige no tener archivos pendientes. El id queda en la lista `gone` del llavero: si el servidor la resucita, ni se abre su `sk_req` ni se acepta nada con ella, y la rotación la descarta.
6. **Rotación**: el plan incluye las solicitudes de la carpeta y sus archivos pendientes. Se re-cifra `sk_req` a epoch + 1 si abre con la MK; los archivos pendientes de una solicitud válida se aceptan durante la rotación (quedan envueltos por la NK nueva de su carpeta). Las solicitudes no auténticas se borran y sus archivos pendientes quedan indescifrables (cuarentena, D-025).

### 2.10 Importación USB (servidor, solo admin; change 17, D-031)
El trabajo lee la ruta montada (solo lectura) y, por cada carpeta y archivo, genera en Node con `@fers-drive/crypto` una NK nueva (y una CVK nueva por archivo), cifra el contenido en FDRV, `enc_meta` con la NK y `enc_vmeta` con la CVK, y **sella cada NK** para el admin: `crypto_box_seal("fd/v1/seal-import"‖nodeId‖importId‖NK, pk_enc_admin)` (`wrap_kind=sealed_import`, `wrap_ref=importId`). Las claves se borran tras cada archivo. El id de la importación y el de su carpeta raíz los genera el navegador del admin y los anota en su llavero cifrado (`imports`: `{id, root, dest, startedAt, closed}`) antes de pedirla: solo abre y acepta nodos de importaciones propias, abiertas y bajo esa carpeta (la raíz sin aceptar, en `dest`); se cierra al verla terminada sin pendientes, a mano o a los 30 días. Las cachés de NK, nombres y metadatos se indexan por forma de envolver, referencia, padre, epoch y sobre, y se vacían para el subárbol si el servidor cambia cualquiera de ellos. Un nodo envuelto por un padre importado sin aceptar no se abre (`no key path`), y al aceptar se olvidan las NK en caché del subárbol. Un id de nodo con lápida no se reutiliza al reanudar. La aceptación (`rekeySealedImport`, mismo núcleo que `rekeySealedFile`) va de arriba abajo por lotes: NK nueva envuelta por el padre (epoch +1), `enc_meta` recifrado y CVK re-envueltas. Hasta aceptar, nada se crea dentro y no se rota (`import_pending`). El informe de errores se sella con `"fd/v1/import-report"‖importId`. El estado para reanudar (selección, clave de ids y errores) se cifra con HKDF(`FD_SERVER_SECRET`, `fd/v1/import-state`) y se borra al terminar, al cancelar o a los 7 días de fallar. Excepción documentada: durante la importación el servidor ve el claro (datos del propio admin); nunca se persiste en claro ni se registran nombres o rutas.

En la web (D-032), la NK abierta de un sobre `seal-import` es un handle de origen `sealed` en el worker: sirve para leer nombres y contenido, nunca para cifrar nada nuevo, y sus CVK no cifran trozos ni se re-envuelven. La única salida es `rekeySealedImport` bajo una carpeta con NK `own`. El camino de claves de un nodo `sealed_import` incluye su ancla del llavero y la cadena de carpetas hasta la raíz de la importación, y `accept` devuelve cada nodo tal como queda para comprobarlo campo a campo antes de darlo por aceptado.

### 2.11 Subida por trozos
1. `POST /files` (id generado por el cliente, padre, wrapped_key, enc_meta) o `POST /nodes/:id/versions` (versionId, blobId aleatorio nuevo, wrapped_cvk, enc_vmeta, cabecera 64 B, tamaño cifrado; el servidor comprueba que el blobId de la cabecera coincide). El servidor reserva cuota y crea un temporal.
2. El worker cifra trozos de 1 MiB (2–4 en paralelo) y agrupa hasta 32 por petición (máx. 47, < 50 MB).
3. `PUT /uploads/:id/chunks?from=i&count=k` con `sha256` del cuerpo; escritura en `64 + i·(C+28)`.
4. Reanudar: `GET /uploads/:id` → rangos recibidos; CVK desde wrapped_cvk; el usuario reelige el archivo (si no coincide nombre/tamaño/lastModified, versión nueva).
5. `POST /uploads/:id/complete`: tamaño, fsync, rename, versión completa, puntero `current_version`, retención (10 versiones o 30 días).

### 2.12 Descarga con Range y vídeo
- P = tamaño en claro, C = 1 MiB, n = max(1, ⌈P/C⌉), S = 64 + P + 28·n.
- Rango `[a, b]` → `i0 = ⌊a/C⌋`, `i1 = ⌊b/C⌋`; pedir `[64 + i0·(C+28), min(64 + (i1+1)·(C+28), S) − 1]`; verificar antes la cabecera (blobId y compromiso), descifrar con `final = (i == n−1)` y recortar; con relleno, el rango debe quedar dentro del tamaño real. n sale de enc_vmeta y debe cuadrar con S.
- Vídeo/audio: Service Worker con `{streamId, blobId, CVK, P, realSize}`; `<video src="/_stream/<id>">` → 206 en claro.
- Descargas grandes: File System Access (Chromium) o stream del SW; Blob solo ≤ 1 GB.

### 2.13 Versión nueva, mover, renombrar, copiar
- Versión: CVK nueva; NK igual.
- Mover: re-envolver la NK con la K_wrap del nuevo padre (AAD con `newParentId`); `PATCH /nodes/:id {parentId, wrappedKey, expectedParentId}`; el servidor comprueba permisos y ciclos.
- Renombrar: re-cifrar enc_meta con nonce nuevo.
- Copiar (D-018): versión nueva (versionId nuevo) en el nodo nuevo que apunta a una copia física del blob con el **mismo blobId**; la misma CVK se re-envuelve bajo la NK nueva (AAD `fd/v1/cvk‖versionId_nuevo‖nodeId_nuevo‖epoch`) y `enc_vmeta` se reutiliza tal cual (su AAD lleva blobId).

### 2.14 Papelera y versiones
`trashed_at`/`trashed_by` sin tocar claves; restaurar a la raíz si falta el padre; purga a 30 días, retención y restauración de versión las hace el servidor sin claves.

### 2.15 Búsqueda y escala
`GET /sync?since=0` → nodos visibles con wrapped_key y enc_meta, y los árboles recibidos (§2.7). El navegador descifra los nombres (por lotes en el worker: `decryptChildNames` abre cada NK con la K_wrap del padre y la pone a cero sin crear handles, solo para hijos del camino normal de `key()`) y mantiene un índice propio en memoria (change 12, D-027):
- **Huella** por nodo: SHA-256 de `enc_meta` y del camino de claves (sobre de la NK, padre, forma de envolver, epoch, origen propio o grant más cercano; en la raíz de un grant, id, rol, sobre sellado, firma y claves del dueño). Si cambia, el nombre se vuelve a descifrar por el store con sus reglas (M1, A2, D-026).
- El índice solo encuentra candidatos: los nombres y rutas que se muestran se descifran por el store, y si no coinciden se corrige el índice o se descarta el resultado. La caché de nombres del store se indexa por el camino de claves completo (D-032): un nombre descifrado por otro camino nunca se devuelve.
- **Datos locales**: `encryptLocal(MK, userId, uso, JSON)` con K_local, AAD `fd/v1/local ‖ 0 ‖ userId ‖ utf8(uso)`, usos `search-index` y `recent` (actividad «abierto/subido» de Recientes); la app Android usa además `uploads` (cola de subidas sin terminar, sin claves de contenido, en su almacenamiento privado). Solo se guardan en IndexedDB (`fd-local`) si al entrar se marcó «Recordar este dispositivo»; si no, viven en memoria y al cerrar sesión se borra lo de esa cuenta. **Lo que queda en un dispositivo recordado**: un registro por cuenta y uso con clave `userId:uso` (delata qué cuentas usaron el navegador), de tamaño aproximado al número de nombres (relleno Padmé), y la marca `fd.local.keep.<userId>` en `localStorage`. Sin la MK son sobres opacos. Ajustes → «Borrar datos locales de este dispositivo». Al terminar la sesión el índice se vacía de la memoria.
- **La consulta** no sale del navegador ni queda en la URL: `/search` lleva la consulta y los filtros en `history.state` (sobrevive a recargar y a atrás/adelante en la pestaña; puede quedar en la restauración de sesión del navegador, en el disco local). Mostrar resultados no pide metadatos, versiones ni miniaturas (§ change 13) por resultado; la vista previa se carga al abrir.
- Recorrido lineal por trozos en lugar de minisearch.

### 2.16 Deduplicación
No.

### 2.17 Miniaturas y vistas previas (D-028)
- Las genera el navegador de quien puede escribir la versión, al subirla o bajo demanda. El servidor no puede hacerlo: no ve el contenido.
- Clave: `K_deriv = HKDF(CVK, "fd/v1/deriv/<kind>")`, con `kind ∈ {thumb, preview}`. De `K_deriv` y el `blobId` de la versión salen `K_content`/`K_commit` (como en §3.2). El formato es FDRV v1, con trozos de 1 MiB.
  - Un derivado no descifra como el original ni como el otro tipo.
  - El `blobId` lo ata a su versión.
  - La CVK no cambia al compartir, rotar o copiar, así que los derivados no se re-cifran.
- Claro: `u32be(len) ‖ imagen ‖ ceros` hasta Padmé(4 + len); el tamaño cifrado solo deja ver el orden de magnitud.
- La imagen solo puede ser WebP (fijo) o JPEG, ≤ 256 KiB (`thumb`) o ≤ 2 MiB (`preview`). Al cifrar y al descifrar se comprueban la firma y que la cabecera declare un lado ≤ 256 / ≤ 1024 px.
  - Ni siquiera alguien con la CVK puede colar una bomba de píxeles.
  - Aun así, el derivado descifrado se decodifica y re-codifica en un worker con tope de tiempo antes de mostrarse.
- Se re-codifican desde un canvas, sin EXIF, GPS ni otros metadatos del original.
- Decodificación de lo no fiable:
  - dimensiones leídas de la cabecera antes de decodificar (≤ 50 MP, ≤ 30 000 px de lado);
  - un worker sin claves con tope de tiempo (`terminate`);
  - ICO: IHDR de sus entradas PNG; HEIF/AVIF con una sola `ispe` en una `meta` completa;
  - SVG solo como `<img>` con topes de `<use>`, filtros y elementos, y bajo demanda solo los propios;
  - pdf.js con un worker por documento (terminado al cerrar o por tiempo), sin XFA, sin fuentes en el documento, sin anotaciones ni capa de texto, y sin publicar su intérprete de scripts.
- Servidor: `PUT`/`GET /api/versions/:versionId/derivatives/:kind` (escribir/leer la versión) y `GET /api/public/links/:id/derivatives/:versionId/:kind`.
  - Por enlace: con el token; la miniatura no cuenta, pero con el tope agotado da `410`; la vista previa cuenta como descarga.
  - Sustituir un derivado existente: solo el dueño o quien subió la versión.
  - Valida tamaño y cabecera con el `blobId`.
  - Cuota del dueño.
  - Borrado encolado por disparador con la versión.
  - Incluidos en los respaldos.
  - Archivos de solicitud sin aceptar: `409 request_pending` (nunca se aceptan miniaturas del remitente).

### 2.18 Camino de claves, origen de las NK y suelos de epoch (D-032)
Revisión global frente a un servidor malicioso: la caché de NK de la web se indexaba por el sobre y no por cómo se abre. Con el mismo sobre, el servidor podía hacer pasar una NK que conoce (sellada hacia `pk_req`, o de un árbol recibido) por una propia y conseguir que el dueño cifrara con ella nombres, versiones y nodos hijos.
- **Descriptor del camino** (`DriveStore.keyPathDescriptor`): origen (propio o el grant recibido más cercano), si es mi raíz, tipo, padre, `wrap_kind`, `wrap_ref`, epoch y sobre; en la raíz de un grant, el grant entero (id, rol, epoch, sobre, firma, claves del dueño y su estado en el llavero); para `sealed_request`, la solicitud (id, carpeta, epoch, copia del dueño y `pk_req`). El camino de un nodo es la cadena de las generaciones de su descriptor y de los de cada padre del que se deriva su NK (`keyPath`); cualquier cambio da una generación nueva, que nunca se repite.
- Las cachés de NK, nombres y metadatos se indexan por ese camino. Lo abierto por un camino anterior no se reutiliza y se poda en cada sincronización.
- `key()` es estricto con la forma de envolver: la raíz solo con `master`, el resto solo con `parent` (o la rama de su `wrap_kind` externo). Lo demás no tiene camino.
- **Origen en el worker**: cada handle de NK lleva `own`, `sealed`, `grant:<id>` o `link`, y lo que se abre con él lo hereda. Cifrar algo nuevo (`encryptNodeName`, `prepareVersion`, `createChildNode`, `createContentKey`, `rewrapContentKey`, `rewrapNodeKey`) rechaza `sealed` y `link`. Compartir, enlazar, rotar y aceptar exigen `own`. Mover exige el mismo origen en las dos NK. La web manda además el `scope` que espera (`own` o `grant:<id>`), y otro origen se rechaza (`key_origin`).
- **Suelos de epoch** (en `enc_prefs`, bajo su contador anti-reversión): tras una rotación comprobada, `epochs[raíz] = epoch nueva`; el destinatario anota en `grantEpochs` la mayor epoch de cada grant cuya firma verificó. Un nodo propio o un grant por debajo de su suelo no abre su NK ni deja escribir (`key_rollback`), y lo que cuelga de él tampoco. Basta con la raíz: los sobres antiguos de dentro estaban envueltos por la NK antigua de la raíz, que ya no se abre.
  - Se comprueba toda la cadena en cada `key()`, también con la NK en caché. Mover y restaurar a la raíz comprueban la cadena del nodo y la del destino antes de re-envolver.
  - Sin llavero cargado no se conocen los suelos: se puede leer, pero ninguna NK se guarda en caché y no se escribe nada (`ensureWritable` exige el llavero).
  - **Marcas locales** (`localStorage`, `fd.epochs.<raíz>`, compartidas por las pestañas): la mayor epoch con la que este navegador abrió de verdad cada nodo propio y cada grant. La epoch va en el AAD del sobre (o en la firma del grant), así que el servidor no puede inflarla. Una menor después es una reversión, aunque el servidor sirva un llavero anterior a esa pestaña.
  - **Relectura del llavero**: `/api/sync` anuncia `prefsVersion`; si cambió (otra pestaña u otro dispositivo anotó un suelo), la web lo relee con las mismas comprobaciones de contador y bifurcación. También si otra pestaña vio un contador mayor. Escribir lo exige al día.
  - Las escrituras del llavero van en una cola (no compiten entre sí en la pestaña); ante un conflicto se relee sin vaciar lo cargado. Un fallo al anotar un suelo se muestra; la marca local sigue valiendo.
  - Se olvidan los suelos de lo que el usuario purga y de los grants que abandona, nunca por lo que el servidor deje de mostrar. Cerca del tope de `enc_prefs` (80 %) la web avisa.
- **Subidas recuperadas**: solo se ofrecen y se reanudan donde se puede escribir ya, con la epoch vigente del nodo; nunca en un archivo recibido sin aceptar. Al cargar la página no se lanza ninguna rotación por una lista del servidor: lo que tiene una rotación pendiente se omite, y lo que nunca podrá terminarse (archivo sin aceptar, otra epoch, ilegible) se cancela en el servidor.
- **Miniaturas y vistas previas**: la caché se indexa por nodo, camino de claves y versión (no solo por la versión), y la versión debe ser la vigente del nodo.
- **CVK**: llevan el origen de la NK con la que se abrieron. Una CVK de origen `sealed` o `link` no cifra trozos ni derivados ni se re-envuelve bajo otra NK; copiar un archivo recibido sin aceptar no se permite.
- **App Android** (explorador nativo, `DriveTree`): el árbol propio y, aparte, lo recibido; ninguna cadena pasa de uno a otro y un id propio manda. Cada NK abierta recuerda los campos de envoltura de su nodo y la NK abierta de su padre, y solo vale si los dos siguen siendo los mismos: equivale al camino completo. Aplica los mismos suelos en toda la cadena y en cada uso, relee el llavero cuando cambia `prefsVersion` y guarda sus marcas en el teléfono. La raíz no deja marca, porque su sobre no liga la epoch: solo cuenta su suelo del llavero. Los nodos `sealed_*` no los abre: los deja a la web. **Escribir** (`assertWritable`, en el mismo turno en que cifra y en cada reintento) exige la cadena completa hasta la raíz propia, todo aceptado, los suelos, el llavero al día y ninguna rotación pendiente (ni comprometida en el llavero ni marcada por el servidor). **Lo recibido** sigue `syncShared`: solo dueños con las claves fijadas en el llavero y al día; el padre de un nodo, solo si vino en la lista del mismo grant y del mismo dueño; se abre desde el grant más cercano, con su firma, y los suelos se miran en toda la cadena, también el de cada grant. La epoch de un grant abierto se anota en el teléfono, no en el llavero: la app no lo escribe. Escribir ahí exige un grant de editor firmado y, justo antes de cada escritura y otra vez al completar una subida, que el grant y la cadena que sirve el servidor sean los mismos con los que se cifra (un servidor que mienta en las dos cosas solo queda acotado por los suelos). La app no rota: mover o restaurar quitando acceso a alguien, según los grants del llavero, se rechaza antes de cambiar nada y se ofrece en la web. Cada creación usa NK, CVK y nonces nuevos, y una CVK solo cifra un contenido: si el archivo del teléfono cambia, o no se puede saber, se empieza con otra. Los vectores `tree.json` (web → app) y `android-write.json` (app → web) comprueban las dos implementaciones.
- **Restaurar un respaldo de la BD**: las epochs y el llavero vuelven atrás de verdad, y cada dispositivo que vio algo posterior lo trata como una reversión (`key_rollback`, `keyring_rollback`): lo afectado queda bloqueado. Es lo correcto ante un servidor que no se distingue de un respaldo. Recuperación: el administrador avisa de la restauración y cada usuario, en cada dispositivo, usa en Ajustes «Olvidar las referencias de claves de este dispositivo» (borra las marcas y el contador visto, con confirmación) y recarga. Los suelos del llavero restaurado son coherentes con el árbol restaurado (mismo volcado).
- **No autenticado (residuo documentado)**:
  - El `type` de un nodo no va en ningún AAD. Autenticarlo exigiría cambiar el formato de `enc_meta`. Mientras, el tipo forma parte del descriptor: si el servidor lo cambia, todo se vuelve a abrir y comprobar por el camino nuevo.
  - El AAD de `enc_meta` solo liga el `nodeId` (ni la epoch ni el tipo). Un `enc_meta` antiguo del mismo nodo con la misma NK se puede repetir (p. ej. un nombre anterior); tras rotar, la NK cambia y deja de abrir. Ligar más campos exigiría un AAD versionado con lectura de los dos formatos; se deja para un cambio de formato.
  - Con la ayuda del servidor, un lector de una carpeta compartida (conoce su NK) puede colar archivos en ella, y lo aceptado de una solicitud se ve como propio. El aviso de privacidad lo dice (versión 3).

## 3. Datos

### 3.1 Esquema de BD (columnas relevantes)
- `users`: id, username, role, status (pending_setup|active|disabled), auth_hash, kdf_alg, kdf_salt(16), kdf_mem_kib, kdf_iters, kdf_par, recovery_auth_hash, wrapped_mk_pw, wrapped_mk_rec, pk_enc(32), pk_sign(32), pk_sig(64), wrapped_sk_enc, wrapped_sk_sign, identity_key_version, enc_prefs, prefs_version, totp_secret_enc, totp_enabled, crypto_format.
- `sessions`: id, user_id, token_hash, stage (pending_totp|full), session_secret(32), remember, expires_at, last_seen.
- `nodes`: id (generado por el cliente, validado único), owner_id, parent_id, type, enc_meta, wrapped_key, wrap_kind (master|parent|sealed_request|sealed_import), wrap_ref, key_epoch, current_version_id, trashed_at, trashed_by, created_at, updated_at, change_seq, cipher_bytes.
- `stars(user_id, node_id)`.
- `file_versions`: id, node_id, blob_id (16 B, el de la cabecera; puede repetirse entre versiones que comparten contenido por copia), wrapped_cvk, enc_vmeta, format_version, content_alg, chunk_log2, cipher_size, storage_target_id, storage_path, status (uploading|complete), created_by, created_at.
- `derivatives`: version_id (cascada), kind (thumb|preview), storage_*, cipher_size, created_by; único por (version_id, kind); disparador `AFTER DELETE` que encola el objeto en `blob_deletions` (13).
- `uploads`: id, version_id, received, expires_at.
- `shares`: id, node_id, owner_id, grantee_id, grantor_id, role, sealed_key, signature, key_epoch, grantee_key_version, created_at, updated_at.
- `pending_rotations`: node_id, owner_id, created_at (rotación pendiente tras revocar).
- `links`: id, owner_id, node_id, key_epoch, wrapped_nk, owner_copy (106 B), auth_hash (sha256 de linkAuth), pw_salt, pw_mem_kib, pw_iters, expires_at, max_downloads, download_count, created_at, updated_at. Revocar borra la fila.
- `file_requests`: id, owner_id, folder_id, key_epoch, pk_req, owner_key (sk_req con K_owner), enc_title, ask_name, expires_at, max_files, max_bytes, used_files, used_bytes, closed_at, created_at.
- `uploads` (change 11): `user_id` nulo para remitentes anónimos, con `request_id` y `anon_token_hash`.
- `imports`: id, admin_id, source_path, status, contadores.

Sobre de objetos pequeños: `[ver u8 = 1][alg u8][nonce 24 B][ct‖tag 16 B]`; alg 1 = XChaCha20-Poly1305-IETF; alg 2 = sealed box `[1][2][sealed]`. El AAD se reconstruye del contexto. enc_meta: JSON con relleno a múltiplo de 64 B (Padmé > 1 KiB).

### 3.2 Formato de archivo cifrado en disco (v1)
```
Cabecera 64 B:
  0  magic "FDRV" (4)
  4  format_version u8 = 1
  5  content_alg u8 = 1 (AES-256-GCM, nonce aleatorio por trozo)
  6  chunk_log2 u8 = 20 (1 MiB)
  7  flags u8 (bit0 = con relleno)
  8  blobId (16)
  24 commit = HMAC-SHA256(K_commit, bytes[0..24)) (32)
  56 reservado (8, ceros)
Trozo i (0..n−1): nonce (12, aleatorio) ‖ AES-GCM(K_content, pt_i) (|pt_i| + 16)
  AAD_i = "FDC1" ‖ blobId ‖ u64be(i) ‖ u8(final)
  |pt_i| = C salvo el último (1..C; archivo vacío = un trozo vacío; un trozo final vacío con i > 0 se rechaza)
  blobId (D-018): UUID aleatorio por contenido cifrado (no por versión); enc_vmeta usa AAD "fd/v1/vmeta" ‖ blobId
```

## 4. Parámetros y versionado

| Elemento | v1 |
|---|---|
| KDF de contraseña (cliente) | Argon2id v1.3 (libsodium `crypto_pwhash`), m = 64 MiB, t = 3, p = 1, salt 16 B, salida 32 B; objetivo ≤ 2 s en móvil medio |
| Suelo del cliente | m ≥ 64 MiB, t ≥ 3 |
| Hash de authKey (servidor) | argon2id m = 19 MiB, t = 2, p = 1 |
| Contraseña de enlace | Argon2id 64 MiB, t = 3 |
| Clave de recuperación | 128 bits + checksum, Crockford base32 `FDRK-XXXX-…` |
| Subclaves | HKDF-SHA256 (WebCrypto), `fd/v1/*` |
| Envoltura y metadatos | XChaCha20-Poly1305-IETF, nonce 24 B |
| Contenido | AES-256-GCM (WebCrypto), trozos 1 MiB, nonce 96 bits aleatorio, 28 B por trozo |
| Clave pública | X25519 sealed box; Ed25519 |
| Petición de subida | 32 trozos (≈ 32 MiB), máx. 47 |
| Relleno de tamaño | Padmé, desactivado por defecto, configurable |

Versionado: `ver`/`alg` en sobres, `format_version`/`content_alg` en blobs, `kdf_alg` y parámetros por usuario, `key_epoch` por nodo, `identity_key_version`. Migración perezosa; etiquetas `fd/v2/` si cambia la semántica; poscuántico (X25519 + ML-KEM-768) reservado como alg 3.

Librerías: **libsodium-wrappers-sumo** (Argon2id, XChaCha, sealed box, Ed25519, BLAKE2b; carga perezosa en el worker), **WebCrypto** (AES-GCM, HKDF, HMAC, claves no extraíbles; igual en Node 22), **@node-rs/argon2** (servidor), **@scure/base**, **zxcvbn-ts**, **minisearch**. Todo en `packages/crypto`, isomórfico.

## 5. Modelo de amenazas

**Protege**: admin curioso o servidor pasivo; robo de disco o respaldo (queda ataque offline de diccionario al coste de Argon2id: política de contraseña fuerte); manipulación de datos por el servidor (AAD, commit, marca de final); sustitución de pk de solicitud (pk en `#`) o de usuario (TOFU + huellas); revocación con rotación.

**No protege**: servidor activo que sirve JS alterado, o Cloudflare inyectando scripts (mitigaciones: builds reproducibles con hashes publicados, hash visible en «Acerca de», comando `fers-drive verify <url>`, desactivar Rocket Loader/Email Obfuscation/Zaraz); XSS con sesión activa (CSP estricta `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; require-trusted-types-for 'script'`, sin scripts de terceros, claves solo en el worker, contenido nunca como HTML, PDF con pdf.js pintado en un canvas con su propio worker (D-028), blobs como octet-stream + nosniff); Turnstile (aislar en iframe sandbox si funciona); retroceso u ocultación por el servidor (salvo lo que impiden los suelos de epoch tras una rotación comprobada y el contador del llavero, §2.18 y A2); colar contenido en un árbol compartido con la ayuda de un lector; claro durante importación USB.

**Metadatos que se filtran**: tamaños, número de trozos, estructura del árbol, fechas, quién comparte con quién, enlaces y solicitudes, patrones de acceso/IP, destacados, existencia de miniatura, cuotas, nombres de usuario.

## 6. Plan de pruebas

1. Vectores: RFC 5869, NIST CAVP, draft XChaCha, RFC 7748, RFC 8032; Argon2id p = 1 cruzando libsodium y @node-rs/argon2; vectores propios en `packages/crypto/test-vectors/*.json` (RNG inyectable solo en pruebas).
2. Interoperabilidad Node ↔ navegadores (Chromium, Firefox, WebKit).
3. Negativas: manipular cada byte de cabecera/nonce/ct/tag, reordenar/quitar/añadir trozos, blob de otra versión, enc_meta/wrapped_key de otro nodo, padre cambiado, KDF bajo el suelo, grant con firma inválida, checksum de RK; fuzzing con fast-check.
4. Propiedad de Range con fast-check.
5. E2E «el servidor no recibe secretos»: canarios en nombre y contenido; interceptar peticiones y grep en BD, almacenamiento y logs.
6. Flujos: cambio de contraseña, recuperación, reinicio, rotación, mover, recarga.
7. Rendimiento: 4 GB en el worker con < 150 MB de memoria; Argon2id en móviles reales; sincronización de 50 000 nodos.
8. Revisión del diseño en el change 15.

## 7. Decisiones tomadas sobre los puntos abiertos

1. Orden: la criptografía base va antes que las cuentas (`02-criptografia-cliente`, `03-cuentas-sesiones`). La CLI solo crea `pending_setup` con enlace de configuración.
2. USB: sealed box hacia el admin y aceptación desde su cliente (excepción de claro documentada).
3. Argon2id dividido; `kdf_alg` reservado para OPAQUE.
4. Rotación al revocar activada por defecto en carpetas, omitible en subárboles enormes.
5. Relleno de tamaños soportado, desactivado por defecto.
6. RK en Crockford base32 + «kit de emergencia» descargable.
7. TOFU con aviso de cambio y huella en el perfil; QR más adelante.
8. Copiar reutiliza la CVK y el blobId (D-018).
9. Archivos de remitentes anónimos: límites de tamaño/caducidad y aviso al dueño.
10. Robo de dispositivo con «recordar»: caducidad, revocación remota, re-autenticación.
11. Verificar en la primera tarea del 02: memoria de Argon2id en iOS Safari, Range vía SW en Safari iOS, Turnstile en sandbox.
12. Poscuántico diferido.

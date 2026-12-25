# criptografia-cliente Specification

## Purpose

Criptografía de extremo a extremo v1 en el cliente (`@fers-drive/crypto` y worker web): derivación de claves con Argon2id y HKDF, clave de recuperación, jerarquía de claves envueltas con contexto autenticado, identidad y firmas, metadatos cifrados y formato de archivo por trozos con Range, de modo que el servidor y el admin nunca ven contenido, nombres ni claves.

## Requirements

### Requirement: Derivación de claves desde la contraseña con suelo
El cliente SHALL derivar `authKey` y `KEK_pw` aplicando Argon2id v1.3 (m = 64 MiB, t = 3, p = 1, salt de 16 B) a la contraseña normalizada en NFC y HKDF-SHA256 con las etiquetas `fd/v1/auth` y `fd/v1/pw-kek`, y MUST rechazar parámetros por debajo del suelo (m < 64 MiB, t < 3, salt ≠ 16 B), por encima del techo (m > 1 GiB, t > 16) o con p ≠ 1.

#### Scenario: Parámetros v1
- **WHEN** se derivan claves con la misma contraseña y salt
- **THEN** se obtienen siempre el mismo authKey y la misma KEK_pw, distintas entre sí, y coinciden con los vectores de `test-vectors/kdf.json`

#### Scenario: Servidor que rebaja los parámetros
- **WHEN** el prelogin devuelve m = 1 MiB o t = 1
- **THEN** la derivación falla con `kdf_below_floor` y no se calcula ni envía ningún authKey

#### Scenario: Interoperabilidad con el servidor
- **WHEN** se calcula Argon2id con libsodium y con `@node-rs/argon2` (p = 1) para las mismas entradas
- **THEN** ambos resultados son idénticos

### Requirement: Clave de recuperación con checksum
La clave de recuperación SHALL tener 128 bits aleatorios más un checksum de 32 bits, presentarse como `FDRK-` seguido de 8 grupos de 4 caracteres Crockford base32, aceptar minúsculas, espacios, guiones, ausencia de prefijo y las confusiones O/0 e I/L/1, y MUST rechazar con `recovery_checksum` cualquier clave cuyo checksum no cuadre.

#### Scenario: Error de tecleo
- **WHEN** el usuario cambia un carácter de su clave de recuperación
- **THEN** la clave se rechaza antes de contactar con el servidor

#### Scenario: Escritura tolerante
- **WHEN** el usuario escribe la clave en minúsculas, sin prefijo y con «O» en lugar de «0»
- **THEN** se obtiene la misma RK y las mismas recAuth y KEK_rec

### Requirement: Sobres con contexto autenticado
Cada clave envuelta y cada metadato SHALL cifrarse con XChaCha20-Poly1305 en el sobre `[1][1][nonce 24][ct‖tag]` con un AAD reconstruido de sus identificadores (usuario, nodo, padre, versión, epoch, tipo), y el cliente MUST rechazar un sobre si cualquiera de esos identificadores no coincide o si se altera cualquier byte.

#### Scenario: Clave de otro nodo
- **WHEN** el servidor entrega la `wrapped_key` o el `enc_meta` de un nodo como si fuera de otro, o cambia el padre o el epoch
- **THEN** el desenvolvimiento falla con `decrypt_failed` y no se usa ninguna clave

#### Scenario: Admin que lee la base de datos
- **WHEN** el admin examina `enc_meta`, claves envueltas o vectores de sobres
- **THEN** no encuentra nombres de archivo ni claves en claro, y los metadatos de distinta longitud tienen el mismo tamaño cifrado hasta el bloque de 64 B

### Requirement: Identidad, firmas y claves selladas
El cliente SHALL generar pares X25519 y Ed25519, firmar `fd/v1/pk ‖ userId ‖ pk_enc` y cada grant (`grantId`, `nodeId`, `granteeId`, rol, epoch y BLAKE2b del sobre sellado), con cargas selladas separadas por dominio (`fd/v1/seal-user|seal-req|seal-import`); la NK de un grant MUST abrirse solo tras verificar su firma (`openGrant`) y toda apertura MUST comprobar que el nodo y el epoch (o la solicitud o la importación) son los esperados.

#### Scenario: Grant manipulado
- **WHEN** el servidor cambia el rol, el epoch, el destinatario o el sobre de un grant firmado
- **THEN** la verificación de la firma falla

#### Scenario: Grant con firma inválida
- **WHEN** el destinatario abre un grant con `openGrant` y la firma no es del que comparte o no cubre los campos recibidos
- **THEN** falla con `invalid_signature` sin abrir la NK

#### Scenario: Sobre de otro uso
- **WHEN** un sobre sellado para una solicitud se presenta como importación (o como grant) con el mismo par de claves
- **THEN** la apertura falla con `context_mismatch`

#### Scenario: NK sellada redirigida
- **WHEN** el servidor sirve una NK sellada para el nodo A como si fuera del nodo B
- **THEN** la apertura falla con `context_mismatch`

### Requirement: Formato de archivo v1 por trozos
El contenido SHALL cifrarse con una cabecera de 64 B (`FDRV`, parámetros, `blobId` aleatorio por contenido y HMAC de compromiso) seguida de trozos de 1 MiB AES-256-GCM con nonce aleatorio y AAD `FDC1 ‖ blobId ‖ u64be(i) ‖ u8(final)` (S = 64 + P + 28·n), y el descifrado MUST fallar ante bytes alterados, trozos reordenados, quitados o añadidos, un trozo final vacío con índice > 0, truncado o un blob de otro contenido.

#### Scenario: Truncado en frontera de trozo
- **WHEN** el servidor sirve el blob sin su último trozo
- **THEN** el descifrado en streaming termina con error y el claro no se da por válido

#### Scenario: Blob de otro contenido
- **WHEN** se entrega un blob con otro blobId o cifrado con otra CVK
- **THEN** la verificación de la cabecera falla

#### Scenario: Copia que reutiliza la CVK
- **WHEN** se copia un archivo (versión nueva en otro nodo, copia física del blob con el mismo blobId y la CVK re-envuelta)
- **THEN** la copia se descifra desde la versión nueva y la envoltura original no sirve en el contexto del nodo nuevo

#### Scenario: Memoria acotada
- **WHEN** se cifra y descifra en streaming un archivo de 256 MiB (o 4 GiB en medición manual)
- **THEN** la memoria adicional se mantiene por debajo de 96 MiB, independiente del tamaño

### Requirement: Descarga parcial con Range
El cliente SHALL traducir un rango en claro `[a, b]` a los trozos `⌊a/C⌋..⌊b/C⌋` y al rango cifrado correspondiente, descifrarlos con la marca de final correcta y recortar, y MUST rechazar bytes que no cubran exactamente el plan o un tamaño declarado incoherente.

#### Scenario: Range sin cabecera verificada
- **WHEN** se intenta descifrar un rango con una cabecera de otra CVK o blobId, verificada con otras claves o forjada
- **THEN** la operación falla con `invalid_header` o `header_commit`

#### Scenario: Range de un blob con relleno
- **WHEN** el blob tiene el flag de relleno y no se da el tamaño real, o el rango lo supera
- **THEN** la operación falla con `size_mismatch` o `invalid_range`

#### Scenario: Rango arbitrario
- **WHEN** se pide cualquier rango de un archivo de tamaño 1, C−1, C, C+1 o aleatorio
- **THEN** el resultado coincide byte a byte con el texto en claro

### Requirement: Vectores reproducibles en Node y navegadores
La librería SHALL reproducir byte a byte los vectores de `packages/crypto/test-vectors/*.json` con un RNG determinista disponible solo en `@fers-drive/crypto/testing`, y las mismas pruebas MUST pasar en Node 22 y en Chromium (y Firefox/WebKit en CI).

#### Scenario: Interoperabilidad Node ↔ navegador
- **WHEN** el worker de cripto del navegador recorre contraseña → MK → NK → CVK con los vectores generados en Node
- **THEN** descifra los blobs cifrados en Node y obtiene el claro esperado

#### Scenario: Producción sin RNG determinista
- **WHEN** se importa `@fers-drive/crypto` o se intenta sustituir el RNG fuera de un entorno de pruebas
- **THEN** su API no expone ninguna forma de sustituirlo, `testing` no está en el build y la sustitución lanza

### Requirement: Worker de cripto
La web SHALL ejecutar la criptografía en un Web Worker que guarda KEK_pw, MK, NK y CVK en su memoria y las expone al hilo principal solo mediante identificadores opacos; ninguna respuesta MUST contener una de esas claves en claro.

#### Scenario: Operación con identificador de otro tipo
- **WHEN** el hilo principal usa el identificador de una NK como CVK o un identificador liberado
- **THEN** el worker responde `unknown_key`

#### Scenario: KEK efímera
- **WHEN** el worker crea o desenvuelve la MK con una KEK_pw
- **THEN** la KEK se pone a cero y se libera, también si la operación falla

#### Scenario: Cerrar sesión
- **WHEN** se llama a `wipe`
- **THEN** el worker pone a cero y olvida todas las claves

### Requirement: Datos locales cifrados con K_local
Los datos que la web guarda en el dispositivo (índice de búsqueda, actividad reciente) SHALL cifrarse en el worker con `K_local = HKDF(MK, "fd/v1/local")` y AAD `fd/v1/local ‖ 0 ‖ userId ‖ utf8(uso)`, con usos cerrados (`search-index`, `recent`). Un sobre MUST NOT abrirse con otra cuenta, otra MK ni otro uso, y sin cuenta desbloqueada el worker MUST rechazar la operación.

#### Scenario: Otro uso
- **WHEN** se intenta abrir como `recent` un sobre cifrado como `search-index`
- **THEN** el worker lo rechaza

### Requirement: Nombres por lotes en el worker
El worker SHALL descifrar los nombres de varios hijos de una carpeta en una llamada con la NK del padre, poniendo a cero cada NK sin crear handles. Un hijo que no se abre MUST devolver null sin impedir los demás. El hilo principal MUST usar este camino solo para hijos envueltos por su padre, del mismo origen y sin grant propio; el resto sigue el camino individual.

#### Scenario: Un hijo manipulado
- **WHEN** uno de los hijos trae un `enc_meta` de otro nodo
- **THEN** ese devuelve null y los demás se descifran

### Requirement: Cachés de claves por camino de claves
La web MUST indexar sus cachés de NK, nombres y metadatos por el camino de claves completo de cada nodo (descriptor de origen, raíz, tipo, padre, forma de envolver, referencia, epoch y sobre, con el grant o la solicitud de los que sale, y el de cada padre del que se deriva su NK), y MUST NOT reutilizar lo abierto por un camino anterior.

#### Scenario: El servidor responde a adopt con el sobre sellado como «parent»
- **WHEN** el dueño ya abrió con `sk_req` la NK sellada de un archivo recibido y el servidor lo sirve con el mismo sobre como `wrap_kind = parent`, en la respuesta de `adopt` o en la siguiente sincronización
- **THEN** la web no fusiona la respuesta, vuelve a abrir la NK por el camino nuevo (con la carpeta, que no abre un sobre sellado), y renombrar, subir una versión o crear dentro nunca cifra con la NK sellada

#### Scenario: Un nodo recibido servido como propio
- **WHEN** la web abrió una carpeta de un árbol recibido y el servidor la sirve después como propia, colgada de una carpeta mía con el mismo sobre
- **THEN** su NK se vuelve a abrir con la de mi carpeta, lo creado dentro nunca se envuelve con la NK ajena y su nombre no sale de la caché

#### Scenario: Mismo grant con otro dueño
- **WHEN** el servidor trae el mismo grant (id, rol, sobre) con otro dueño y este se acepta
- **THEN** el grant se vuelve a abrir con las claves de ese dueño

### Requirement: Formas de envolver estrictas
La raíz SHALL abrirse solo con `wrap_kind = master` y siendo la raíz propia; el resto solo con `parent` o con la rama de su `wrap_kind` externo.

#### Scenario: Raíz o nodo con otra forma de envolver
- **WHEN** el servidor sirve un nodo sin padre que no es mi raíz, o un nodo con padre y `wrap_kind = master`
- **THEN** su NK no se abre (`no key path`)

### Requirement: Origen de las NK en el worker
Cada NK del worker MUST llevar su origen (`own`, `sealed`, `grant:<id>`, `link`), heredado por lo que se abre o se crea con ella. Cifrar algo nuevo con una NK (nombre, versión, CVK, hijo, re-envoltura) MUST rechazarse con `key_origin` si es `sealed` o `link`; compartir, enlazar, rotar y aceptar MUST exigir `own`; mover MUST exigir el mismo origen en las dos NK; y la web MUST indicar siempre el `scope`, que MUST coincidir con el origen.

#### Scenario: NK sellada
- **WHEN** se pide renombrar, preparar una versión, crear un hijo, mover, enlazar o compartir con una NK abierta de un sobre sellado (o con un hijo suyo)
- **THEN** el worker lo rechaza con `key_origin`, aunque sí descifra su nombre

#### Scenario: NK de un grant donde se espera una propia
- **WHEN** la web pide crear un hijo con `scope = own` y el handle es de un grant recibido
- **THEN** el worker lo rechaza, y con `scope = grant:<id>` lo permite

### Requirement: Origen de las CVK en el worker
Cada CVK del worker MUST llevar el origen de la NK con la que se abrió o se creó. Cifrar trozos o derivados con una CVK, o re-envolverla bajo otra NK, MUST rechazarse con `key_origin` si su origen es `sealed` o `link`.

#### Scenario: CVK de un archivo sellado
- **WHEN** se pide cifrar trozos o re-envolver bajo una NK propia una CVK abierta con una NK sellada
- **THEN** el worker lo rechaza con `key_origin`

# App Android nativa: plan

La app Android es hoy una capa fina sobre la web ([android.md](android.md)). El objetivo es que sea **nativa por completo**, con la misma interfaz y las mismas funciones, en Kotlin y Compose sobre la app actual. Se hace por fases: lo que todavía no es nativo sigue abriéndose en la web, como ahora, y cada fase se puede publicar por separado.

Solo Android. La web sigue siendo el cliente de escritorio y del resto de teléfonos.

## Por qué

- **Seguridad**: hoy el servidor entrega en cada visita el código que descifra. En la app nativa ese código va dentro de la APK firmada: un servidor manipulado ya no puede cambiarlo. El beneficio es completo solo cuando ninguna pantalla que maneje claves dependa de la web.
- Funciones que un WebView no da bien: sin conexión, subidas en segundo plano fiables, copia automática de fotos.
- Fluidez.

Coste asumido: dos interfaces que mantener, una APK nueva por cada cambio visual de la app y una segunda implementación del cifrado, que es la parte más delicada.

## Fases

| Fase | Contenido | Sigue en la web |
| --- | --- | --- |
| **1. Cifrado, inicio de sesión y desbloqueo** | 1a, 1b y 1c (abajo) | Todo lo demás |
| **2. Explorador** | 2a, 2b y 2c (abajo): carpetas, subidas, descargas y búsqueda, el uso diario | Vista previa, compartir, papelera, versiones, ajustes, administración |
| **3. Vista previa** | Fotos, vídeo, PDF y texto (hecha; falta probarla en teléfonos) | Compartir, papelera, versiones, ajustes, administración |
| **4. Compartir y gestión** | Papelera, versiones y detalles (4a), compartir con usuarios, enlaces y solicitudes de archivos (4b) y ajustes con el cambio de contraseña (4c). Hecha; falta probarla en teléfonos | Administración |
| **5. Administración** | Panel de administración | Solo la comprobación de Turnstile |
| **6. Extras** | Sin conexión y copia automática de fotos | Solo la comprobación de Turnstile |

### 1a. Cifrado (hecho)

Paquete `crypto` de la app, equivalente a `packages/crypto`: mismos formatos, mismos códigos de error y los mismos vectores de prueba. Desde 1b lo usa el inicio de sesión; el resto llega con cada pantalla nativa.

### 1b. Inicio de sesión y TOTP (hecho; falta probarlo en teléfonos)

- Pantallas nativas de usuario y contraseña y de código TOTP. La derivación de la contraseña ocurre en la app; al servidor solo llega `authKey`, como hoy.
- La cookie de sesión se guarda en el perfil de WebView de la cuenta (`CookieManager` del perfil), así la web que aún se usa comparte la sesión.
- **Entrega única de claves a la web**: el worker de la web genera un par X25519 efímero y la app le sella la MK, una sola vez por cada inicio de sesión nativo; la identidad la abre el worker con la MK y las copias envueltas del servidor, y comprueba que cuadra. El hilo principal de la web y el puente solo ven datos sellados. Hace falta porque la web cierra la sesión si no tiene claves en el dispositivo.
- La entrega solo ocurre justo después de un inicio de sesión que el usuario acaba de hacer en la app, nunca a petición de la web en otro momento. Desaparece cuando ninguna pantalla con claves sea web.
- En el teléfono, las claves quedan envueltas con una clave de Android Keystore y con el secreto de la sesión. Las usa el explorador nativo (2a).
- El formulario web sigue disponible siempre, y es el único en servidores anteriores.
- Quien ya tenga la sesión abierta en la web la conserva; la app le pide la contraseña una vez para el explorador nativo, o puede seguir en la web.

### 1c. Registro, configuración y recuperación (hecho; falta probarlo en teléfonos)

- Alta con invitación, primera configuración (con TOTP obligatorio para el admin) y recuperación en pantallas nativas, con los pasos y textos de la web. Nada se envía hasta que el usuario confirma su clave de recuperación.
- Usan la misma entrega única de claves que el inicio de sesión. La página web correspondiente queda de reserva.
- La regla de contraseñas es la de la web, con su mismo código dentro de la APK.
- El enlace de invitación se pega en «Añadir servidor».
- **El cambio de contraseña pasa a la fase 4**, con los ajustes: ocurre con la cuenta ya abierta en la web, que tiene las claves, y una pantalla nativa suelta exigiría otro intercambio de claves que se tiraría al hacer los ajustes nativos. Es nativo desde 4c.

### 2. Explorador, en tres entregas

| Entrega | Contenido |
| --- | --- |
| **2a** (hecha; falta probarla en teléfonos) | Desbloqueo nativo, sincronización del árbol propio, nombres descifrados, recorrer «Mi unidad», descargar, abrir con y enviar a otra app |
| **2b** (hecha; falta probarla en teléfonos) | Crear, renombrar, mover, mandar a la papelera, destacar, copiar, selección múltiple y subidas, también en segundo plano (con ellas, el servicio en primer plano para descargas largas). Lo que exige cambiar claves llegó con la 4b |
| **2c** (hecha; falta probarla en teléfonos) | Compartido conmigo, búsqueda, recientes, destacados, miniaturas y caché cifrada del árbol; pasa a ser la pantalla por defecto |

Desde 2c es la pantalla por defecto, también al actualizar, salvo para quien lo hubiera apagado; se apaga en Ajustes de la app → «Explorador nativo» y entonces todo va por la web, como antes. Lo que aún no es nativo se abre en la web, en su sitio, y atrás vuelve al explorador. Cómo funciona: [android.md](android.md#explorador-nativo).

### 3. Vista previa (hecha; falta probarla en teléfonos)

- Fotos, vídeo, audio, PDF y texto en un visor propio, con paso de uno a otro y las acciones del explorador. Lo demás enseña una ficha con «Abrir con…» y «Ver en la web».
- Las imágenes y los PDF se decodifican en un proceso aislado; el vídeo, con Media3 y los códecs del teléfono. Cómo funciona: [android.md](android.md#visor-nativo).

### 4a. Papelera, versiones y detalles (hecho; falta probarlo en teléfonos)

- Papelera con restaurar, eliminar y vaciar; panel de detalles con las versiones de un archivo. Cómo funciona: [android.md](android.md#explorador-nativo).

### 4b. Compartir y rotar claves (hecho; falta probarlo en teléfonos)

- Compartir con personas, enlaces públicos y solicitudes de archivos en un diálogo propio; aceptar a quien comparte y lo recibido.
- Rotación de claves nativa, que se retoma tras un corte y convive con la web. Cómo funciona: [android.md](android.md#compartir-y-rotar-claves).
- Las importaciones desde USB siguen en la web hasta la fase 5.

### 4c. Ajustes de la cuenta (hecho; falta probarlo en teléfonos)

- Contraseña, verificación en dos pasos, clave de recuperación, sesiones, avisos de seguridad y datos del dispositivo, en pantallas propias y separados de los ajustes de la app. Un cambio de contraseña con la conexión cortada se comprueba y nunca deja la cuenta sin acceso. Cómo funciona: [android.md](android.md#ajustes-de-la-cuenta).

## Decisiones

- **Kotlin y Compose sobre la app actual**, no una reescritura ni un marco multiplataforma: se conservan cuentas, perfiles, bloqueo, notificación y actualizaciones.
- **libsodium** mediante lazysodium y JNA para Argon2id, XChaCha20-Poly1305, sealed box, Ed25519 y BLAKE2b; **AES-GCM y HMAC-SHA256** del sistema (`javax.crypto`), que usan la aceleración del procesador. HKDF y el formato de archivo se construyen sobre ellos, como en la web.
- **Los vectores no se copian**: las pruebas de la app leen `packages/crypto/test-vectors/*.json`. Un cambio de formato en un lado rompe las pruebas del otro.
- **JSON propio** para los metadatos cifrados: el de Android escapa `/`, no conserva el orden y acepta texto que no es JSON.
- **Tamaños y contadores** hasta 2^53 − 1, el máximo entero exacto de JavaScript, aunque Kotlin admita más.
- **Interfaz**: se replica la actual con los mismos textos en español e inglés; sin recursos de Google más allá de los componentes Material.

## Excepción: Turnstile

La comprobación contra robots de Cloudflare solo funciona dentro de una página web. En los servidores que la tengan activada quedará un recuadro web pequeño en el inicio de sesión y el registro, con el origen dedicado que ya existe. Ese recuadro no recibe la contraseña ni ninguna clave: solo devuelve el token. En los servidores sin Turnstile no aparece.

## Riesgos

| Riesgo | Medida |
| --- | --- |
| Que las dos implementaciones del cifrado diverjan y un archivo no se pueda abrir | Vectores compartidos byte a byte, pruebas negativas y CI de Android también cuando cambian los vectores |
| Mientras convivan, un servidor manipulado puede seguir sirviendo una web que robe las claves entregadas | Es el riesgo que ya existe hoy; no empeora. Se reduce en cada fase y termina cuando no quede web con claves |
| Secretos en memoria: el recolector de Java puede dejar copias y las contraseñas de los campos de texto son cadenas inmutables | Borrado de los buffers propios cuanto antes; se documenta como límite, no como garantía |
| Argon2id necesita 64 MiB y es lento en teléfonos modestos | Siempre fuera del hilo principal; medir en teléfonos reales antes de publicar 1b |
| Un servidor manipulado puede pedir hasta 1 GiB y 16 vueltas de Argon2id (el techo del contrato, igual que en la web) y Android puede cerrar la app | No expone claves: solo impide entrar en ese servidor, algo que ya puede hacer sin responder. Las derivaciones van de una en una; se valorará un techo menor con las medidas de teléfonos reales |
| R8 puede quitar clases que el código nativo busca por su nombre | Reglas explícitas para JNA y lazysodium; probar la APK de release en un teléfono antes de publicar 1b |
| Dos interfaces que mantener | Una función nueva se decide para ambas en su change; la web manda en textos y comportamiento |

## Pendiente del cifrado para fases posteriores

Se añade cuando lo necesite su pantalla: contenido de miniaturas y vistas previas (fase 2 o 3; la derivación de su clave ya está), y aceptar importaciones desde USB (fase 5; abrir su clave sellada ya está).

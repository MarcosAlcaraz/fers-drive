# enlaces-publicos Specification

## Purpose

Enlaces públicos de solo lectura a carpetas y archivos para personas sin cuenta, con el secreto en el fragmento de la URL (fuera del servidor), contraseña opcional con intentos limitados, caducidad, tope de descargas, revocación con rotación de claves y una página pública que descifra en el navegador del visitante.

## Requirements

### Requirement: Secreto del enlace fuera del servidor
Un enlace público SHALL tener la forma `/s/<linkId>#<linkSecret>`. El servidor MUST guardar solo la NK envuelta con `K_link` derivada del secreto (y de la contraseña, si la hay), `sha256(linkAuth)` y la copia del dueño cifrada con su MK. Ni el secreto ni la contraseña MUST llegar nunca al servidor, en peticiones ni en `Referer`.

#### Scenario: Crear un enlace
- **WHEN** alicia crea un enlace a su carpeta «Fotos»
- **THEN** obtiene una URL con el secreto tras `#` y el servidor guarda solo sobres opacos y el hash de la prueba

#### Scenario: Visitante sin cuenta
- **WHEN** alguien sin sesión abre la URL
- **THEN** ve los nombres y descarga el contenido descifrado en su navegador, y ninguna petición contiene el secreto

### Requirement: Prueba del secreto antes de servir nada
Con solo el `linkId`, el servidor SHALL devolver únicamente los parámetros de la contraseña. La NK envuelta, el árbol y los blobs MUST exigir un token que solo se obtiene enviando `linkAuth` correcto. Cambiar la contraseña MUST invalidar los tokens anteriores. El token de un enlace MUST NOT valer para otro.

#### Scenario: Sin token
- **WHEN** alguien pide el árbol o un blob de un enlace sin token, o con el de otro enlace
- **THEN** recibe `401`

#### Scenario: Contraseña cambiada
- **WHEN** alicia cambia la contraseña del enlace
- **THEN** los visitantes con un token anterior reciben `401` y deben probar la nueva

### Requirement: Contraseña con intentos limitados
La contraseña de un enlace SHALL derivarse con Argon2id en el navegador con un salt propio. Los fallos MUST limitarse por IP, por IP y enlace y por enlace. El navegador del visitante MUST rechazar parámetros de Argon2id fuera de los límites.

#### Scenario: Fuerza bruta
- **WHEN** desde una IP se prueban contraseñas incorrectas hasta el límite
- **THEN** esa IP recibe `429` incluso con la correcta, y al alcanzar el límite del enlace también las demás IP

### Requirement: Caducidad, tope de descargas y alcance
El servidor SHALL aplicar la caducidad (`410 link_expired`) y el tope de descargas (`410 link_exhausted`). Una descarga MUST contar la primera vez que una sesión pide una versión. Solo MUST servir versiones vigentes y completas dentro del subárbol del enlace, fuera de la papelera.

#### Scenario: Tope alcanzado
- **WHEN** un enlace con tope 1 ya sirvió un archivo y se pide otro
- **THEN** la respuesta es `410 link_exhausted`, y la misma sesión puede volver a pedir rangos del primero

#### Scenario: Fuera del subárbol
- **WHEN** con el token de un enlace se pide la versión de un archivo de fuera del subárbol o en la papelera
- **THEN** la respuesta es `404`

### Requirement: Solo el dueño gestiona enlaces
Solo el propietario SHALL crear, cambiar, listar y revocar enlaces de sus nodos. La raíz no se enlaza. Un enlace MUST llevar la epoch vigente del nodo (`409 stale_key`). Para cualquier otro usuario, el enlace y el nodo MUST responder `404`.

#### Scenario: Otro usuario
- **WHEN** beto intenta listar, cambiar o revocar un enlace de alicia
- **THEN** recibe `404`

### Requirement: Revocación con rotación
Revocar SHALL borrar el material del servidor y dejar una rotación pendiente del subárbol. El navegador del dueño MUST anotar el id revocado en su llavero antes de borrarlo y rotar. Tras revocar, la URL MUST dejar de funcionar (`404`).

#### Scenario: Revocar
- **WHEN** alicia revoca un enlace
- **THEN** la URL da «no existe o se revocó», las claves del subárbol se rotan y los demás enlaces siguen funcionando

### Requirement: Un enlace revocado no resucita
El id revocado MUST quedar en una lista del llavero que sobrevive a borrar la intención. Con la lista llena, MUST olvidarse solo lo que tenga claves posteriores comprobadas en su carpeta o cuya carpeta eliminó el usuario para siempre en este navegador; si no hay nada así, la operación MUST rechazarse sin cambiar nada. El navegador MUST NOT re-envolver, enseñar ni dar credenciales a ese id. La copia del dueño MUST abrirse solo con la epoch vigente del nodo.

#### Scenario: Enlace resucitado
- **WHEN** el servidor vuelve a servir un enlace revocado (o su copia de antes de rotar)
- **THEN** el navegador no lo re-envuelve en la rotación ni da su URL ni credenciales nuevas

#### Scenario: Lista llena
- **WHEN** alicia revoca un enlace con la lista llena de revocaciones que aún protegen
- **THEN** la web lo rechaza con un aviso, y ni el enlace ni la lista cambian

#### Scenario: Carpeta oculta por el servidor
- **WHEN** la lista está llena y el servidor deja de mostrar la carpeta de un enlace revocado
- **THEN** esa revocación no se olvida

### Requirement: Caducar no rota
Caducar, agotarse o cambiar la contraseña SHALL cortar el acceso en el servidor sin rotar. La web MUST marcar los enlaces caducados o agotados y ofrecer «Revocar y rotar».

#### Scenario: Enlace caducado
- **WHEN** alicia abre «Compartir» de una carpeta con un enlace caducado
- **THEN** lo ve marcado como caducado con la opción «Revocar y rotar»

### Requirement: Ids sin enumeración
Un id de enlace o de solicitud inexistente, revocado o mal formado SHALL responder el mismo `404 not_found`. Las consultas públicas MUST tener un límite de ritmo por IP.

#### Scenario: Sondear ids
- **WHEN** alguien prueba ids al azar
- **THEN** todos dan el mismo `404` y, pasado el límite, `429`

### Requirement: Página pública del enlace
La web SHALL ofrecer `/s/:id` sin sesión, con la marca de la instancia y los créditos AGPL: carpeta navegable, descarga individual, zip y vista previa de imágenes y texto, en español e inglés. La página MUST mantener la CSP y Trusted Types sin excepciones.

#### Scenario: Descargar desde el enlace
- **WHEN** un visitante descarga un archivo o la carpeta en zip
- **THEN** obtiene el contenido original, sin violaciones de CSP

# cripto-android Specification

## Purpose

Cifrado nativo de la app Android: el mismo formato v1 que `packages/crypto`, comprobado con los mismos vectores, con primitivas auditadas y rechazo de datos manipulados.

## Requirements

### Requirement: Mismo formato que la web
La app SHALL implementar el formato criptográfico v1 de `packages/crypto` de modo que lo escrito por una parte lo lea la otra. Las pruebas MUST leer los vectores de `packages/crypto/test-vectors` sin copiarlos y reproducirlos byte a byte. La CI de Android MUST ejecutarse también cuando cambien los vectores.

#### Scenario: Vectores compartidos
- **WHEN** se ejecutan las pruebas de la app con el generador determinista de los vectores
- **THEN** claves, sobres, firmas, enlaces, preferencias y archivos coinciden byte a byte, y los sobres sellados se abren

#### Scenario: Rotación
- **WHEN** la app y la web rotan la misma entrada con el generador determinista
- **THEN** producen los mismos nodos, versiones, enlaces y solicitudes, descartan lo mismo, y los permisos sellados se abren

#### Scenario: Lo que comparte la app
- **WHEN** el código de la web abre el permiso, los enlaces, la solicitud y el llavero escritos por la app
- **THEN** los verifica y descifra

#### Scenario: Cambio de formato en un solo lado
- **WHEN** un cambio modifica un vector sin adaptar la app
- **THEN** la CI de Android falla

### Requirement: Solo primitivas auditadas
La app MUST usar solo libsodium y la criptografía del sistema (`javax.crypto`). El generador aleatorio MUST ser el del sistema y su sustitución MUST fallar fuera de un entorno de pruebas.

#### Scenario: Sustituir el generador en la app
- **WHEN** código que no se ejecuta en pruebas intenta sustituir el generador aleatorio
- **THEN** la llamada lanza un error y el generador no cambia

### Requirement: Rechazo de datos manipulados
La app MUST rechazar, con los mismos códigos de error que la web, los sobres, firmas, cabeceras y trozos manipulados o de otro contexto. MUST detectar los archivos truncados, reordenados o con datos añadidos. MUST NOT entregar el contenido de un trozo sin autenticar.

#### Scenario: Sobre de otro nodo
- **WHEN** el servidor devuelve la clave envuelta de otro nodo, de otro padre o de otra epoch
- **THEN** la apertura falla con `decrypt_failed`

#### Scenario: Archivo truncado entre trozos
- **WHEN** un archivo cifrado termina justo después de un trozo intermedio
- **THEN** el descifrado termina con error, porque ese trozo no lleva la marca de final

#### Scenario: Compartido con la firma alterada
- **WHEN** cambia el rol, la epoch o el sobre de un compartido
- **THEN** la app lo rechaza con `invalid_signature` antes de abrir la clave

### Requirement: Límites de la derivación de contraseña
La app MUST rechazar parámetros de Argon2id por debajo de 64 MiB o 3 iteraciones y por encima de 1 GiB o 16 iteraciones, antes de derivar nada. La contraseña SHALL normalizarse en NFC y codificarse en UTF-8 como en la web.

#### Scenario: Servidor que rebaja el coste
- **WHEN** el servidor responde con 32 MiB de memoria
- **THEN** la app falla con `kdf_below_floor` y no envía ninguna prueba derivada de la contraseña

### Requirement: Secretos en memoria
El paquete de cifrado MUST borrar los buffers propios con secretos intermedios cuando deja de usarlos. MUST NOT registrar datos ni incluir secretos en los mensajes de error.

#### Scenario: Error al descifrar
- **WHEN** una apertura falla
- **THEN** el error contiene solo su código y una descripción fija, sin claves ni contenido

## MODIFIED Requirements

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

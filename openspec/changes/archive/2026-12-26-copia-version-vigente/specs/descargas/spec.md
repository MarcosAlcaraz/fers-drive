## ADDED Requirements

### Requirement: Copiar con la clave de la versión vigente
Si la petición de copia trae `sourceVersionId` y no es la versión vigente del origen, MUST fallar con `409 version_changed` sin crear nada. La web SHALL enviarlo siempre y, ante ese error, MUST sincronizar y repetir una sola vez con la clave de la versión nueva.

#### Scenario: El origen cambia mientras se copia
- **WHEN** otro dispositivo completa una versión después de que el cliente abra la clave de la anterior
- **THEN** la primera petición falla con `version_changed` y la segunda copia la versión nueva con su clave

### Requirement: Versión vigente según el árbol
La web SHALL abrir como vigente solo la versión que indica el árbol sincronizado. Si el servidor marca otra, MUST sincronizar una vez; si siguen sin coincidir, MUST NOT abrirla. Abrir una versión concreta del historial no cambia.

#### Scenario: Versión antigua presentada como vigente
- **WHEN** el servidor marca como vigente una versión anterior a la del árbol
- **THEN** no se descarga ni se previsualiza como actual

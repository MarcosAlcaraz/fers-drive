## ADDED Requirements

### Requirement: Botón de versión nueva
Cuando la app envía `update.available` con una `version` válida, la web SHALL mostrar en la cabecera un botón «Actualización disponible: vX.Y.Z» que envía `update.open`, y MUST mantenerlo hasta que la app envíe `version: null` o se instale la versión. La dirección de la página la pone siempre la app: la web MUST NOT enviarla. Fuera de la app el botón MUST NOT existir.

#### Scenario: Tocar el botón
- **WHEN** la app anuncia la versión 0.3.0 y el usuario toca el botón
- **THEN** la web envía `update.open` sin dirección, la app abre la página de la versión en el navegador y el botón sigue visible

#### Scenario: App anterior
- **WHEN** la app no envía `update.available`
- **THEN** la web no muestra el botón ni envía `update.open`

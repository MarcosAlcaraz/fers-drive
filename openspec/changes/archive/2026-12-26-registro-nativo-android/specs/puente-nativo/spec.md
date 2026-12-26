## ADDED Requirements

### Requirement: Alta y recuperación por la app
Si la app anuncia `native-account`, las páginas de invitación, configuración y recuperación SHALL enviar `account.open` con el modo y, si lo hay, el token del enlace, y ofrecer también su formulario; MUST mostrarlo si la app lo rechaza, no responde o envía `login.dismissed`, con el mismo enlace. La sesión MUST recibirse como en un inicio de sesión por la app.

#### Scenario: Vuelta al formulario
- **WHEN** la app envía `login.dismissed` en la página de invitación
- **THEN** la web muestra su formulario de alta y el enlace sigue sirviendo

#### Scenario: App sin la función
- **WHEN** la app no anuncia `native-account`
- **THEN** las páginas funcionan como en un navegador y no envían `account.open`

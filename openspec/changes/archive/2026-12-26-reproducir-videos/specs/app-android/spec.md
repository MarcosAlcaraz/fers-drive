## ADDED Requirements

### Requirement: Vídeo a pantalla completa
La app SHALL permitir ver a pantalla completa los vídeos del visor, con giro de pantalla y sin que se apague durante la reproducción. Atrás MUST salir de la pantalla completa sin cerrar el visor. Al bloquearse la app, cambiar de cuenta o cerrarse el proceso web, MUST pausar el vídeo, si aún existe, y retirarlo de la pantalla. La opción «Impedir capturas» MUST aplicarse también a pantalla completa.

#### Scenario: Entrar y salir
- **WHEN** alicia pone un vídeo a pantalla completa, gira el teléfono y pulsa atrás
- **THEN** el vídeo sigue en la misma posición dentro del visor

#### Scenario: Bloqueo durante el vídeo
- **WHEN** la app se bloquea con un vídeo a pantalla completa
- **THEN** el vídeo se detiene y solo se ve la pantalla de bloqueo

## MODIFIED Requirements

### Requirement: Remitente declarado y solicitudes borradas
El nombre del remitente SHALL mostrarse como «declarado por el remitente». Borrar una solicitud con archivos pendientes MUST dar `409 request_pending`. La borrada MUST quedar anotada en el llavero para no usarla aunque el servidor la devuelva, en la misma lista y con el mismo límite que los enlaces revocados; si no cabe, MUST rechazarse antes de cerrarla.

#### Scenario: Solicitud resucitada
- **WHEN** el servidor vuelve a servir una solicitud que alicia borró
- **THEN** su navegador no abre su `sk_req` ni acepta nada con ella

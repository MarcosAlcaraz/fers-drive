## MODIFIED Requirements

### Requirement: Remitente declarado y solicitudes borradas
El nombre del remitente SHALL mostrarse como «declarado por el remitente». Borrar una solicitud con archivos pendientes MUST dar `409 request_pending`. La borrada MUST quedar anotada en el llavero para no usarla aunque el servidor la devuelva, en la misma lista y con el mismo límite que los enlaces revocados; MUST anotarse antes de cerrarla y, si no cabe, rechazarse sin cambiar nada. MUST quitarse de la lista solo si consta que no se borró.

#### Scenario: Llega un archivo al borrar
- **WHEN** el servidor responde `request_pending` al borrado
- **THEN** la solicitud deja de constar como borrada y sus archivos se pueden aceptar

#### Scenario: Resultado incierto
- **WHEN** la red se corta al pedir el borrado
- **THEN** la solicitud sigue constando como borrada

#### Scenario: Solicitud resucitada
- **WHEN** el servidor vuelve a servir una solicitud que alicia borró
- **THEN** su navegador no abre su `sk_req` ni acepta nada con ella

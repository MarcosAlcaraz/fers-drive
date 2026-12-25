# cuotas Specification

## Purpose

Cuota de bytes cifrados por usuario (20 GB por defecto, admin sin cuota, editable por usuario desde el panel), política de almacenamiento ajustable por el admin, comprobación en cada reserva con `quota_exceeded`, uso con desglose para el usuario y avisos de cuota en la web.

## Requirements

### Requirement: Cuota por usuario
Cada usuario SHALL tener una cuota de bytes cifrados: la por defecto de su rol (usuarios: la de la política, 20 GB de serie; admin: sin cuota), «sin límite» o una propia fijada por el admin. El uso que cuenta MUST incluir versiones vigentes, versiones antiguas, papelera y subidas en curso.

#### Scenario: Valores por defecto
- **WHEN** un usuario y el admin, sin cuota propia, consultan su uso
- **THEN** el usuario ve una cuota de 20 GB y el admin ninguna

### Requirement: Comprobación de cuota en las reservas
Toda reserva (subida, versión nueva o copia) MUST comprobar, bajo el bloqueo global de reservas, que el uso del propietario más los bytes pedidos no supera su cuota; si la supera MUST fallar con `409 quota_exceeded` indicando `quotaBytes`, `usedBytes` y `availableBytes`. Restaurar desde la papelera MUST NOT consumir cuota nueva.

#### Scenario: Subida, versión o copia que no cabe
- **WHEN** un usuario con cuota a punto de llenarse sube un archivo, una versión nueva o hace una copia que la superaría
- **THEN** el servidor responde `409 quota_exceeded` con los bytes disponibles y no crea nodo, versión ni temporal

#### Scenario: Liberar espacio
- **WHEN** el usuario elimina una versión antigua o vacía la papelera
- **THEN** su uso baja y la operación que antes no cabía se acepta

#### Scenario: Admin sin cuota
- **WHEN** el admin sin cuota propia consulta su uso
- **THEN** `quotaBytes` y `availableBytes` son null y sus reservas solo las limitan el tope global y el espacio libre

#### Scenario: Restaurar desde la papelera
- **WHEN** un usuario con la cuota exactamente llena restaura un archivo de la papelera
- **THEN** la restauración se acepta y su uso no cambia

### Requirement: Cuota editable por el admin
El admin (con TOTP) SHALL poder fijar la cuota de cualquier usuario (también la suya) en modo «por defecto», «sin límite» o «propia» con bytes, y ver en el panel de almacenamiento el uso, la cuota efectiva y el porcentaje de cada usuario. Cada cambio MUST auditarse. Bajar una cuota por debajo del uso MUST NOT borrar nada.

#### Scenario: Cuota propia pequeña
- **WHEN** el admin fija a un usuario una cuota menor que lo que quiere subir
- **THEN** la subida falla con `quota_exceeded` y, al volver a «sin límite», se acepta

#### Scenario: Petición no válida o ajena
- **WHEN** se pide el modo «propia» sin bytes, «sin límite» con bytes, lo pide un usuario no admin o el usuario no existe
- **THEN** el servidor responde 400, 403 o 404 respectivamente y no cambia nada

### Requirement: Política de almacenamiento
El admin SHALL poder editar la cuota por defecto (o sin límite), cuántas versiones se conservan siempre, cuántos días se conserva cualquier versión antigua y los días de la papelera. Sin valores guardados MUST usarse los de las variables `FD_DEFAULT_QUOTA_BYTES`, `FD_VERSION_KEEP_COUNT`, `FD_VERSION_KEEP_DAYS` y `FD_TRASH_RETENTION_DAYS` (20 GB, 10, 30, 30). Cambiar la cuota por defecto MUST afectar a todos los usuarios sin cuota propia.

#### Scenario: Cambiar la cuota por defecto
- **WHEN** el admin cambia la cuota por defecto
- **THEN** un usuario sin cuota propia ve la nueva cuota en `GET /api/me/usage`

#### Scenario: Sin límite explícito
- **WHEN** el admin envía `defaultQuotaBytes: 0` o menos de 1 MB
- **THEN** el servidor responde 400; «sin límite» es `null` en la API y `unlimited` (o `0`) en `FD_DEFAULT_QUOTA_BYTES`

### Requirement: Salvaguardas de los borrados por política
Endurecer la política (menos versiones, menos días de versiones o de papelera) y lanzar el mantenimiento a mano SHALL exigir la reautenticación del admin (authKey y TOTP). Durante las 24 horas siguientes a endurecerla, la retención y la purga MUST seguir usando, campo a campo, la política más permisiva entre la nueva y la anterior. El mantenimiento manual MUST tener un límite de frecuencia y la papelera MUST conservar al menos 1 día.

#### Scenario: Endurecer sin reautenticación
- **WHEN** el admin baja los días de papelera sin enviar authKey y TOTP
- **THEN** el servidor responde 403 `reauth_required` y no cambia nada

#### Scenario: Gracia y reversión
- **WHEN** el admin baja la papelera a 1 día con reautenticación y la vuelve a subir antes de 24 horas
- **THEN** ningún elemento con menos de los días anteriores se purga

#### Scenario: Un fallo no bloquea el resto
- **WHEN** la purga de un subárbol o la retención de un archivo falla
- **THEN** se registra y el mantenimiento sigue con los demás; la subida que disparó la retención ya está completada

### Requirement: Uso visible para el usuario
`GET /api/me/usage` SHALL devolver al propio usuario su uso, su cuota, los bytes disponibles y el desglose (versiones vigentes, versiones antiguas, papelera, subidas en curso), cuya suma MUST ser el uso que cuenta para la cuota, sin nombres.

#### Scenario: Desglose del uso
- **WHEN** un usuario tiene un archivo con una versión antigua, una carpeta en la papelera con un archivo dentro y una subida a medias
- **THEN** el desglose separa cada parte y la suma coincide con el uso de la cuota

### Requirement: Avisos de cuota en la web
La barra lateral SHALL mostrar «X de Y usados», un aviso al llegar al 90 % y, al 100 %, una alerta que diga que no se puede subir más, cuánto ocupan la papelera y las versiones antiguas y un enlace a la papelera. Una subida rechazada por cuota MUST mostrar un mensaje que explique cómo liberar espacio.

#### Scenario: Cuota llena en la web
- **WHEN** el uso de un usuario alcanza su cuota
- **THEN** la barra lateral muestra la alerta con el enlace a la papelera y la subida que lo intenta queda en error con el mensaje de cuota

### Requirement: Cuota del dueño en lo compartido
Lo que un editor sube, versiona o copia en un árbol compartido SHALL contar en la cuota del propietario de ese árbol. Si no cabe, el editor MUST recibir `409 quota_exceeded` sin `quotaBytes`, `usedBytes` ni `availableBytes`. El propietario MUST seguir recibiendo las cifras. Lo que un usuario copia desde lo compartido a su unidad MUST contar en su propia cuota.

#### Scenario: Editor con la cuota del dueño llena
- **WHEN** beto (editor) sube un archivo a «Proyecto» y la cuota de alicia no da para más
- **THEN** recibe `409 quota_exceeded` solo con el código, y la web le dice que no queda espacio en la cuota del propietario

#### Scenario: Copia desde lo compartido
- **WHEN** beto copia un archivo de «Proyecto» a su unidad
- **THEN** el espacio se descuenta de la cuota de beto

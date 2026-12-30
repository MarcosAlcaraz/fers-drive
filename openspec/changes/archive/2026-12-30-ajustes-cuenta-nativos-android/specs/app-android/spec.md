## ADDED Requirements

### Requirement: Ajustes de la cuenta nativos
Con el explorador de una cuenta abierto, la app SHALL ofrecer en pantallas propias lo que la web tiene en sus ajustes: contraseña, verificación en dos pasos, clave de recuperación, sesiones, datos del dispositivo e información del servidor. MUST comprobar la contraseña actual en el teléfono, abriendo con ella la clave maestra y la identidad, antes de enviar nada derivado de ella.

#### Scenario: Contraseña actual equivocada
- **WHEN** el usuario escribe mal su contraseña actual
- **THEN** la app lo dice sin enviar nada al servidor

#### Scenario: Teléfono sin medidor
- **WHEN** el WebView no admite el medidor de contraseñas
- **THEN** cambiar la contraseña abre los ajustes de la web

### Requirement: Secretos en los ajustes de la cuenta
Las contraseñas MUST NOT llegar a la web ni al servidor. Lo que esté a medias MUST borrarse al salir, bloquear la app, cambiar de cuenta o perder la sesión, y la pantalla MUST impedir capturas.

#### Scenario: Bloqueo durante la preparación
- **WHEN** la app se bloquea mientras prepara un cambio que aún no se envió
- **THEN** no se envía ni se enseña nada, y al volver la app lo dice

### Requirement: Cambio de contraseña sin pérdida de acceso
La app SHALL envolver la misma clave maestra con la contraseña nueva y MUST comprobar antes de enviarla que la abre. Tras enviarla MUST leer de la cuenta qué contraseña quedó. Mientras no se sepa MUST NOT dar el cambio por hecho ni por fallido, SHALL repetir solo el mismo envío y SHALL avisar de conservar las dos contraseñas, también tras cerrarse la app. La sesión de este teléfono, sus claves y la web de la cuenta SHALL seguir valiendo.

#### Scenario: Respuesta perdida
- **WHEN** el cambio llega al servidor y se corta la conexión antes de la respuesta
- **THEN** la app comprueba la cuenta y dice que la contraseña cambió

#### Scenario: App cerrada a mitad
- **WHEN** la app muere después de enviar el cambio
- **THEN** al volver a abrirla dice qué contraseña quedó, o que aún no se sabe

#### Scenario: Otro dispositivo se adelanta
- **WHEN** la contraseña se cambia desde otro sitio a la vez
- **THEN** la app dice que su cambio no se hizo

### Requirement: Clave de recuperación nueva
La app SHALL mostrar la clave nueva y MUST NOT enviarla hasta que el usuario confirme que la guardó. Si no llega una respuesta clara, SHALL permitir repetir el mismo envío y SHALL avisar de conservar las dos claves hasta guardar una.

#### Scenario: Bloqueo con la clave a la vista
- **WHEN** la app se bloquea antes de confirmar la clave
- **THEN** la clave se descarta, la app lo dice y la anterior sigue valiendo

### Requirement: Verificación en dos pasos desde la app
La app SHALL activar y desactivar la verificación en dos pasos, con el QR, la clave manual y la apertura en la app de códigos. MUST aceptar del servidor solo un alta TOTP con el secreto que se muestra. El administrador MUST NOT poder desactivarla.

#### Scenario: Enlace manipulado
- **WHEN** el servidor devuelve un enlace que no es `otpauth://totp/` o con otro secreto
- **THEN** la app no lo muestra ni lo abre

### Requirement: Sesiones desde la app
La app SHALL enseñar las sesiones de la cuenta, con la actual marcada, y cerrar una, las demás o todas; todas, con confirmación. MUST dar por cerradas solo las que el servidor deje de listar o de aceptar. Al cerrar todas, la app SHALL borrar las claves y la cookie de esta sesión y pedir entrar.

#### Scenario: Cerrar todas sin red
- **WHEN** no se sabe si la petición llegó y la sesión sigue valiendo
- **THEN** la app muestra el error y conserva la sesión

### Requirement: Avisos de la cuenta en la app
La app SHALL avisar en el explorador y en los ajustes de la cuenta de los intentos fallidos de entrar, hasta que el usuario los dé por leídos, y de los cambios de contraseña de resultado desconocido.

#### Scenario: Intentos fallidos
- **WHEN** hubo intentos fallidos y el usuario pulsa «Entendido»
- **THEN** el aviso desaparece y no vuelve en otros dispositivos

### Requirement: Datos locales de una cuenta
La app SHALL permitir borrar la copia del árbol, los recientes, las miniaturas y los datos equivalentes de la web de una cuenta, sin tocar sus archivos, sus claves ni las subidas pendientes.

#### Scenario: Borrar datos locales
- **WHEN** el usuario los borra con una subida en marcha
- **THEN** la subida sigue y los datos vuelven a crearse la próxima vez que se abra la unidad

## MODIFIED Requirements

### Requirement: Ajustes y licencia
Los ajustes de la app SHALL ser distintos de los de la cuenta, valer para todas las cuentas del teléfono y enlazar estos. SHALL permitir el tiempo de bloqueo, impedir capturas (`FLAG_SECURE`, desactivado por defecto), el idioma (sistema, español, inglés) y el tema (sistema, claro, oscuro), y MUST mostrar la licencia AGPLv3, la atribución «Fer's Drive, por Fernando Alcaraz» enlazada a <https://github.com/MarcosAlcaraz> y el enlace al código fuente.

#### Scenario: Atribución
- **WHEN** el usuario abre los ajustes de la app
- **THEN** ve la licencia, la atribución y el enlace al código fuente

#### Scenario: Tema propio
- **WHEN** el usuario elige el tema oscuro con el sistema en claro
- **THEN** las pantallas nativas pasan a oscuro y la web conserva el suyo

### Requirement: Suelos de epoch en la app
La app MUST rechazar un nodo cuya epoch, o la de cualquiera de sus carpetas, o la del grant que lo abre, sea menor que la del llavero o la mayor abierta en este teléfono, también si su clave está en caché. Las marcas del teléfono SHALL conservarse al cerrar la sesión y SHALL poder olvidarse, cuenta por cuenta, desde los ajustes de la cuenta, con confirmación. Si el llavero falta tras haberlo visto, retrocede o no coincide, SHALL avisar.

#### Scenario: Epoch anterior
- **WHEN** el servidor vuelve a servir una carpeta con el sobre de antes de una rotación ya vista
- **THEN** ni ella ni su contenido se abren y la app avisa de la reversión

#### Scenario: Epoch inflada en la raíz
- **WHEN** el servidor declara una epoch mayor para la raíz, cuyo sobre no la autentica, y después la real
- **THEN** la unidad se sigue abriendo

### Requirement: Paso a la web desde el explorador
Lo que no es nativo (compartir, detalles, papelera, versiones y aceptar lo recibido) SHALL abrirse en la web, en el elemento o la vista correspondiente, sin recargar una página ya cargada. Atrás SHALL volver al explorador, o al visor si se fue desde él. Lo compartido hacia la app desde otras apps SHALL subirse en nativo si el explorador de esa cuenta está encendido y abierto; si no, SHALL mostrar la web.

#### Scenario: Vista previa
- **WHEN** el usuario elige «Ver en la web» en el visor
- **THEN** la web abre ese archivo en su vista previa y atrás vuelve al visor nativo

#### Scenario: Subida en curso
- **WHEN** la web está subiendo un archivo y el usuario va y vuelve entre el explorador y la web
- **THEN** la subida no se interrumpe

#### Scenario: Explorador sin abrir
- **WHEN** otra app comparte un archivo y el explorador pide la contraseña o está apagado
- **THEN** lo sube la web, como antes

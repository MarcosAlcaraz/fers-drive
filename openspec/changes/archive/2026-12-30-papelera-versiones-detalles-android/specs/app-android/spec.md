## ADDED Requirements

### Requirement: Papelera en el explorador
El explorador SHALL mostrar los elementos propios de la papelera con su fecha de borrado y los días que quedan según el servidor, ordenarlos y restaurarlos, de uno en uno o varios. Abrir algo de la papelera SHALL avisar de que hay que restaurarlo. Si alguien pierde el acceso con ello, la app MUST anotarlo antes, cambiar las claves después y retomarlo si se corta.

#### Scenario: Restaurar en su sitio
- **WHEN** el usuario restaura un archivo y su carpeta existe
- **THEN** vuelve a esa carpeta

#### Scenario: Su carpeta ya no está
- **WHEN** el usuario restaura un archivo cuya carpeta está en la papelera
- **THEN** vuelve a «Mi unidad» y la app lo dice

#### Scenario: Restaurar quitaría acceso
- **WHEN** ese archivo era de una carpeta compartida con alguien
- **THEN** vuelve a «Mi unidad» con claves nuevas y esa persona ya no lo abre

### Requirement: Eliminar para siempre en el explorador
El explorador SHALL eliminar para siempre uno o varios elementos de la papelera, o vaciarla. MUST pedir confirmación y MUST afectar solo a lo que se enseñó al confirmar y que siga en la papelera justo antes de pedirlo. Una rotación anotada, dentro o en paradero desconocido, MUST NOT impedirlo.

#### Scenario: Restaurado en otro dispositivo
- **WHEN** el usuario vacía la papelera y otro dispositivo acaba de restaurar uno de los elementos
- **THEN** ese elemento se conserva y la app lo dice

#### Scenario: Vaciado interrumpido
- **WHEN** la conexión se corta a mitad y el usuario pulsa «Reintentar»
- **THEN** la app sincroniza y elimina solo lo que falta de lo confirmado

### Requirement: Llavero tras eliminar
Tras eliminar algo, la app SHALL quitar del llavero sus permisos, rotaciones anotadas y suelos. MUST anotarlo en el teléfono antes de pedirlo, o no eliminar, hacerlo solo con lo que pidió eliminar y ya no está, y SHALL terminarlo tras un corte, sin repetir la petición. MUST NOT olvidar una revocación porque el servidor diga que su carpeta no existe. Una rotación sobre algo que no se encuentra SHALL avisarse y poder descartarse.

#### Scenario: Corte al limpiar
- **WHEN** se elimina una carpeta compartida y la app se cierra antes de guardar el llavero
- **THEN** al volver a sincronizar se quita lo suyo y nada más

#### Scenario: El servidor deja de enseñar una carpeta
- **WHEN** desaparece algo que el usuario no eliminó desde el teléfono
- **THEN** el llavero conserva sus permisos, suelos y rotaciones

### Requirement: Detalles en el explorador
El explorador SHALL mostrar el tipo, el tamaño, el espacio usado, la ubicación, el dueño, el acceso y las fechas de un elemento, desde su menú, la carpeta actual y el visor; con varios elegidos, cuántos son y lo que ocupan. De lo propio SHALL enseñar personas, enlaces y solicitudes, y abrir «Compartir». SHALL seguir los cambios del árbol, conservarse al girar y, sin conexión, mostrar lo que haya en el teléfono. El remitente de una solicitud MUST mostrarse como declarado por él.

#### Scenario: Desde el visor
- **WHEN** el usuario abre los detalles de un vídeo que está viendo
- **THEN** el vídeo se pausa, y atrás vuelve al visor

#### Scenario: El elemento desaparece
- **WHEN** otro dispositivo elimina el elemento cuyos detalles se ven
- **THEN** el panel se cierra

### Requirement: Versiones en el explorador
Los detalles de un archivo SHALL listar sus versiones y permitir verlas, descargarlas, restaurarlas y eliminarlas. La vigente MUST ser la del árbol sincronizado. Al abrir una versión la app MUST comprobar que es justo la elegida. Restaurar MUST comprobar en cada intento el permiso de escritura, y que se abren la clave y los metadatos de la versión; eliminar SHALL ser solo del dueño, MUST pedir confirmación y MUST NOT admitir la vigente.

#### Scenario: Restaurar una versión
- **WHEN** el usuario restaura una versión antigua
- **THEN** pasa a ser la actual y la anterior se conserva como antigua

#### Scenario: Permiso retirado
- **WHEN** el dueño retira el permiso justo antes de restaurar una versión
- **THEN** la app no envía nada y avisa

#### Scenario: Otra versión en su lugar
- **WHEN** el servidor responde con el contenido de otra versión
- **THEN** la app no lo muestra ni lo guarda

#### Scenario: Compartido de solo lectura
- **WHEN** el usuario ve las versiones de un archivo que recibió como lector
- **THEN** puede verlas y descargarlas, pero no restaurarlas ni eliminarlas

#### Scenario: Bloqueo con una versión abierta
- **WHEN** la app se bloquea mientras se ve una versión antigua
- **THEN** se cierra y se borran sus claves

## MODIFIED Requirements

### Requirement: Almacenamiento en el menú del explorador
El menú lateral SHALL mostrar el espacio usado y el que queda, actualizado al abrirlo y tras eliminar elementos o versiones. Con poco espacio SHALL decir cuánto se puede liberar y llevar a la papelera. Sin cuota, lo que queda es lo que admite el servidor y solo se muestra a un administrador. Si no se puede consultar, MUST conservar el último dato o no mostrar nada.

#### Scenario: Cuenta con cuota
- **WHEN** el usuario abre el menú
- **THEN** ve lo usado, su cuota y lo que le queda, y un aviso desde el 90 %

#### Scenario: Administrador sin cuota
- **WHEN** un administrador sin cuota abre el menú
- **THEN** ve lo usado y lo que cabe en el servidor según el tope global y el mínimo libre de los discos

#### Scenario: Poco espacio
- **WHEN** la cuenta pasa del 90 % y el usuario abre el menú
- **THEN** ve lo que ocupan la papelera y las versiones antiguas y un botón para ir a la papelera

### Requirement: Paso a la web desde el explorador
Lo que no es nativo (compartir, aceptar lo recibido, ajustes de la cuenta y lo que exige cambiar claves) SHALL abrirse en la web, en el elemento o la vista correspondiente, sin recargar una página ya cargada. Atrás SHALL volver al explorador, o al visor si se fue desde él. Lo compartido hacia la app desde otras apps SHALL subirse en nativo si el explorador de esa cuenta está encendido y abierto; si no, SHALL mostrar la web.

#### Scenario: Vista previa
- **WHEN** el usuario elige «Ver en la web» en el visor
- **THEN** la web abre ese archivo en su vista previa y atrás vuelve al visor nativo

#### Scenario: Subida en curso
- **WHEN** la web está subiendo un archivo y el usuario va y vuelve entre el explorador y la web
- **THEN** la subida no se interrumpe

#### Scenario: Explorador sin abrir
- **WHEN** otra app comparte un archivo y el explorador pide la contraseña o está apagado
- **THEN** lo sube la web, como antes

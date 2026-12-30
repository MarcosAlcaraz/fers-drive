## MODIFIED Requirements

### Requirement: Paso a la web desde el explorador
Lo que no es nativo (detalles, papelera, versiones, aceptar importaciones y ajustes de la cuenta) SHALL abrirse en la web, en el elemento o la vista correspondiente, sin recargar una página ya cargada. Atrás SHALL volver al explorador, o al visor si se fue desde él. Lo compartido hacia la app desde otras apps SHALL subirse en nativo si el explorador de esa cuenta está encendido y abierto; si no, SHALL mostrar la web.

#### Scenario: Vista previa
- **WHEN** el usuario elige «Ver en la web» en el visor
- **THEN** la web abre ese archivo en su vista previa y atrás vuelve al visor nativo

#### Scenario: Subida en curso
- **WHEN** la web está subiendo un archivo y el usuario va y vuelve entre el explorador y la web
- **THEN** la subida no se interrumpe

#### Scenario: Explorador sin abrir
- **WHEN** otra app comparte un archivo y el explorador pide la contraseña o está apagado
- **THEN** lo sube la web, como antes

### Requirement: Escritura comprobada en la app
Antes de cada petición que escriba con la clave de una carpeta o un archivo, y en cada reintento, la app MUST comprobar su camino de claves hasta la raíz propia o hasta el grant recibido, que todo está aceptado, el permiso de editor, los suelos de epoch con el llavero al día y que no hay una rotación pendiente; la que conste en el llavero SHALL completarse antes. Si algo falla MUST NOT cifrar nada. Las claves y los nonces MUST ser nuevos en cada creación.

#### Scenario: Carpeta revertida
- **WHEN** el servidor vuelve a servir la carpeta destino con una epoch anterior a su suelo
- **THEN** la app no envía nada cifrado para ella y avisa

#### Scenario: Mover quita acceso
- **WHEN** el usuario mueve un archivo fuera de una carpeta que compartió con alguien
- **THEN** el archivo se mueve y la app le pone claves nuevas, que esa persona no recibe

#### Scenario: Compatibilidad con la web
- **WHEN** la app crea, renombra, mueve o sube algo
- **THEN** la web lo abre con el mismo formato, y al revés

### Requirement: Copias y movimientos con lo vigente
Justo antes de cada movimiento la app MUST sincronizar el árbol, el llavero y las rotaciones pendientes. Tras cada uno SHALL mirar si el servidor marcó una rotación, también si el lote falla; si no puede, SHALL decirlo y repetirlo. Al copiar MUST indicar la versión cuya clave envolvió, y MUST NOT dar por buena una copia que esa clave no abre. Lo que ya no existe MUST NOT contarse como enviado a la papelera ni ofrecer «Deshacer». Una carpeta MUST NOT copiarse dentro de sí misma.

#### Scenario: El original cambia al copiar
- **WHEN** otro dispositivo sube una versión nueva justo antes de la copia
- **THEN** la app sincroniza y copia la versión nueva con su clave

#### Scenario: Servidor anterior
- **WHEN** el servidor no reconoce la versión de origen en la petición de copia
- **THEN** no se copia nada y la app ofrece hacerlo en la web

#### Scenario: Compartido durante un lote
- **WHEN** la carpeta de origen se comparte después de mover el primero de dos archivos
- **THEN** el segundo se mueve y se le ponen claves nuevas

#### Scenario: Rotación que solo pide el servidor
- **WHEN** tras un movimiento el servidor marca una rotación que no consta en el llavero
- **THEN** la app avisa y la inicia el dueño, no la app sola

#### Scenario: Copiar dentro de sí misma
- **WHEN** el destino de la copia es la propia carpeta o algo que contiene
- **THEN** no se crea nada

### Requirement: Compartido conmigo en la app
El explorador SHALL mostrar lo recibido de los dueños cuyas claves coinciden con las fijadas en el llavero, y MUST NOT pedir ni abrir nada de un dueño sin aceptar o con claves cambiadas: SHALL avisar con su nombre y su huella y ofrecer aceptarlo. La clave MUST salir del grant firmado más cercano. Un nodo recibido MUST NOT sustituir a uno propio ni colgar de otro grant. Lo recibido SHALL acotarse sin afectar a lo propio ni a lo demás recibido. Un grant que cambia MUST dejar de valer en el acto.

#### Scenario: Dueño sin aceptar
- **WHEN** alguien nuevo comparte una carpeta
- **THEN** la app enseña su huella con el botón de aceptar, y hasta entonces no pide ni abre su contenido

#### Scenario: Claves del dueño cambiadas
- **WHEN** el servidor sirve otras claves para un dueño ya fijado
- **THEN** lo suyo deja de verse y la app enseña la huella nueva; si las claves no llevan una firma válida, no se pueden aceptar

#### Scenario: Llavero que no es de fiar
- **WHEN** el llavero retrocede o no se puede descifrar
- **THEN** no se abre nada recibido y lo propio se sigue leyendo

#### Scenario: Demasiado contenido recibido
- **WHEN** lo recibido no cabe en los topes del teléfono
- **THEN** se queda fuera el grant más grande, con un aviso que lo ofrece en la web, y siguen «Mi unidad» y los demás

#### Scenario: Grant cambiado que no se puede bajar
- **WHEN** cambian el rol, la epoch o la clave de un grant y falla la descarga de su contenido
- **THEN** lo suyo se muestra como no disponible, con «Reintentar», y no se lee ni se escribe con lo anterior

#### Scenario: Grants solapados
- **WHEN** varios grants incluyen los mismos elementos
- **THEN** cada elemento cuenta una vez en los topes

## ADDED Requirements

### Requirement: Rotación de claves en la app
La app SHALL cambiar las claves de un elemento y de todo lo que contiene cuando se quita el acceso a alguien, se revoca un enlace o algo sale de una carpeta compartida. MUST anotarlo en el llavero cifrado antes de quitar el acceso, y borrar la nota solo cuando conste que se hizo.

#### Scenario: Corte a mitad
- **WHEN** la app se cierra o pierde la red en cualquier paso de la rotación
- **THEN** la siguiente sincronización la retoma, todo sigue siendo legible para quien tiene acceso y el excluido no recibe la clave nueva

#### Scenario: Dos dispositivos a la vez
- **WHEN** otro dispositivo rota la misma carpeta entre medias
- **THEN** el plan atrasado se rechaza, la app sincroniza y no se pierde ninguna de las dos exclusiones

### Requirement: Plan de rotación comprobado
Antes de cifrar, la app MUST comprobar que el plan del servidor respeta los suelos de epoch y trae todo lo que el teléfono conoce. La clave nueva MUST NOT ir a quien no consta, tiene alguna de sus dos claves públicas cambiada o está revocado. Cada acceso que no se mantenga SHALL avisarse con su motivo, también al mover, restaurar o escribir.

#### Scenario: Destinatario añadido por el servidor
- **WHEN** el plan trae un permiso que el dueño no firmó, o con una clave pública distinta de la fijada
- **THEN** ese permiso no recibe la clave nueva y la app dice a quién se le quitó

#### Scenario: Elemento que falta en el plan
- **WHEN** el plan del servidor omite un archivo que el teléfono conoce
- **THEN** no se envía nada y la app avisa

### Requirement: Rotación confirmada
La app MUST dar por hecha una rotación solo si, al releer del servidor, nodos, nombres, versiones, permisos, enlaces, solicitudes y lo apartado están como se mandaron. MUST releer el llavero justo antes de enviar y después; si entretanto se revocó a alguien incluido, MUST rotar sin él. Un fallo pasajero SHALL reintentarse solo, cada vez más espaciado; los demás SHALL ofrecer «Reintentar».

#### Scenario: El servidor guarda otra cosa
- **WHEN** el servidor acepta la rotación pero un permiso, un nombre o una versión no quedan como se mandaron
- **THEN** la nota sigue en el llavero y no se escribe en esa carpeta

#### Scenario: Revocación desde otro dispositivo
- **WHEN** otro dispositivo quita a otra persona mientras se rota
- **THEN** esa persona tampoco conserva el acceso

### Requirement: Lo ilegible al rotar
Lo que no se pueda descifrar SHALL bloquear la rotación hasta que el dueño acepte una lista con el nombre y la ruta de cada elemento, o lo que se sepa, y lo que le pasará: ir a la papelera, con cuánto lleva dentro, o quedarse con un nombre provisional y lo demás que aún se lea. La aceptación MUST valer solo para esa lista, tal como se enseñó.

#### Scenario: Aparece otro elemento ilegible
- **WHEN** entre la confirmación y el envío cambia lo que no se puede leer
- **THEN** no se rota y se enseña la lista nueva

### Requirement: Compartir con personas en la app
El dueño SHALL poder buscar a un usuario por su nombre exacto, ver su huella, darle acceso de lector o editor, cambiar su papel y quitarlo, con rotación. La primera clave vista SHALL fijarse al compartir. Una clave cambiada MUST exigir aceptar justo la que se enseñó, y una con la firma mala MUST NOT aceptarse. La app MUST NOT volver a firmar un permiso cuyo contenido no firmó ella antes. Quitar el acceso MUST pedir confirmación.

#### Scenario: Clave de un contacto cambiada
- **WHEN** el servidor da otra clave para una persona ya fijada
- **THEN** se ven la huella anterior y la nueva, y no se comparte hasta marcar que se acepta

#### Scenario: Cambia entre el aviso y la aceptación
- **WHEN** el usuario acepta una clave y el servidor o el llavero traen ya otra
- **THEN** no se comparte nada

#### Scenario: Salir de algo compartido
- **WHEN** el usuario elige «Quitar de compartido conmigo» y confirma
- **THEN** desaparece de su lista y el dueño conserva su archivo

### Requirement: Marcas que sobreviven
Al salir de algo compartido, el teléfono MUST conservar la epoch mayor vista de ese permiso. Si las marcas no se pueden guardar en disco, la app SHALL avisar y reintentarlo, y MUST NOT escribir en lo afectado hasta guardarlas; leer SHALL seguir funcionando. Con la lista de revocados llena, MUST olvidarse solo lo que tenga claves posteriores comprobadas en su carpeta, o cuya carpeta eliminó el usuario desde el teléfono; si no, SHALL rechazarse sin cambiar nada.

#### Scenario: Permiso que vuelve atrás
- **WHEN** el usuario sale de algo compartido y el servidor lo devuelve con una epoch menor
- **THEN** no se abre, y si el dueño lo comparte de nuevo sí

#### Scenario: Teléfono sin espacio
- **WHEN** no se puede guardar la marca de una carpeta
- **THEN** se puede abrir, pero no subir ni cambiar nada en ella, y la app lo dice

#### Scenario: Carpeta de una revocación
- **WHEN** el servidor deja de enseñar la carpeta de un enlace revocado, o dice que era de otra
- **THEN** esa revocación no se olvida

### Requirement: Enlaces públicos en la app
El dueño SHALL poder crear, enseñar, copiar, enviar, editar y revocar enlaces, con contraseña, caducidad y límite de descargas. El fragmento y la contraseña MUST NOT enviarse al servidor, guardarse en disco ni aparecer en registros, y SHALL olvidarse al cerrar el diálogo o bloquear la app. La dirección MUST usar el servidor que añadió el usuario. Revocar SHALL rotar las claves y pedir confirmación.

#### Scenario: Enlace con contraseña
- **WHEN** se crea o se cambia un enlace con contraseña
- **THEN** al servidor solo llegan la prueba derivada, los parámetros y las claves envueltas, y la web lo abre con el fragmento y la contraseña

#### Scenario: Respuesta perdida
- **WHEN** se corta la red al crear un enlace
- **THEN** la app mira si existe antes de repetir, y no quedan dos

### Requirement: Solicitudes de archivos en la app
En sus carpetas, el dueño SHALL poder crear una solicitud con título, caducidad, máximo de archivos y de tamaño, copiar o enviar su enlace, cerrarla y borrarla. Lo recibido SHALL aceptarse al sincronizar, o al tocarlo, solo si la solicitud es de la cuenta y su clave lo abre, y con claves nuevas. Borrarla MUST anotarse antes de tocarla, y retirarse solo si consta que no se borró. MUST NOT darse por borrada con archivos suyos sin aceptar.

#### Scenario: Archivo recibido
- **WHEN** alguien sube un archivo por una solicitud y la app sincroniza
- **THEN** el archivo aparece en la carpeta con su nombre y la web lo abre

#### Scenario: Archivo que no abre
- **WHEN** el servidor sirve como recibido algo que la clave de la solicitud no abre
- **THEN** no se acepta y sigue marcado como sin aceptar

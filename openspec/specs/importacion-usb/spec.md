# importacion-usb Specification

## Purpose

Importación del admin desde discos montados de solo lectura (`FD_IMPORT_ROOTS`): explorador confinado con reautenticación, trabajo en segundo plano reanudable y con ritmo que cifra cada archivo con claves nuevas y sella cada nodo para la clave pública del admin, informe sellado y aceptación con claves nuevas en su navegador. Única excepción documentada a D-009: el servidor ve el claro solo durante la importación y no conserva nada en claro.

## Requirements

### Requirement: Fuentes solo por configuración
Las fuentes de importación SHALL definirse solo con `FD_IMPORT_ROOTS` (`nombre=/ruta/absoluta`, separadas por comas), montadas de solo lectura. La API MUST aceptar solo el nombre de una fuente y rutas relativas validadas, nunca rutas absolutas. Una fuente que sea `/`, que esté bajo rutas del sistema o que se solape con los datos de la app (directorio de la app, almacenamiento, destinos de almacenamiento o de respaldo) MUST rechazarse. Una fuente que se pueda escribir MUST mostrarse con un aviso.

#### Scenario: Configuración inválida
- **WHEN** `FD_IMPORT_ROOTS` contiene una ruta relativa o un nombre repetido
- **THEN** la app no arranca y explica el error

#### Scenario: Fuente que se solapa
- **WHEN** una fuente apunta a `/etc` o al directorio de almacenamiento
- **THEN** aparece como no disponible (`denied` u `overlap`) y explorarla responde `409`

#### Scenario: Ruta absoluta o con `..`
- **WHEN** el admin pide explorar `../..`, `/etc`, `a/./b` o `a//b`
- **THEN** la API responde `400 invalid_path`

### Requirement: Confinamiento dentro de la fuente
El servidor MUST no seguir nunca enlaces simbólicos, MUST no cruzar a otro sistema de archivos, MUST omitir dispositivos, FIFOs y sockets, y MUST acotar la profundidad (64) y el número de nodos (`FD_IMPORT_MAX_NODES`). Cada archivo MUST abrirse sin seguir enlaces y comprobarse (regular, mismo dispositivo e inodo que al listar, ruta real esperada) antes de leerlo.

#### Scenario: Enlace simbólico hacia fuera
- **WHEN** la fuente contiene un enlace a `/etc/passwd` o a un directorio externo
- **THEN** el explorador lo muestra como enlace simbólico sin poder elegirlo, explorarlo responde `404`, no se importa y el informe lo lista como `symlink`

#### Scenario: Cambio por un enlace entre listar y abrir
- **WHEN** un archivo se sustituye por un enlace o por una FIFO después de listarlo
- **THEN** la apertura falla, no se lee nada de fuera y el archivo queda en el informe

#### Scenario: Demasiados nodos
- **WHEN** la selección tiene más nodos que `FD_IMPORT_MAX_NODES`
- **THEN** el cálculo de totales lo indica y la importación no se inicia

### Requirement: Entradas omitidas y topes por entrada
Los nombres que no sean UTF-8 válido MUST omitirse como `invalid_name` y los archivos con más de un enlace duro como `hardlink`. Los topes de nodos y de tiempo MUST comprobarse por entrada, y una carpeta demasiado profunda MUST omitirse (`too_deep`) sin hacer fallar el trabajo.

#### Scenario: Enlace duro y carpeta profunda
- **WHEN** la selección contiene un enlace duro a otro archivo y una carpeta a 66 niveles
- **THEN** ambos quedan en el informe (`hardlink`, `too_deep`), el recuento no se da por truncado y el resto se importa

### Requirement: Explorador solo para el admin reautenticado
Explorar, calcular totales, iniciar y reanudar SHALL requerir rol admin con TOTP y una reautenticación (contraseña + TOTP) de la misma sesión en los últimos 15 minutos. El explorador MUST mostrar carpetas y archivos con tamaños y los totales de la carpeta, y calcular los totales de la selección. Las rutas MUST viajar solo en cuerpos de peticiones y no aparecer en los registros.

#### Scenario: Usuario normal
- **WHEN** una usuaria sin rol admin llama a cualquier ruta de importación
- **THEN** recibe `403`

#### Scenario: Sesión sin reautenticar
- **WHEN** el admin explora sin haberse reautenticado, o han pasado más de 15 minutos
- **THEN** recibe `403 import_locked`, y después de reautenticarse puede explorar

### Requirement: Importación cifrada y sellada para el admin
El servidor SHALL importar la selección en segundo plano, dentro de una carpeta nueva del admin y conservando la estructura. Por cada archivo MUST generar NK y CVK nuevas, cifrar el contenido en FDRV y los metadatos, y sellar la NK para la clave X25519 del admin con contexto `fd/v1/seal-import ‖ nodeId ‖ importId` (`wrap_kind=sealed_import`).

#### Scenario: Importación completa
- **WHEN** el admin importa una carpeta con subcarpetas, un archivo vacío y uno de varios MiB
- **THEN** su árbol tiene la misma estructura, los nombres y el contenido solo se descifran con su clave, y la BD, el almacenamiento y los registros no contienen ningún nombre ni contenido en claro

#### Scenario: Duplicados y nombres
- **WHEN** dos nombres coinciden tras normalizar a NFC en la misma carpeta
- **THEN** el segundo se guarda como `nombre (2).ext`

#### Scenario: Archivo que cambia durante la lectura
- **WHEN** el tamaño o la mtime de un archivo cambian mientras se lee, o crece después de leerlo
- **THEN** se descarta sin dejar versión ni objeto y queda en el informe como `changed`, y la importación sigue

### Requirement: Nada en claro después de importar
Las claves de cada archivo MUST borrarse de la memoria al terminarlo y nunca persistirse. Al terminar la importación MUST no quedar en el servidor temporales en claro, nombres ni rutas en la BD fuera de los sobres cifrados, ni nombres en los registros.

#### Scenario: Inspección tras importar
- **WHEN** termina una importación con nombres conocidos y un contenido marcador
- **THEN** ni las tablas, ni el almacenamiento, ni los temporales, ni el registro contienen esos nombres ni el marcador

### Requirement: Trabajo reanudable, cancelable y con ritmo
SHALL haber como mucho un trabajo a la vez (`409 import_busy`). El trabajo MUST informar del progreso (archivos y bytes), poder cancelarse y reanudarse tras un fallo o un reinicio del proceso sin duplicar nodos, y leer con el tope `FD_IMPORT_MBPS` y el reparto global de subida del change 14.

#### Scenario: Cancelar
- **WHEN** el admin cancela un trabajo en curso
- **THEN** el archivo en curso se descarta, el trabajo queda `cancelled`, lo ya importado se queda pendiente de aceptar y no queda estado cifrado

#### Scenario: Reinicio a mitad
- **WHEN** el proceso se reinicia con un trabajo `running`
- **THEN** al arrancar se reanuda, los archivos ya importados no se duplican, el archivo a medias se reimporta con otro id y termina con el mismo árbol, que la sincronización desde cero trae entero

### Requirement: Estado para reanudar acotado
El estado para reanudar MUST ir cifrado con una clave derivada del secreto del servidor y borrarse al terminar, al cancelar o a los 7 días de fallar. Un id de nodo borrado (con lápida) MUST no reutilizarse al reanudar.

#### Scenario: Estado caducado
- **WHEN** un trabajo fallido lleva 7 días sin reanudarse
- **THEN** se da por cancelado (`expired`) y su estado cifrado se borra

### Requirement: Cuota y espacio en la importación
Cada archivo MUST reservar espacio como una subida: el admin no tiene cuota salvo que se le fije, pero rigen el tope global de almacenamiento y el espacio libre mínimo. Si no cabe, el trabajo MUST quedar `failed` (reanudable) sin dejar objetos ni filas a medias.

#### Scenario: Tope global
- **WHEN** el tope global de almacenamiento se alcanza a mitad de la importación
- **THEN** el trabajo queda `failed` con `quota_exceeded`, no queda nada a medias y, tras subir el tope, al reanudar termina

### Requirement: Informe final sellado
El informe de errores por archivo (ruta y código, como mucho 1000 más un contador de truncados) MUST sellarse para la clave pública del admin con contexto `fd/v1/import-report ‖ importId`. Solo el navegador del admin lo descifra.

#### Scenario: Ver el informe
- **WHEN** el admin abre el informe de una importación con un enlace omitido
- **THEN** su navegador muestra la ruta y el motivo, y la BD solo tiene el sobre

### Requirement: Aceptación con claves nuevas en el navegador
El navegador del admin SHALL aceptar los nodos importados de arriba abajo, por lotes atómicos de hasta 100 (un nodo rechazado se aísla partiendo el lote y queda en cuarentena): NK nueva envuelta por el padre, `enc_meta` recifrado y CVK re-envueltas. El servidor MUST aceptar un nodo solo si es de esa importación, está completo, su padre ya está aceptado y las epoch coinciden. La aceptación MUST ocurrir automáticamente al abrir la carpeta y con el botón «Aceptar importación», con progreso.

#### Scenario: Aceptar y descargar
- **WHEN** el admin acepta una importación y descarga la carpeta en zip
- **THEN** la estructura y el contenido coinciden con la fuente, y la NK vieja ya no descifra los metadatos

#### Scenario: Orden incorrecto
- **WHEN** se envía la aceptación de un hijo antes que la de su padre
- **THEN** el servidor responde `409` y no aplica nada del lote

### Requirement: Cuarentena hasta aceptar
Hasta que se aceptan, los nodos importados MUST estar en cuarentena: no se crean hijos, no se mueve nada dentro y no se rota un subárbol que los contenga (`409 import_pending`).

#### Scenario: Crear dentro de lo importado
- **WHEN** el admin intenta crear una carpeta dentro de una carpeta importada sin aceptar
- **THEN** el servidor responde `409 import_pending`

#### Scenario: Rotación con pendientes
- **WHEN** se pide rotar un subárbol con nodos importados sin aceptar
- **THEN** el servidor responde `409 import_pending`, y la web acepta primero lo importado

### Requirement: Solo importaciones propias
El navegador MUST generar el id de cada importación y el de su carpeta raíz y anotarlos en su llavero cifrado antes de pedirla. MUST abrir o aceptar solo nodos `sealed_import` de una importación de ese llavero, aún abierta, que sean su carpeta raíz o cuelguen de ella. Una importación MUST cerrarse en el llavero al verse terminada sin pendientes, a mano o a los 30 días de empezar; cerrada, nada de ella se abre ni se acepta.

#### Scenario: Servidor que inyecta nodos
- **WHEN** el servidor presenta nodos `sealed_import` de una importación que el admin no inició
- **THEN** el navegador no los abre ni los acepta, y se muestran como indescifrables

#### Scenario: Id real fuera de su carpeta o importación cerrada
- **WHEN** el servidor coloca un nodo `sealed_import` con el id de una importación real en otra carpeta del admin, o después de cerrarse esa importación
- **THEN** el navegador no lo abre ni lo acepta

### Requirement: Sin claves del servidor bajo lo importado
El navegador MUST no usar la NK de un nodo envuelto por un padre importado sin aceptar (`no key path`). Las cachés de NK, nombres y metadatos MUST indexarse por forma de envolver, referencia, padre, epoch y sobre, y vaciarse para el subárbol si cambia cualquiera de ellos o al aceptar.

#### Scenario: Mismo sobre, otra forma de abrirlo
- **WHEN** el servidor da por aceptado un nodo importado (o cambia su padre) conservando el sobre cuya NK estaba en caché
- **THEN** el navegador vuelve a obtener la NK por la cadena nueva, falla y no la usa

#### Scenario: Hijo colado bajo una carpeta importada
- **WHEN** el servidor inserta un nodo envuelto por la NK (que él conoce) de una carpeta importada sin aceptar
- **THEN** el navegador no lo abre ni escribe nada con su clave

### Requirement: Pausa en modo solo admin
El trabajo de importación SHALL pausarse entre archivos mientras la instancia esté en modo «solo admin» y continuar al reabrirla; cancelar MUST seguir funcionando durante la pausa.

#### Scenario: Pausa y reanudación
- **WHEN** el admin activa el modo «solo admin» con un trabajo en curso
- **THEN** el trabajo no lee ni escribe nada más hasta que la instancia se reabre, y entonces termina

### Requirement: Respuesta de aceptación verificada
La respuesta de `accept` SHALL incluir cada nodo tal como queda; el navegador MUST dar por aceptado solo el nodo cuya respuesta coincide con lo enviado (sobre, `enc_meta`, epoch + 1, padre y envoltura por el padre).

#### Scenario: Servidor que miente al aceptar
- **WHEN** el servidor responde «aceptado» pero devuelve el nodo con el sobre sellado de antes
- **THEN** el navegador no lo da por aceptado, vuelve a sincronizar y no lo reintenta en bucle

### Requirement: Fuentes que no responden
El servidor SHALL hacer como mucho una llamada de `fs` a fuentes a la vez, con un plazo; una fuente con una llamada vencida MUST quedar no disponible y no recibir más llamadas hasta que esa llamada responda.

#### Scenario: Disco colgado
- **WHEN** una lectura del disco de origen no responde dentro del plazo
- **THEN** la importación falla como `source_unavailable` (reanudable) y las demás fuentes siguen respondiendo

### Requirement: Restos de importaciones cerradas
El panel SHALL ofrecer borrar para siempre los nodos sellados que quedaron sin aceptar de una importación cerrada, y el diálogo de compartir MUST ofrecerlo cuando una rotación choca con ellos.

#### Scenario: Rotación bloqueada por restos
- **WHEN** el admin rota una carpeta que contiene restos sellados de una importación cerrada, aunque estén en la papelera
- **THEN** ve el motivo y puede borrarlos y rotar en un clic

### Requirement: Sección Importar del panel
El panel del admin SHALL tener una sección «Importar» (es/en) con desbloqueo, fuentes, explorador, selección, totales, destino y nombre de la carpeta, inicio, lista de trabajos con progreso, cancelar, reanudar, aceptar e informe.

#### Scenario: Flujo completo en la web
- **WHEN** el admin se reautentica, elige dos entradas, calcula los totales e inicia
- **THEN** ve el progreso hasta «completada», acepta la importación con progreso y la carpeta aparece en Mi unidad con su nombre

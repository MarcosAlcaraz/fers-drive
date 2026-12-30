## MODIFIED Requirements

### Requirement: Rotación sin re-sellar a desconocidos
La rotación MUST re-sellar solo grants con la firma del propio dueño sobre su rol, la epoch vigente del nodo, la versión de claves y la `pk_enc` actual del destinatario, cuyas dos claves públicas sean las fijadas en el llavero. MUST NOT re-sellar los revocados en el registro local. El resto MUST descartarse y el servidor los borra en la misma confirmación. Un plan cuya raíz no es el nodo pedido, o con un destinatario ausente del llavero, MUST rechazarse.

#### Scenario: Grant inyectado por el servidor
- **WHEN** el plan de rotación incluye un grant hacia una cuenta del servidor que no firmó el dueño, o el grant de carla con otra `pk_enc` o con el rol cambiado
- **THEN** ese grant no se re-sella, sale como descartado y desaparece tras la confirmación; los legítimos sí se re-sellan

#### Scenario: Grant revocado repetido
- **WHEN** el servidor vuelve a incluir un grant que el dueño acaba de revocar, o uno de una epoch anterior
- **THEN** no se re-sella

#### Scenario: Clave de firma cambiada
- **WHEN** el servidor sirve para carla otra clave de firma con la misma clave de cifrado
- **THEN** la rotación termina, carla no recibe la clave nueva y la web lo dice con ese motivo

### Requirement: Elementos indescifrables
Una NK, CVK o `enc_meta` basura MUST NOT bloquear la rotación para siempre. La web MUST enseñar al dueño cada elemento ilegible, con nombre y ruta o lo que se sepa, y lo que le pasará. Su confirmación MUST valer solo para esa lista. Si solo falla el nombre, SHALL quedarse en su sitio con uno provisional. Lo demás MUST pasar, en la misma petición, a la papelera bajo la raíz del dueño, sin rotarse ni borrarse, con su NK antigua y sin sus grants.

#### Scenario: CVK basura de un editor
- **WHEN** un editor sube una versión con la CVK envuelta con otra clave y la dueña revoca a alguien
- **THEN** la web dice qué elementos bloquean y que podría ser una manipulación del servidor; tras confirmar, el archivo pasa a la papelera de la dueña con su NK antigua (sus versiones legibles siguen abriéndose), la rotación termina y la siguiente ya no lo ve

#### Scenario: Nombre ilegible
- **WHEN** el nombre de un archivo no se puede descifrar y la dueña rota la carpeta
- **THEN** no se envía nada hasta que lo confirma; después, el archivo sigue en su sitio con un nombre provisional

#### Scenario: La lista cambia
- **WHEN** entre la confirmación y el envío deja de poder leerse otro elemento, o cambia el nombre o la ruta de uno
- **THEN** no se rota y se enseña la lista nueva

### Requirement: Grants descartados visibles
Cuando una rotación descarta un grant (claves cambiadas, firma, epoch antigua, revocado, ilegible o en cuarentena), la web MUST mostrarlo con el destinatario y el motivo, también si la rotación viene de mover, restaurar o escribir. Se acepta que el servidor pueda provocar descartes: es una denegación de servicio, no una fuga.

#### Scenario: Grant descartado
- **WHEN** la rotación descarta el grant de beto porque no lleva la firma de la dueña
- **THEN** la web muestra «beto» con ese motivo

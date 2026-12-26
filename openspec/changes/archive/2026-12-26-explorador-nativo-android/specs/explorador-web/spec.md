## ADDED Requirements

### Requirement: Enlace a un elemento de una carpeta
La web SHALL entender en la URL de una carpeta el fragmento `#item=<id>`, que selecciona el elemento y, si es un archivo, abre su vista previa, y `#select=<id>`, que solo lo selecciona. Un id que no esté en esa carpeta MUST ignorarse. Cambiar de página, también con «atrás», SHALL cerrar la vista previa abierta; sustituir la entrada actual del historial (los filtros de la búsqueda) MUST NOT cerrarla.

#### Scenario: Archivo
- **WHEN** se abre `/folders/<carpeta>#item=<archivo>`
- **THEN** la carpeta se muestra con la vista previa del archivo abierta

#### Scenario: Elemento de otra carpeta
- **WHEN** el id no está en la carpeta
- **THEN** la carpeta se muestra sin nada seleccionado

#### Scenario: Atrás con la vista previa abierta
- **WHEN** hay una vista previa abierta y se vuelve atrás o se abre otro enlace
- **THEN** esa vista previa se cierra

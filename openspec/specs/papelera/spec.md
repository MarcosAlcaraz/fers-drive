# papelera Specification

## Purpose

Purga automática de la papelera a los días de la política (30 por defecto) con su subárbol, lápidas y blobs, sin claves en el servidor, y días restantes visibles en la vista Papelera.

## Requirements

### Requirement: Purga automática de la papelera
El servidor SHALL borrar definitivamente lo que lleve en la papelera más de `trashRetentionDays` días (30 por defecto) en el mantenimiento periódico, con su subárbol, dejando lápidas para la sincronización y encolando sus blobs. MUST volver a comprobar la fecha con la fila bloqueada (lo restaurado entretanto no se purga) y MUST registrar en `trashed_by` quién movió cada elemento a la papelera. El admin SHALL poder lanzar el mantenimiento a mano (auditado).

#### Scenario: Purga a los 30 días
- **WHEN** pasan 30 días desde que una carpeta con archivos y un archivo suelto se movieron a la papelera
- **THEN** el mantenimiento los borra con su contenido, `GET /api/sync` devuelve sus lápidas, sus blobs desaparecen del disco y el uso de papelera vuelve a 0

#### Scenario: Aún no toca o restaurado
- **WHEN** otro elemento lleva menos de 30 días en la papelera o se restauró antes del mantenimiento
- **THEN** no se purga

### Requirement: Días restantes en la papelera
La vista Papelera SHALL mostrar la fecha de borrado de cada elemento, cuántos días le quedan antes de la purga y una nota con los días de la política.

#### Scenario: Recién borrado
- **WHEN** el usuario mueve un archivo a la papelera y abre la vista Papelera
- **THEN** la fila muestra la fecha de borrado y «quedan 30 días»

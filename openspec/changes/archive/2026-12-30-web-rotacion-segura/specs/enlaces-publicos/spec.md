## MODIFIED Requirements

### Requirement: Un enlace revocado no resucita
El id revocado MUST quedar en una lista del llavero que sobrevive a borrar la intención. Con la lista llena, MUST olvidarse solo lo que tenga claves posteriores comprobadas en su carpeta o cuya carpeta eliminó el usuario para siempre en este navegador; si no hay nada así, la operación MUST rechazarse sin cambiar nada. El navegador MUST NOT re-envolver, enseñar ni dar credenciales a ese id. La copia del dueño MUST abrirse solo con la epoch vigente del nodo.

#### Scenario: Enlace resucitado
- **WHEN** el servidor vuelve a servir un enlace revocado (o su copia de antes de rotar)
- **THEN** el navegador no lo re-envuelve en la rotación ni da su URL ni credenciales nuevas

#### Scenario: Lista llena
- **WHEN** alicia revoca un enlace con la lista llena de revocaciones que aún protegen
- **THEN** la web lo rechaza con un aviso, y ni el enlace ni la lista cambian

#### Scenario: Carpeta oculta por el servidor
- **WHEN** la lista está llena y el servidor deja de mostrar la carpeta de un enlace revocado
- **THEN** esa revocación no se olvida

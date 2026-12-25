# base-proyecto Specification

## Purpose

Estructura y operación base de Fer's Drive: monorepo, configuración validada `FD_*`, salud genérica, PostgreSQL con migraciones, imagen Docker única con límites de recursos y calidad automatizada en CI.

## Requirements

### Requirement: Configuración validada
La API SHALL leer su configuración de variables de entorno con prefijo `FD_`, validarla al arrancar y MUST abortar con un mensaje que nombre la variable inválida sin revelar su valor.

#### Scenario: Valores por defecto
- **WHEN** la API arranca solo con `FD_DATABASE_URL`
- **THEN** usa el puerto 3000, el host `0.0.0.0`, el nivel de log `info` y la marca por defecto «Fer's Drive» con color verde azulado

#### Scenario: Variable inválida
- **WHEN** `FD_PORT` vale `abc` o falta `FD_DATABASE_URL`
- **THEN** el arranque falla nombrando la variable y el mensaje no contiene el valor de `FD_DATABASE_URL`

### Requirement: Salud genérica
`GET /api/health` SHALL responder 200 con `{ status: "ok", version }` y MUST NOT incluir datos del host, rutas, versiones de dependencias ni configuración.

#### Scenario: Consulta de salud
- **WHEN** cualquier cliente sin sesión consulta `/api/health`
- **THEN** recibe 200 y exactamente las claves `status` y `version`

### Requirement: Base de datos con migraciones
La API SHALL usar PostgreSQL mediante Drizzle con migraciones SQL versionadas en el repositorio y SHALL aplicarlas al arrancar antes de aceptar peticiones.

#### Scenario: Base de datos vacía
- **WHEN** la API arranca contra una base de datos vacía
- **THEN** crea la tabla `instance_settings` y queda lista para responder

#### Scenario: Base de datos inaccesible
- **WHEN** PostgreSQL no responde al arrancar
- **THEN** la API termina con error y el healthcheck del contenedor no la marca como sana

### Requirement: Imagen única y límites de recursos
El proyecto SHALL construir una sola imagen Docker multi-etapa que sirva la API y la web, ejecutada con un usuario no root, y el ejemplo de producción SHALL limitar CPU y memoria con `FD_CPU_LIMIT` y `FD_MEM_LIMIT` (por defecto 2 CPU y 2G) sin dar a la app acceso a Docker.

#### Scenario: Usuario del contenedor
- **WHEN** se inspecciona la imagen
- **THEN** el proceso se ejecuta con un usuario sin privilegios

#### Scenario: Ejemplo de producción genérico
- **WHEN** un tercero revisa `docker-compose.example.yml` y `.env.example`
- **THEN** no encuentra dominios, rutas ni secretos de una instancia concreta, y no hay montaje del socket de Docker

#### Scenario: Ruta inexistente servida por la web
- **WHEN** se pide una ruta que no es de la API ni un archivo estático, incluida una con `..`
- **THEN** se devuelve el `index.html` de la SPA y nunca un archivo fuera del directorio del build

### Requirement: Calidad automatizada
El repositorio SHALL ofrecer `lint`, `typecheck`, `build`, `test` y `e2e`, y la CI SHALL ejecutarlos todos (los tests de integración contra un PostgreSQL real) y construir la imagen Docker sin publicarla, con permisos mínimos.

#### Scenario: Cambio que rompe la calidad
- **WHEN** un PR introduce un error de tipos, de lint o un test fallido
- **THEN** la CI falla y el PR no queda en verde

### Requirement: Migraciones en exclusión entre procesos
Todo proceso que migre (servidor, CLI, restauración) MUST hacerlo en exclusión con los demás mediante un bloqueo consultivo de sesión con clave fija, en una conexión propia aparte del pool de la app, y MUST liberarlo al terminar aunque la migración falle. La espera por el bloqueo MUST estar acotada y, si vence, MUST fallar con un error que diga que otro proceso está migrando.

#### Scenario: Dos migradores a la vez
- **WHEN** el servidor y la CLI (o dos procesos cualesquiera) migran a la vez una base de datos vacía, también con el pool de la app a una conexión
- **THEN** los dos terminan sin error y cada migración queda aplicada una sola vez

#### Scenario: Otro proceso retiene el bloqueo
- **WHEN** otra sesión tiene el bloqueo de migraciones más tiempo que la espera máxima
- **THEN** la migración falla con un error claro sin aplicar nada

#### Scenario: Migración fallida
- **WHEN** una migración falla a mitad
- **THEN** el bloqueo queda libre y el siguiente migrador puede entrar

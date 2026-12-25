# prueba-carga Specification

## Purpose

Generador de carga y abuso reproducible (`tools/load`) que habla el protocolo cifrado real, su ejecución contra una instancia de staging aislada vigilando a los servicios vecinos del host, y las garantías que verificó (sin interbloqueos del pool de la BD bajo carga).

## Requirements

### Requirement: Generador de carga con el protocolo real
El repositorio SHALL incluir un generador de carga reproducible (`tools/load`) que conduzca la API con el mismo protocolo que el navegador y la criptografía de `packages/crypto`: login con Argon2id en el cliente, metadatos y trozos cifrados, subidas reanudables, Range descifrado, compartir y enlaces públicos. El generador MUST no necesitar acceso a la BD ni a claves del servidor: solo la URL, la CLI de administración para el admin inicial y una cabecera de IP de un proxy de confianza.

#### Scenario: Subida y descarga verificadas
- **WHEN** un tester simulado sube un archivo de varios trozos, corta la conexión a mitad y reanuda leyendo el estado de la subida
- **THEN** la subida se completa y una descarga con Range de cualquier trozo se descifra con la CVK del cliente

#### Scenario: El servidor no ve contenido
- **WHEN** el generador sube archivos y nombres
- **THEN** solo envía datos cifrados (metadatos, trozos y claves envueltas), como el navegador

### Requirement: Escenarios de carga y abuso configurables
El generador SHALL ofrecer los escenarios mezcla de testers, saturación de subidas, saturación de bajadas (con enlaces públicos), abuso y duración, cada uno con su tamaño configurable. Cada ejecución MUST informar de percentiles de latencia por operación, estados y códigos de error, rendimiento, memoria y CPU del servidor, conexiones a la BD y estado del host.

#### Scenario: Topes que responden
- **WHEN** un usuario abre más subidas o descargas de las que admite su límite
- **THEN** el informe muestra `429 upload_concurrency` o `429 transfer_concurrency` y ningún 5xx

#### Scenario: Partes del abuso
- **WHEN** se ejecuta el escenario de abuso
- **THEN** cubre fuerza bruta de login con bloqueos, inundación de Argon2, cuerpos anónimos, cuerpos lentos, inundación del 404, llenado de cuota, ritmo y tope de nodos y árbol de un enlace

#### Scenario: Fuerza bruta
- **WHEN** una IP envía contraseñas falsas para una cuenta
- **THEN** recibe `429` tras el límite por IP, y tras el bloqueo por nombre la víctima sigue entrando desde su dispositivo conocido y los demás usuarios no se ven afectados

### Requirement: Vecinos vigilados y nunca producción
Una ejecución contra el host compartido SHALL medir la latencia y los errores de los servicios vecinos con sondas suaves de solo lectura, desde un proceso aparte del generador, y MUST parar el escenario si se degradan. La carga MUST ejecutarse contra una instancia de staging aislada (otro proyecto, solo en `127.0.0.1`, datos temporales), nunca contra la de producción.

#### Scenario: Vecino degradado
- **WHEN** durante un escenario la sonda de un vecino responde con error o el p95 de sus últimas 30 muestras (60 s) supera el doble del de referencia sin carga (con un suelo de 10 ms)
- **THEN** el generador corta las peticiones en curso, termina con código 3 y el informe guarda el motivo

### Requirement: Sin interbloqueos del pool bajo carga
Ninguna operación SHALL pedir una conexión nueva al pool de la BD mientras tiene una transacción abierta con un bloqueo tomado: con el pool lleno de transacciones que esperan ese bloqueo, la petición no volvería nunca. Los ajustes que se necesitan dentro de una transacción MUST leerse con la propia transacción o antes de abrirla.

#### Scenario: Pool de una conexión
- **WHEN** la API funciona con un pool de una sola conexión y un usuario crea carpetas, sube archivos y versiones, copia, manda a la papelera, restaura y borra
- **THEN** todas las peticiones terminan

#### Scenario: Diez subidas a la vez
- **WHEN** diez usuarios empiezan subidas a la vez con el pool por defecto de 10 conexiones
- **THEN** todas avanzan (o reciben un `429` con `Retry-After`) y el servidor sigue respondiendo

# marca-personalizable Specification

## Purpose

Marca de la instancia configurable (nombre, color, logo) por entorno y por base de datos, aplicada en la web mediante variables CSS, con los créditos de atribución de Fer's Drive (AGPLv3 §7(b)) siempre visibles e inalterables.

## Requirements

### Requirement: Marca configurable
La instancia SHALL tener una marca (nombre, color principal, logo opcional, idiomas) cuyos valores por defecto vienen de variables `FD_BRAND_*` y que un override JSON en `instance_settings` (clave `brand`) puede sobrescribir campo a campo. `GET /api/instance` SHALL devolver la marca efectiva y los créditos.

#### Scenario: Sin override
- **WHEN** `instance_settings` no tiene la clave `brand`
- **THEN** `/api/instance` devuelve la marca del entorno

#### Scenario: Override en base de datos
- **WHEN** `instance_settings.brand` contiene `{ "name": "Nube Familiar" }`
- **THEN** `/api/instance` devuelve el nombre «Nube Familiar» y conserva el resto de campos del entorno

#### Scenario: Override inválido
- **WHEN** el override contiene un color que no es `#rrggbb` o un logo con esquema `javascript:`
- **THEN** se ignora el override, se registra un aviso y se sirve la marca del entorno

### Requirement: Color de marca por variable CSS
La web SHALL aplicar el color de marca mediante la variable CSS `--fd-brand`, con verde azulado como valor por defecto y variantes para modo claro y oscuro.

#### Scenario: Color personalizado
- **WHEN** la marca efectiva tiene color `#7c3aed`
- **THEN** `--fd-brand` vale `#7c3aed` en el documento

### Requirement: Créditos de atribución obligatorios
La interfaz SHALL mostrar siempre, de forma discreta y visible, «Hecho con Fer's Drive · por Fernando Alcaraz» (o su traducción) enlazando a `https://github.com/MarcosAlcaraz`. Los créditos MUST NOT depender de la marca configurable: ni el entorno ni la base de datos pueden ocultarlos o cambiarlos.

#### Scenario: Instancia renombrada
- **WHEN** la marca se llama «Nube Familiar»
- **THEN** el pie sigue mostrando los créditos de Fer's Drive con el enlace al autor

#### Scenario: Override que intenta cambiar los créditos
- **WHEN** `instance_settings.brand` incluye un campo `credits` o `attribution`
- **THEN** `/api/instance` devuelve los créditos originales

### Requirement: Sin recursos de Google
La interfaz MUST NOT usar marca, logo, iconos, fuentes servidas por CDN ni otros recursos de Google; la tipografía SHALL ser del sistema o autoalojada con licencia abierta.

#### Scenario: Carga de la web
- **WHEN** se carga la web
- **THEN** no se hace ninguna petición a dominios de Google

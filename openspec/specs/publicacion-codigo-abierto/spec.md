# publicacion-codigo-abierto Specification

## Purpose

Licencia AGPLv3 con atribución visible, oferta del código fuente a los usuarios de red (§13) y publicación protegida de imágenes multi-arquitectura en GHCR.

## Requirements

### Requirement: Licencia del repositorio
El repositorio SHALL incluir el texto completo de la GNU AGPLv3 (`LICENSE`), el término adicional de la sección 7(b) (`LICENSE-ADDITIONAL-TERMS.md`), la declaración de licencia de todo el árbol (`REUSE.toml`, `AGPL-3.0-or-later`) y un inventario de las licencias de sus dependencias. Ninguna dependencia distribuida MUST tener una licencia incompatible con la AGPLv3.

#### Scenario: Dependencia nueva
- **WHEN** se revisa el inventario de licencias de las dependencias de producción
- **THEN** todas son compatibles con la AGPLv3 (MIT, ISC, BSD, Apache-2.0, BlueOak-1.0.0, Unlicense o similares)

### Requirement: Atribución visible
La interfaz MUST mostrar en todas las páginas la atribución «Fer's Drive, por Fernando Alcaraz» enlazada a <https://github.com/MarcosAlcaraz>, independiente de la marca configurable.

#### Scenario: Marca cambiada
- **WHEN** el operador cambia el nombre, el logo y el color de la instancia
- **THEN** el pie de página sigue mostrando la atribución con su enlace

### Requirement: Código fuente ofrecido a los usuarios de red
La interfaz SHALL ofrecer el código fuente a todo usuario que interactúe con ella por la red (AGPLv3 §13): el pie de todas las páginas MUST enlazar a «Código fuente», y «Acerca de» MUST enlazar a `FD_SOURCE_URL` si está configurado o, si no, al repositorio de referencia indicando que es la versión sin modificar y que una instancia modificada debe publicar su propio código. El estado del panel de admin MUST avisar (`source_url_missing`) cuando `FD_SOURCE_URL` no está configurado.

#### Scenario: Instancia con su código publicado
- **WHEN** `FD_SOURCE_URL` es `https://git.example.com/drive`
- **THEN** «Acerca de» enlaza a esa URL y el panel no avisa

#### Scenario: Sin FD_SOURCE_URL
- **WHEN** `FD_SOURCE_URL` no está configurado
- **THEN** «Acerca de» enlaza al repositorio de referencia con el aviso para versiones modificadas y el panel muestra `source_url_missing`

### Requirement: Publicación de imágenes protegida
El flujo de publicación de imágenes SHALL ejecutarse solo con etiquetas de versión (`v*`) y MUST NOT hacer nada salvo que la variable del repositorio `FD_PUBLISH_IMAGES` sea `true`. MUST autenticarse con `GITHUB_TOKEN` y OIDC, sin secretos guardados, con permisos mínimos, y SHALL publicar en `ghcr.io` una imagen `linux/amd64` y `linux/arm64` con SBOM y atestación de procedencia. Las acciones de terceros MUST fijarse por SHA.

#### Scenario: Repositorio privado o fork
- **WHEN** se empuja una etiqueta `v0.1.0` en un repositorio sin `FD_PUBLISH_IMAGES=true`
- **THEN** el trabajo de publicación se omite y no se publica nada

#### Scenario: Publicación activada
- **WHEN** el propietario activa `FD_PUBLISH_IMAGES=true` y empuja `v0.1.0`
- **THEN** se publica `ghcr.io/<propietario>/<repo>:0.1.0` multi-arquitectura con SBOM y procedencia

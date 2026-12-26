## ADDED Requirements

### Requirement: Ajustes y licencia
Los ajustes SHALL permitir el tiempo de bloqueo, impedir capturas (`FLAG_SECURE`, desactivado por defecto) y el idioma (sistema, español, inglés), y MUST mostrar la licencia AGPLv3, la atribución «Fer's Drive, por Fernando Alcaraz» enlazada a <https://github.com/MarcosAlcaraz> y el enlace al código fuente.

#### Scenario: Atribución
- **WHEN** el usuario abre los ajustes
- **THEN** ve la licencia, la atribución y el enlace al código fuente

### Requirement: Aviso de versión nueva
La app SHALL buscar al abrirse y al volver a primer plano, como mucho cada 15 minutos, la última release `android-v*` con una APK adjunta del repositorio de referencia y, si es más nueva, anunciarla a la web y ofrecer abrir su página. La búsqueda SHALL poder desactivarse en Ajustes y sus fallos MUST ser silenciosos, conservando el último resultado; MUST NOT descargar ni instalar nada sin el usuario.

#### Scenario: Versión nueva
- **WHEN** existe la release `android-v0.2.0` con una APK y la app es 0.1.0
- **THEN** el selector y los ajustes muestran «Versión 0.2.0 disponible», que abre la página de la release en el navegador, y la web recibe `update.available`

#### Scenario: Release sin APK
- **WHEN** la release más nueva no tiene ninguna APK adjunta
- **THEN** no se anuncia

#### Scenario: Consulta limitada
- **WHEN** la app vuelve a primer plano 5 minutos después de la última respuesta de GitHub
- **THEN** no consulta de nuevo y mantiene el último resultado

#### Scenario: Búsqueda desactivada
- **WHEN** el usuario desactiva «Buscar versiones nuevas»
- **THEN** la app no consulta a GitHub y el aviso desaparece

## REMOVED Requirements

### Requirement: Ajustes, licencia y actualizaciones
**Reason**: se divide en «Ajustes y licencia» y «Aviso de versión nueva».
**Migration**: ninguna.

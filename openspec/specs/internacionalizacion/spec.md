# internacionalizacion Specification

## Purpose

Interfaz en español e inglés: detección del idioma del navegador, español como respaldo, selector visible, persistencia de la elección y traducciones completas en ambos idiomas.

## Requirements

### Requirement: Interfaz en español e inglés
La web SHALL ofrecer todos sus textos en español e inglés desde archivos de traducción, con el idioma inicial detectado del navegador, español como respaldo y un selector visible.

#### Scenario: Navegador en inglés
- **WHEN** el navegador prefiere `en-US` y no hay preferencia guardada
- **THEN** la interfaz se muestra en inglés

#### Scenario: Idioma no soportado
- **WHEN** el navegador prefiere `fr`
- **THEN** la interfaz se muestra en español

#### Scenario: Cambio de idioma
- **WHEN** el usuario elige «English» en el selector
- **THEN** los textos, incluidos los créditos, pasan a inglés, el atributo `lang` del documento cambia a `en` y la elección se conserva al recargar

### Requirement: Traducciones completas
Los archivos `es.json` y `en.json` SHALL tener exactamente las mismas claves.

#### Scenario: Clave sin traducir
- **WHEN** una clave existe en un idioma y falta en el otro
- **THEN** el test de i18n falla

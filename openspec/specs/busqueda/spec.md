# busqueda Specification

## Purpose

Búsqueda por nombre en todo Mi unidad y Compartido conmigo con un índice que se construye, se actualiza y se guarda (cifrado con K_local) solo en el navegador, con sugerencias accesibles, filtros de tipo, propietario, fecha y ubicación, y sin que la consulta ni los nombres lleguen nunca al servidor.

## Requirements

### Requirement: Índice de nombres en el navegador
La web SHALL buscar por nombre en todo Mi unidad y Compartido conmigo con un índice construido en el navegador a partir de los nombres ya descifrados. Ningún nombre ni consulta MUST llegar al servidor: la API no recibe consultas y la página de resultados guarda la consulta y los filtros en el estado del historial, nunca en la URL (ni query ni fragmento).

#### Scenario: Buscar sin que el servidor lo sepa
- **WHEN** alicia busca «canción» y abre la página de resultados
- **THEN** ve sus resultados y ninguna petición al servidor contiene la consulta

### Requirement: Sin peticiones por resultado
Mostrar resultados o sugerencias MUST NOT generar peticiones por resultado (metadatos, versiones, miniaturas), que dirían al servidor qué elementos coinciden. El tamaño SHALL estimarse desde `cipher_bytes`; el exacto se pide al seleccionar o abrir.

#### Scenario: Página de resultados
- **WHEN** alicia abre la página de resultados de «an»
- **THEN** no se hace ninguna petición `/api/nodes/:id/versions` ni de derivados, tampoco en cuadrícula

### Requirement: Coincidencias insensibles a mayúsculas y acentos
La búsqueda SHALL comparar sin mayúsculas ni acentos, aceptar coincidencias parciales y exigir que aparezcan todas las palabras de la consulta. Los resultados MUST ordenarse por relevancia (empieza por la palabra, empieza una palabra, la contiene) y después por fecha, y mostrar el tramo coincidente resaltado y la ruta de la carpeta.

#### Scenario: Parcial y con acento
- **WHEN** alicia escribe «CANCION» o «común»
- **THEN** aparecen «Canción de cuna.txt» y «cancionero.txt», o «plan común.txt» con su ruta «Compartido conmigo › Proyecto común»

### Requirement: Índice incremental
El índice SHALL actualizarse con cada sincronización comparando una huella (SHA-256) del sobre del nombre y de su camino de claves (sobre de la NK, padre, epoch, origen propio o grant, y el grant en sus raíces): solo se descifra lo nuevo, renombrado, rotado o movido; lo que desaparece MUST salir del índice. El índice solo encuentra candidatos: lo que se muestra MUST descifrarse por el camino de claves del store, y si no coincide se corrige o se descarta.

#### Scenario: Rotación de claves
- **WHEN** el dueño rota las claves de una carpeta compartida
- **THEN** el índice vuelve a descifrar sus nombres con el sobre nuevo y sigue encontrándolos

#### Scenario: Nodo movido por el servidor a un árbol ajeno
- **WHEN** tras recargar, el servidor sirve un nodo propio con el mismo `enc_meta` dentro de un grant ajeno
- **THEN** el nombre guardado no se reutiliza: se vuelve a descifrar por el store, que lo rechaza, y no aparece

#### Scenario: Revocación
- **WHEN** a beto le quitan el acceso a una carpeta
- **THEN** sus nombres dejan de aparecer en la búsqueda de beto

### Requirement: Filtros
La página de resultados SHALL ofrecer filtros de tipo (carpeta, documento, hoja de cálculo, presentación, PDF, imagen, vídeo, audio, comprimido, código, texto, otros; por extensión del nombre y por el mime de `enc_vmeta` si ya se descifró), propietario (yo, otras personas), fecha de modificación (hoy, últimos 7 días, últimos 30 días, este año, rango) y ubicación (Mi unidad y Compartido conmigo, Mi unidad, Compartido conmigo, Papelera). La papelera MUST quedar excluida salvo que se elija.

#### Scenario: Filtrar por tipo y propietario
- **WHEN** alicia busca «an» y elige el tipo PDF
- **THEN** solo ve «Informe año 2026.pdf»; con «Otras personas» solo ve lo que le compartió beto

#### Scenario: Papelera aparte (ver «Papelera en los resultados»)
- **WHEN** alicia manda un resultado a la papelera
- **THEN** desaparece de los resultados y vuelve a verse al elegir la ubicación «Papelera»

### Requirement: Papelera en los resultados
Con la ubicación «Papelera», los resultados SHALL listar solo lo propio puesto en la papelera él mismo (no lo que está dentro de una carpeta en la papelera), y solo eso MUST ofrecer restaurar o eliminar definitivamente.

#### Scenario: Carpeta en la papelera
- **WHEN** alicia tira a la papelera una carpeta con archivos y busca en «Papelera»
- **THEN** ve la carpeta, no sus archivos

### Requirement: Sugerencias accesibles
El buscador SHALL sugerir resultados mientras se escribe con el patrón combobox (lista con `aria-activedescendant`), manejable con ↑/↓, Intro y Esc, y con una opción final para ver todos los resultados. Abrir una carpeta MUST navegar a ella; abrir un archivo MUST llevar a su carpeta con el archivo seleccionado y en vista previa.

#### Scenario: Teclado
- **WHEN** alicia pulsa `/`, escribe «proyecto com», pulsa ↓ e Intro
- **THEN** entra en la carpeta «Proyecto común»

### Requirement: Rendimiento
Con 200 000 nodos la búsqueda MUST NOT bloquear la interfaz: recorre el índice por trozos y cede el hilo entre ellos, y una búsqueda nueva cancela la anterior. El descifrado de nombres MUST ir por lotes en el worker y ceder el hilo entre lotes. La medición SHALL estar documentada y automatizada en un navegador real.

#### Scenario: 200k nombres
- **WHEN** se busca en un índice de 200 000 nombres
- **THEN** ningún trozo sin ceder el hilo supera el umbral de la prueba y los resultados son correctos

### Requirement: Índice guardado cifrado
El índice MAY guardarse en IndexedDB solo cifrado con K_local, ligado a la cuenta y al uso, y solo si al entrar se marcó «Recordar este dispositivo»; si no, vive en memoria y lo guardado de esa cuenta MUST borrarse al cerrar sesión. Nunca MUST guardarse en claro, y al terminar la sesión MUST vaciarse de la memoria. Solo un sobre que no abre (otra MK, datos dañados) MUST borrarse; un fallo pasajero no. Ajustes SHALL ofrecer borrar los datos locales del dispositivo.

#### Scenario: Equipo compartido
- **WHEN** alicia entra sin «Recordar este dispositivo» y cierra sesión
- **THEN** no queda nada suyo en `fd-local`

#### Scenario: Recargar
- **WHEN** alicia, en un dispositivo recordado, recarga la página
- **THEN** el índice se carga del sobre local y solo se descifran los nombres que cambiaron

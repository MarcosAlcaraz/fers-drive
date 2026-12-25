# sesiones Specification

## Purpose

Sesiones del navegador: cookie segura con token guardado como hash, etapas y caducidad, desbloqueo en recarga sin contraseña, protección CSRF, límite de intentos, Turnstile opcional y cabeceras de seguridad con CSP estricta.

## Requirements

### Requirement: Sesiones con cookie segura
La sesión SHALL identificarse con un token aleatorio de 256 bits en una cookie `HttpOnly; SameSite=Strict; Path=/` (y `Secure` salvo `FD_COOKIE_SECURE=false` en desarrollo), y el servidor MUST guardar solo su SHA-256. Las sesiones `full` MUST caducar tras 12 h de inactividad o 30 días con «recordar dispositivo», y en todo caso 90 días después de crearse aunque haya actividad (configurables), y las `pending_totp` a los 5 minutos. Las sesiones caducadas MUST borrarse periódicamente.

#### Scenario: Inactividad
- **WHEN** una sesión sin «recordar» pasa más de 12 h sin peticiones
- **THEN** cualquier petición autenticada responde 401

#### Scenario: Actividad
- **WHEN** el usuario hace una petición cada 11 h
- **THEN** la sesión sigue vigente

#### Scenario: Caducidad absoluta
- **WHEN** una sesión con actividad continua llega a la caducidad absoluta desde su creación
- **THEN** cualquier petición autenticada responde 401

#### Scenario: Usuario deshabilitado
- **WHEN** el admin deshabilita a un usuario con sesión abierta
- **THEN** su siguiente petición responde 401 y el login con credenciales correctas responde `account_disabled`

#### Scenario: Etapa pendiente de TOTP
- **WHEN** una sesión `pending_totp` pide `/api/me`, `/api/me/keys` o `/api/session/unlock`
- **THEN** recibe 401

### Requirement: Desbloqueo en recarga
`POST /api/session/unlock` SHALL devolver el `sessionSecret` de 32 B solo a una sesión `full`. La web MUST guardar la MK y las sk en IndexedDB con doble envoltura (`deviceKey` AES-GCM no extraíble y `sessionSecret`) y, al recargar, recuperarlas sin pedir la contraseña. Ante un 401 MUST borrar el registro del dispositivo y las claves del worker.

#### Scenario: Recarga
- **WHEN** el usuario recarga la página con la sesión vigente
- **THEN** ve «Mi unidad» descifrada sin escribir la contraseña

#### Scenario: Cerrar sesión en todos los dispositivos
- **WHEN** el usuario cierra sesión en todos los dispositivos
- **THEN** las demás pestañas y dispositivos reciben 401 al recargar, vuelven al login y su IndexedDB queda vacío

#### Scenario: Claves públicas sustituidas
- **WHEN** el servidor devuelve una `pk_enc` distinta de la que corresponde a la sk desenvuelta
- **THEN** el worker rechaza la identidad con `identity_mismatch`

### Requirement: Protección CSRF
Toda petición `POST`, `PUT`, `PATCH` o `DELETE` a `/api/*` MUST llevar la cabecera `x-fd-csrf: 1` y MUST rechazarse con 403 `csrf` si falta o si `Sec-Fetch-Site` indica otro sitio.

#### Scenario: Formulario de otro sitio
- **WHEN** una petición que cambia estado llega sin la cabecera o con `Sec-Fetch-Site: cross-site`
- **THEN** el servidor responde 403 sin ejecutarla

### Requirement: Límite de intentos
El servidor SHALL limitar por IP, por usuario+IP y por nombre de usuario los intentos de prelogin, login, TOTP, recuperación, enlaces y reautenticación, contando igual usuarios inexistentes, y MUST responder 429 con `Retry-After`. Los contadores por usuario MUST contar solo credenciales fallidas, después del límite por IP y de Turnstile.

#### Scenario: Fuerza bruta contra un usuario
- **WHEN** se supera el número de intentos de login para un usuario desde varias IP
- **THEN** los siguientes intentos responden 429 aunque el usuario no exista

#### Scenario: Turnstile fallido
- **WHEN** alguien envía muchos logins de otro usuario sin superar Turnstile
- **THEN** esos intentos no cuentan contra el usuario y su login sigue disponible

### Requirement: IP del cliente y memoria del limitador
La IP de una cabecera configurada (`FD_CLIENT_IP_HEADER`) MUST usarse solo si la petición llega de un proxy de confianza y las IPv6 SHALL agruparse por /64 (y además por /48, D-033). La memoria del limitador MUST estar acotada por regla; una regla llena MUST no rechazar claves nuevas salvo que todas sus claves estén bloqueadas (ver «Limitador sin bloqueo global» en `endurecimiento-red`).

#### Scenario: Cabecera de IP falsificada
- **WHEN** una petición que no llega de un proxy de confianza trae `cf-connecting-ip` con otra IP
- **THEN** se cuenta contra la IP real de la conexión

#### Scenario: Tabla por IP llena
- **WHEN** 20 000 /64 distintos de un mismo /48 consumen intentos de login
- **THEN** una IP nueva fuera de ese /48 sigue pudiendo intentarlo, y un /64 nuevo del /48 recibe 429

#### Scenario: Limitador lleno
- **WHEN** la tabla de una regla por víctima está llena y el contador de la víctima tiene más intentos que las claves del atacante
- **THEN** una clave nueva entra expulsando una del atacante y el contador de la víctima se conserva

### Requirement: Turnstile opcional
Si `FD_TURNSTILE_SITE_KEY` y `FD_TURNSTILE_SECRET` están configurados, el servidor SHALL exigir un token de Turnstile válido en login, recuperación, registro y configuración, validándolo contra Cloudflare con timeout y fallando cerrado; si no están configurados, no se exige. El widget MUST cargarse en un documento propio, con una CSP que solo admite Cloudflare, dentro de un iframe con sandbox, y MUST funcionar sin violaciones de CSP ni recursos bloqueados.

#### Scenario: Widget real
- **WHEN** se abre el login con las claves de prueba públicas de Cloudflare
- **THEN** el iframe entrega el token, el servidor lo valida y la consola no informa de errores de CSP

#### Scenario: Cloudflare no responde
- **WHEN** la validación de Turnstile agota el tiempo
- **THEN** la petición se rechaza con `turnstile_failed`

#### Scenario: Instalación sin Cloudflare
- **WHEN** las variables de Turnstile no están definidas
- **THEN** el login funciona sin captcha y la CSP no permite iframes

### Requirement: Cabeceras de seguridad
Todas las respuestas SHALL incluir la CSP estricta de `docs/criptografia.md` §5 con Trusted Types, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `frame-ancestors 'none'` y `X-Frame-Options: DENY`, y `Strict-Transport-Security` si `FD_HSTS_MAX_AGE` > 0. La web MUST funcionar sin violaciones de CSP.

#### Scenario: Flujos completos bajo CSP
- **WHEN** se recorren en Chromium el alta del admin, el registro, la recarga, el cambio de contraseña, la recuperación y el login
- **THEN** la consola no informa de ninguna violación de CSP ni de Trusted Types

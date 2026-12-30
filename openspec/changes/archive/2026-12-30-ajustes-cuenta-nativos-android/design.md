## Contexto

La web y el explorador nativo comparten la cookie de sesión del perfil de la cuenta. `POST /api/auth/password` sustituye la clave de acceso y la MK envuelta de forma atómica, conserva esta sesión y su `sessionSecret`, y cierra las demás. La MK no cambia.

## Decisiones

**Sesión y web de debajo.** Tras cambiar la contraseña siguen valiendo la sesión, las claves de `KeyVault` y las que la web guarda en el dispositivo: no hay que entrar de nuevo ni entregar claves otra vez. Solo se instala en el perfil la cookie de dispositivo conocido que renueva el servidor, si la sesión del perfil sigue siendo la misma; cualquier otra cookie de la respuesta se ignora. Al activar o desactivar los dos pasos, o leer el aviso de intentos fallidos, la web se recarga para no enseñar lo de antes, salvo que se esté viendo o esté subiendo algo. Al cerrar sesión en todos los dispositivos se borran cookie y claves, y la web se recarga: comprueba la sesión, borra lo suyo y pide entrar.

**La contraseña actual se comprueba en el teléfono.** Se deriva y tiene que abrir la MK, y la MK la identidad; si el teléfono tiene claves guardadas, la MK ha de ser la misma. Una contraseña equivocada no se envía ni gasta intentos.

**Cambio de contraseña sin respuesta.** Antes de enviar se comprueba que lo nuevo abre la MK, y se anota en disco un cambio en duda: las sales vieja y nueva, que son públicas, y la hora. Después de enviar, sea cual sea la respuesta, se leen las claves de la cuenta:

- la sal nueva: se aplicó;
- la vieja, tras un rechazo claro sin envíos en duda: no se aplicó;
- la vieja, con algún envío sin respuesta: se repite **el mismo envío**, hasta tres veces. En cualquier orden en que lleguen, el resultado es la contraseña nueva;
- otra: alguien la cambió desde otro sitio.

Si no se puede saber, la app dice que se conserven las dos contraseñas y ofrece comprobar. La nota sobrevive al cierre de la app y de la sesión: al volver a abrir se resuelve sola, y la pantalla de inicio de sesión recuerda probar las dos. Hasta dos minutos después del último envío no se afirma que quedó la vieja, porque podría estar en camino. En ningún caso hay un estado intermedio: la cuenta se abre con una de las dos.

**Clave de recuperación.** Nada se envía hasta confirmar un grupo. El servidor no dice qué clave tiene, así que solo una respuesta afirmativa quita la duda: se repite el mismo envío y, si no llega respuesta, se conservan las dos y queda un aviso hasta guardar otra. Salir, bloquear o perder la sesión descarta la clave que estaba a la vista, y se dice; la anterior sigue valiendo.

**Verificación en dos pasos.** El `uri` del servidor se abre en otra app, así que solo se acepta `otpauth://totp/` con el mismo secreto que se enseña. Una respuesta perdida se resuelve mirando la cuenta; un rechazo claro no, porque otra sesión podría haberla activado con otro secreto.

**Cerrar sesiones.** Se vuelve a leer la lista antes y después: cuenta lo que diga, no la respuesta. «En todos los dispositivos» solo se da por hecho si el servidor deja de aceptar esta sesión.

**Dos pantallas de ajustes.** La de la cuenta se abre desde el menú lateral y trata de una cuenta en su servidor. La de la app se abre desde el selector de cuentas y vale para todas: bloqueo, capturas, explorador, idioma, tema, WebView, actualizaciones y créditos. Cada una enlaza la otra. Idioma y tema no son de la cuenta: la web los guarda por navegador y conserva su selector. Los datos locales y las referencias de claves sí son de una cuenta.

**Secretos.** Las contraseñas viven en la composición (nunca en el estado guardado) y se vacían al terminar; lo derivado se borra al acabar, y lo que esté a medias, al salir, bloquear, cambiar de cuenta o perder la sesión. Lo que ya se está enviando termina y se comprueba, pero no se repite. Toda la pantalla impide capturas.

## Alternativas descartadas

- Preguntar al usuario con qué contraseña entra tras un corte: la cuenta puede decirlo.
- Generar otra sal en cada reintento: un envío atrasado podría dejar otra distinta de la comprobada.
- Mostrar el cambio de contraseña sin medidor: aceptaría contraseñas que la web rechaza. En esos teléfonos se abre la web.

## Límites

- Si se pierde la respuesta del cambio, no llega la cookie de dispositivo conocido: el siguiente inicio de sesión cuenta como dispositivo nuevo para el límite de intentos.
- Las contraseñas pasan por cadenas de Java, que no se pueden borrar de la memoria.
- Los datos locales de la web solo se borran si su página está viva, como lo está al ver la cuenta.

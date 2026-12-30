## Contexto

La web y el explorador nativo comparten la cookie de sesión del perfil de la cuenta. `POST /api/auth/password` sustituye la clave de acceso y la MK envuelta de forma atómica, conserva esta sesión y su `sessionSecret`, y cierra las demás. La MK no cambia.

## Decisiones

**Sesión y web de debajo.** Tras cambiar la contraseña siguen valiendo la sesión, las claves de `KeyVault` y las que la web guarda en el dispositivo: no hay que entrar de nuevo ni entregar claves otra vez. Solo se instala en el perfil la cookie de dispositivo conocido que renueva el servidor, si la sesión del perfil sigue siendo la misma; cualquier otra cookie de la respuesta se ignora. Al activar o desactivar los dos pasos, o leer el aviso de intentos fallidos, la web se recarga para no enseñar lo de antes, salvo que se esté viendo o esté subiendo algo. Al terminar la sesión se borran la cookie y las claves de la app, y las que guardó la web (`fd-device`) desde una página vacía de la propia app en el mismo origen: no depende de que el servidor responda ni de su código. Después se abre la web, que pide entrar. Todo esto se ata a la sesión que empezó la operación y no cambia de pantalla si se está viendo otra cosa.

**La contraseña actual se comprueba en el teléfono.** Se deriva y tiene que abrir la MK, y la MK la identidad; si el teléfono tiene claves guardadas, la MK ha de ser la misma. Una contraseña equivocada no se envía ni gasta intentos.

**Cambio de contraseña sin respuesta.** Antes de enviar se comprueba que lo nuevo abre la MK, y se anota en disco un cambio en duda: las sales vieja y nueva, que son públicas. Si la nota no queda escrita, no se envía; si al arrancar hay una nota ilegible, se avisa de que no se sabe qué quedó a medias. Después de enviar, sea cual sea la respuesta, se leen las claves de la cuenta:

- la sal nueva: se aplicó;
- la vieja, tras un rechazo claro sin envíos en duda: no se aplicó;
- la vieja, con algún envío sin respuesta: se repite **el mismo envío**, hasta tres veces. En cualquier orden en que lleguen, el resultado es la contraseña nueva;
- otra: alguien la cambió desde otro sitio;
- no se pueden leer: sigue en duda, aunque la respuesta fuera «sí».

Si no se puede saber, la app dice que se conserven las dos contraseñas y ofrece comprobar. La nota sobrevive al cierre de la app y de la sesión: al volver a abrir se comprueba sola, y la pantalla de inicio de sesión recuerda probar las dos. Leer la sal vieja solo dice cuál vale ahora: el envío podría llegar más tarde, y el tiempo no lo descarta. La duda se quita al leer la nueva, al comprobar un cambio posterior (el atrasado exige la contraseña anterior y ya no puede aplicarse) o cuando el usuario la da por resuelta. En ningún caso hay un estado intermedio: la cuenta se abre con una de las dos.

**Clave de recuperación.** Nada se envía hasta confirmar un grupo. El servidor no dice qué clave tiene, así que solo una respuesta afirmativa quita la duda: se repite el mismo envío y, si no llega respuesta, se conservan las dos y queda un aviso. Generar otra encima pide confirmación, y no se da por definitiva: la petición retenida podría sustituirla. Cambiar la contraseña lo zanja, porque esa petición lleva la anterior; la clave que se genere después sí es definitiva. Salir, bloquear o perder la sesión descarta la clave que estaba a la vista, y se dice; la anterior sigue valiendo.

**Verificación en dos pasos.** Del servidor solo se usa el secreto, si es base32 válido: la dirección `otpauth` la construye la app con los parámetros de `totp.ts`, también en la configuración del administrador. Solo una respuesta afirmativa a la activación la da por hecha. Sin ella, `/api/me` dice si está activada, pero no con qué secreto: se anota la duda y se pide comprobar que el código funciona, sin borrar la clave. Se resuelve desactivándola con un código que valga o, si no llegó a activarse, configurándola de nuevo.

**Cerrar sesiones.** Se vuelve a leer la lista antes y después: cuenta lo que diga, no la respuesta. «En todos los dispositivos» solo se da por hecho si el servidor dice que sí y deja de aceptar esta sesión. Si solo consta lo segundo, el teléfono queda limpio y se dice que de las demás no consta. Si no consta nada, se puede quitar la sesión solo de aquí.

**Dos pantallas de ajustes.** La de la cuenta se abre desde el menú lateral y trata de una cuenta en su servidor. La de la app se abre desde el selector de cuentas y vale para todas: bloqueo, capturas, explorador, idioma, tema, WebView, actualizaciones y créditos. Cada una enlaza la otra. Idioma y tema no son de la cuenta: la web los guarda por navegador y conserva su selector. Los datos locales y las referencias de claves sí son de una cuenta.

**Secretos.** Las contraseñas viven en la composición (nunca en el estado guardado) y se vacían al terminar; lo derivado se borra al acabar, y lo que esté a medias, al salir, bloquear, cambiar de cuenta o perder la sesión. Lo que ya se está enviando termina y se comprueba, pero no se repite. Toda la pantalla impide capturas desde antes de dibujarse. Lo que se copia lleva una marca y se borra al minuto o al salir, solo si sigue siendo lo que puso la app.

## Alternativas descartadas

- Preguntar al usuario con qué contraseña entra tras un corte: la cuenta puede decirlo.
- Generar otra sal en cada reintento: un envío atrasado podría dejar otra distinta de la comprobada.
- Mostrar el cambio de contraseña sin medidor: aceptaría contraseñas que la web rechaza. En esos teléfonos se abre la web.

## Límites

- Si se pierde la respuesta del cambio, no llega la cookie de dispositivo conocido: el siguiente inicio de sesión cuenta como dispositivo nuevo para el límite de intentos.
- Las contraseñas pasan por cadenas de Java, que no se pueden borrar de la memoria.
- Los datos locales de la web solo se borran si su página está cargada; si no, se avisa.
- Una petición de clave de recuperación retenida puede llegar después de generar otra y sustituirla. La web tiene el mismo límite; quitarlo exigiría que el servidor dijera qué clave tiene.
- Sin perfiles de WebView, las cuentas de un mismo servidor comparten sesión y almacenamiento: los datos locales, las referencias y las claves que guardó la web se borran solo si son del usuario de la cuenta. Un registro de claves que no se pueda atribuir, o cuyo borrado falle, se queda: está cifrado y sin su sesión no se abre.
- En segundo plano, Android no deja mirar el portapapeles: lo copiado se borra al volver a la app. Un gestor de portapapeles del teléfono puede haberlo guardado antes.

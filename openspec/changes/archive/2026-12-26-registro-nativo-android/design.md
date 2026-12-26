## Context

La fase 1b dejó un camino probado: la web pide la pantalla, la app habla con la API, instala la cookie y entrega la MK una vez. Aquí se añade lo que va antes de tener cuenta, donde además aparece la clave de recuperación.

## Decisions

- **Un solo camino.** `NativeLogin` gana pasos, no una copia: mismo vale (`HandoffTicket`), misma entrega, mismas claves guardadas (`KeyVault`) y mismas reglas: intento ligado al documento, deshacer solo la sesión propia, comprobar antes de cada cookie y `login.finish` con respuesta.
- **Un mensaje nuevo**, `account.open {mode, token?}`, anunciado con `native-account`. La web conserva el token del enlace para su formulario por si la app lo rechaza o el usuario lo prefiere.
- **Orden de la web**: nada se envía hasta confirmar la clave. Cerrar, recargar o cancelar antes no gasta el enlace ni crea nada. El admin confirma su TOTP antes del envío.
- **Se abre lo que guardó el servidor**: tras el envío la app pide las claves, las abre con la contraseña nueva y comprueba la identidad y que la MK es la suya.
- **La cuenta ya existe pero no se pudo abrir** (entrega fallida, bloqueo, recarga): se cierra la sesión y se abre el inicio de sesión con el usuario puesto y una explicación. El usuario tiene su contraseña y confirmó su clave, así que no queda una cuenta a medias.
- **Respuesta perdida**: se reintenta con el mismo material. Si el servidor dice que el enlace ya no vale, el envío anterior llegó: se pide iniciar sesión en vez de mostrar «enlace no válido».
- **Con la clave a la vista**, atrás no hace nada y no se puede saltar al formulario web, que generaría otra. «Empezar de nuevo» avisa de que esa clave no servirá. Un nombre ocupado o un aviso cambiado vuelven al formulario; la web se queda en un «Reintentar» que no puede funcionar.
- **Clave de recuperación**: solo en memoria, fuera del estado guardado y de `toString`. `FLAG_SECURE` durante toda la pantalla. No se puede seleccionar: se copia con un botón que la marca como sensible. El kit va por el selector de documentos; si el intento se anula mientras está abierto, el archivo vacío se borra.
- **Regla de contraseñas**: portarla o usar otra biblioteca daría notas distintas. La APK lleva zxcvbn-ts con los diccionarios de la web en un script generado, que corre en `JavaScriptSandbox`: proceso aislado, sin red ni DOM. Una prueba web comprueba que puntúa igual y que las versiones coinciden. `NativeLogin` vuelve a comprobar la nota antes de derivar. Si el WebView no lo admite, formulario web.
- **Enlace de alta**: se pega en «Añadir servidor». El token solo está en memoria y se carga una vez como fragmento, que no llega al servidor.
- **Cambio de contraseña: fase 4, con los ajustes.** Ocurre con la cuenta abierta y vive entre otras acciones de la misma página (TOTP, sesiones, clave nueva). Abrir una pantalla nativa desde ahí exigiría otro mensaje y volver a sincronizar claves y sesión con una web que ya las tiene, para una pieza que se rehará con los ajustes. No empeora nada: esa web ya tiene la MK. Mientras, funciona en la web.

## Amenazas

| Quién | Qué intenta | Resultado |
| --- | --- | --- |
| Web que pide `account.open` por su cuenta | Mostrar la pantalla sin motivo | Solo se ve la pantalla; no sale ninguna clave sin que el usuario la complete |
| Web o servidor que cambia el token | Alta con otra invitación | La cuenta se crea en ese mismo servidor, con claves del teléfono; no gana nada que no tuviera |
| Servidor manipulado | Quedarse con la contraseña o la clave de recuperación | No salen de la app. La MK sí se entrega a la web, como en 1b: riesgo ya aceptado hasta que no quede web con claves |
| Servidor que devuelve otras claves tras el alta | Suplantar la identidad | No cuadran con la MK propia: se cierra la sesión y se avisa |
| Otra app o quien mire la pantalla | Captura, Recientes, portapapeles, teclado | `FLAG_SECURE`, copia marcada como sensible, teclado sin aprendizaje. Un kit guardado es un archivo normal: lo dice su texto |
| Script del medidor | Filtrar la contraseña | Va en la APK firmada, en un proceso sin red; solo devuelve un número |
| Página nueva o cuenta cerrada a mitad | Terminar un alta para otro documento | El intento se anula; si el envío ya estaba en marcha, su sesión se cierra |

## Risks / Trade-offs

- Contraseña, clave mostrada y cuerpo del envío son cadenas de Java: no se pueden borrar de la memoria. Los buffers propios sí.
- Si el sistema mata la app con la clave a la vista, se pierde y hay que volver a abrir el enlace. Es lo correcto: nada se había creado.
- Un reinicio automático de la web tras actualizarse también anula el intento.
- El script del medidor añade unos 2,5 MB sin comprimir a la APK.
- Nada de esto se ha ejecutado en un teléfono: ver la lista de `docs/android.md`.

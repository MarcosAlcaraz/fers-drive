## Contexto

La web ya tiene estas funciones (`store.ts`, `ShareDialog.tsx`, `LinkSections.tsx`) y el servidor, sus rutas. Aquí se portan con las mismas reglas y textos. El servidor cuenta como atacante: puede mentir en la epoch, en la lista de destinatarios y en las claves públicas, o cortar la respuesta en cualquier punto.

## Decisiones

### Rotar

`rotateSubtree` (crypto) es la de la web byte a byte. `prepareRotation` comprueba el plan del servidor antes de cifrar nada:

- cada nodo del plan debe estar en su suelo de epoch, y el plan debe traer todo lo que este teléfono conoce bajo la raíz: así no se puede dejar un archivo con la clave vieja sin que se note;
- un permiso solo recibe la clave nueva si lo firmé yo, consta en mi llavero (o su firma y su persona fijada cuadran), no está revocado y la clave pública es la fijada. El resto se descarta y se dice a quién;
- lo que no se puede abrir bloquea la rotación. Seguir exige confirmarlo y afecta solo a los elementos que se enseñaron.

**La intención va antes.** Antes de quitar un acceso o mover, se anota en el llavero cifrado qué hay que rotar y a quién se excluye. Se borra, en la misma escritura que sube los suelos, cuando consta que se hizo. Un corte en cualquier paso deja la nota, y la siguiente sincronización, de este u otro dispositivo, la retoma. Si no se sabe si la rotación llegó, se conserva: como mucho se rota otra vez.

**Dos dispositivos.** El servidor rechaza con conflicto un plan atrasado; se sincroniza y se repite. El llavero se escribe con versión esperada y el cambio se vuelve a aplicar sobre lo que haya. Una nota solo se borra si nadie la amplió entretanto.

**Pendiente solo según el servidor.** Si el servidor dice que hay una rotación pendiente y el llavero no, no se rota sola: podría pedirse sin fin. Se avisa y la inicia el dueño en «Compartir».

### Cuándo se da por hecha

Con el árbol ya sincronizado y el plan pedido otra vez, tiene que estar todo lo que se mandó: padre, epoch, sobre y nombre de cada nodo; lo apartado, en la papelera; los sobres de las versiones; papel, sello y firma de cada permiso; las copias del dueño de enlaces y solicitudes; y nada de lo que se quitó. Es una petición más por rotación. Si algo no cuadra, la nota sigue y se repite.

### Dos dispositivos

El servidor guarda cada rotación en una transacción con la cuenta bloqueada, y solo si cubre exactamente los nodos, versiones, permisos, enlaces y solicitudes que hay, con sus epochs. Por eso un permiso borrado entre medias la rechaza por atrasada. No ve el llavero, que va cifrado: una revocación solo anotada la busca la app, justo antes de enviar y después. La que se anote más tarde tiene su propia rotación pendiente, que parte de la anterior.

### Lo ilegible

Lo que no abre se aparta, con lo que lleva dentro; lo que solo tiene ilegible el nombre se queda en su sitio con uno provisional. Las dos cosas se enseñan antes, una a una, y se acepta esa lista exacta.

### Marcas

- **Permisos de los que salí**: el llavero los olvida, como en la web; el teléfono no.
- **Sin espacio en disco**: se reintenta entre 5 segundos y 5 minutos, y no se escribe donde se perdería la protección. Rotar sí se puede: quitar un acceso no debe esperar, y su suelo va también en el llavero.
- **Revocaciones** (5000 como mucho en el llavero, igual que la web): el teléfono anota de qué carpeta y epoch era cada una de las suyas. Si la carpeta tiene claves posteriores, esa copia ya no abre y se puede olvidar; también si el usuario eliminó la carpeta para siempre desde este teléfono, no porque el servidor deje de enseñarla. La carpeta cuenta solo si es la anotada al crear el enlace o si la copia cifrada abre con ella. Las de otros dispositivos cuentan como que protegen.

### Entrada para otras pantallas

Quien cambie algo que puede quitar acceso (la papelera al restaurar) usa una sola función:

```kotlin
rotations.withAccessCheck(id, to, onPending) { /* envuelve con DriveTree.rewrap y manda la petición */ }
```

Se llama desde el hilo principal y dentro de `Changes.exclusive`. Completa lo pendiente, anota la rotación si el cambio quita acceso, hace el cambio y rota. `onPending` avisa de que el cambio está hecho y la rotación no: se retomará sola. La papelera no debe rotar por su cuenta ni tratar ese aviso como un fallo del cambio.

### Personas

Se confía en la primera clave que se ve (TOFU) y se fija al compartir. Una clave con la firma mala no se puede aceptar de ninguna forma. Si cambió, se enseñan la huella anterior y la nueva y hay que aceptarlo; lo aceptado queda atado a las dos huellas que se vieron, así que si el servidor o el llavero cambian entre medias, falla.

Cambiar el papel vuelve a firmar el sobre que guarda el servidor. La app comprueba antes su propia firma anterior sobre ese sobre; la web no lo hace (ver «Dudas»).

### Enlaces y solicitudes

La clave va tras `#` y nunca sale en una petición. Las direcciones y las contraseñas viven solo en memoria, en tipos cuyo texto no las enseña, y se olvidan al cerrar el diálogo o bloquear. Al copiar se marcan como sensibles. Argon2id corre fuera del hilo del árbol. Cambiar la contraseña conserva la dirección. El origen de la dirección es el servidor que añadió el usuario, no lo que diga una respuesta.

Revocar un enlace rota las claves. Borrar una solicitud acepta antes lo recibido; si el servidor dice que aún queda algo, no se da por borrada. Lo revocado queda anotado y no vuelve a recibir claves aunque el servidor lo traiga.

Lo recibido se acepta solo tras sincronizar, como en la web, si la solicitud es de esta cuenta y abre con su clave.

### Interfaz

Un diálogo a pantalla completa que vive con el explorador: sobrevive a girar y se cierra al bloquear o cambiar de cuenta. Cerrarlo no corta la operación en curso; si acaba mal, se avisa fuera. Lo irreversible pide confirmación. Los campos con contraseñas no van al estado que guarda Android.

## Riesgos y límites

- El servidor puede negarse a rotar o esconder que alguien subió algo nuevo. La app lo sabe solo de lo que conoce.
- El servidor puede ocultar o perder datos después de confirmar, o enseñar a cada dispositivo una cosa. No se puede cerrar sin un protocolo nuevo.
- El sobre de un enlace para quien lo abre, y las versiones de lo apartado, no los devuelve ninguna petición de la rotación: no se comprueban. Un enlace mal guardado deja de abrir; no da acceso de más.
- Un cambio de papel o de nombre entre el plan y el envío no lo detecta la transacción del servidor. Gana la rotación en el nombre; un papel que no cuadre con su firma se pierde en la siguiente, con aviso.
- Un plan de más de 32 MiB no cabe en el teléfono: se rechaza y se hace en la web.
- Lo que alguien descargó o vio antes de quitarle el acceso no se recupera.
- Sin teléfono ni emulador: la interfaz queda en la lista manual de `docs/android.md`.

## Dudas para la revisión de seguridad

- La web no mira los suelos de los descendientes del plan ni su firma anterior al cambiar el papel. No se toca aquí; convendría llevarlo a la web.
- La web tampoco enseña los nombres que sustituye, renueva el permiso de quien solo tenga cambiada la clave de firma, y olvida la revocación más antigua al pasar de 5000.

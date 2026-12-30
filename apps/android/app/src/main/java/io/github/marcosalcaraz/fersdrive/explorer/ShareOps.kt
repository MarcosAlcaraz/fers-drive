package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.BoxKeyPair
import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.Grant
import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.KEY_BYTES
import io.github.marcosalcaraz.fersdrive.crypto.KdfParams
import io.github.marcosalcaraz.fersdrive.crypto.LinkOwnerCopy
import io.github.marcosalcaraz.fersdrive.crypto.RequestFragment
import io.github.marcosalcaraz.fersdrive.crypto.RotationNode
import io.github.marcosalcaraz.fersdrive.crypto.RotationVersion
import io.github.marcosalcaraz.fersdrive.crypto.decryptRequestTitle
import io.github.marcosalcaraz.fersdrive.crypto.deriveLinkKeys
import io.github.marcosalcaraz.fersdrive.crypto.encodeFragment
import io.github.marcosalcaraz.fersdrive.crypto.encryptRequestTitle
import io.github.marcosalcaraz.fersdrive.crypto.memzero
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.crypto.rekeySealedFile
import io.github.marcosalcaraz.fersdrive.crypto.requestAuth
import io.github.marcosalcaraz.fersdrive.crypto.requestFragmentSecret
import io.github.marcosalcaraz.fersdrive.crypto.sealNodeKeyForUser
import io.github.marcosalcaraz.fersdrive.crypto.signGrant
import io.github.marcosalcaraz.fersdrive.crypto.signPublicKeyFromSeed
import io.github.marcosalcaraz.fersdrive.crypto.unwrapLinkOwnerCopy
import io.github.marcosalcaraz.fersdrive.crypto.unwrapRequestOwnerKey
import io.github.marcosalcaraz.fersdrive.crypto.verifyGrant
import io.github.marcosalcaraz.fersdrive.crypto.wrapLinkNodeKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapLinkOwnerCopy
import io.github.marcosalcaraz.fersdrive.crypto.wrapRequestOwnerKey
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant

/** Una dirección con la clave en su fragmento, o una contraseña: nunca se escribe sola en un registro. */
class Secret(val value: String) {
    override fun toString() = "Secret"
}

/** Lo que se pide de una solicitud nueva. */
class RequestOptions(val title: String, val askName: Boolean, val expiresAt: Instant, val maxFiles: Long, val maxBytes: Long)

/**
 * Compartir con personas, enlaces públicos y solicitudes de archivos, como en `apps/web/src/drive/store.ts`.
 * Quien pierde el acceso queda anotado en el llavero antes de quitárselo, y quien lo gana, antes de dárselo:
 * lo que se corte lo termina una rotación. Desde el hilo principal y con el turno de los cambios
 * (`Changes.exclusive`). [origin] es el del servidor que añadió el usuario, no lo que diga una respuesta.
 */
internal class ShareOps(private val link: DriveLink, private val keyring: Keyring, private val rotations: Rotations, private val origin: String) {
    private suspend fun <T> work(block: DriveTree.() -> T): T = withContext(link.work) { link.tree.block() }
    private suspend fun <T> io(block: () -> T): T = withContext(link.io) { block() }

    /** Lo último del servidor, y [id] sin rotaciones por terminar. */
    private suspend fun ready(id: Id) {
        link.freshen(force = true)
        rotations.ensureWritable(id)
        work { assertSharable(id) }
    }

    /**
     * Crea algo que da acceso, con su permiso [id] ya en el llavero. Si el servidor lo rechaza se olvida; si no
     * se sabe si llegó, [landed] lo mira, y ante la duda se queda anotado: como mucho se rotará de más.
     */
    private suspend fun <T> giving(id: Id, send: suspend () -> T, landed: suspend () -> T?): T = try {
        send()
    } catch (e: Exception) {
        if (uncertain(e)) {
            try {
                landed()
            } catch (again: Exception) {
                link.errorOf(again)
                null
            } ?: throw e
        } else {
            // También si se cierra: el rechazo ya consta.
            withContext(NonCancellable) {
                try {
                    keyring.update { grants -= id }
                } catch (again: Exception) {
                    link.errorOf(again)
                }
            }
            throw e
        }
    }

    /** Quién llega a algo propio y por dónde, como lo dice el servidor y comprobado con el llavero. */
    suspend fun access(id: Id, folder: Boolean): SharedWith {
        val shares = io { link.api.shares(id) }
        val links = io { link.api.links(id) }
        val requests = if (folder) io { link.api.requests() }.filter { it.folder == id } else emptyList()
        if (shares.direct.any { it.node != id } || links.any { it.node != id }) throw LoginError("bad_response")
        val titles = requests.map { RequestUi(it, titleOf(it)) }
        return work {
            SharedWith(
                shares.direct.map { PersonUi(it, floors.check(it.grantee)) }, shares.inherited, links, titles,
                received().count { it.parent == id }, shares.rotationPending || id in floors.intents,
            )
        }
    }

    // --- Personas --------------------------------------------------------------------------

    /** Las claves que presenta el servidor, sin fiarse aún de ellas. */
    suspend fun lookup(username: String): Pair<Owner, Identified> {
        val who = try {
            io { link.api.lookup(username) }
        } catch (e: LoginError) {
            throw if (e.code == "not_found") LoginError("user_not_found", status = e.status) else e
        }
        // Otra persona que la que se escribió.
        if (who.username != username || who.id == work { userId }) throw LoginError("bad_response")
        link.freshen()
        return who to work { floors.check(who) }
    }

    /**
     * Comparte [id] con [who], tal como se enseñó. [replacing]: la huella que se avisó que se sustituía y el
     * usuario aceptó cambiar. Unas claves mal firmadas no se aceptan nunca.
     */
    suspend fun share(id: Id, who: Owner, role: GrantRole, verified: Boolean, replacing: String?) {
        ready(id)
        if (!work { floors.check(who) }.valid) throw TreeError("contact_key_changed")
        val grantId = Id.random()
        keyring.update {
            accept(who, verified, replacing)
            grants[grantId] = KeyringPrefs.GrantRecord(id, who.id.toString())
        }
        giving(grantId, {
            val (grant, signature) = work {
                assertSharable(id)
                // Se sella con lo que hay fijado ahora, no con lo que se miró antes.
                if (floors.check(who).trust != Trust.PINNED) throw TreeError("contact_key_changed")
                useKey(id) { nk, n ->
                    useAccount { _, seed ->
                        val g = Grant(grantId, id, who.id, role, n.epoch, who.keyVersion, sealNodeKeyForUser(who.pkEnc, id, n.epoch, nk))
                        g to signGrant(seed, g, who.pkEnc)
                    }
                }
            }
            try {
                io { link.api.share(grant, signature) }
            } catch (e: LoginError) {
                throw if (e.code == "conflict") LoginError("already_shared", status = e.status) else e
            }
            Unit
        }) { if (io { link.api.shares(id) }.direct.any { it.id == grantId }) Unit else null }
        settle()
    }

    /**
     * Cambia el rol: firma nueva sobre el mismo sobre. El sobre lo da el servidor, así que antes se comprueba
     * que lo firmé yo con el rol de ahora: si no, firmaría para esa persona una clave que eligió otro.
     */
    suspend fun changeRole(share: OutShare, role: GrantRole) {
        ready(share.node)
        val signed = io { link.api.rotationPlan(share.node) }.shares.firstOrNull { it.id == share.id } ?: throw LoginError("not_found")
        val (grant, signature) = work {
            assertSharable(share.node)
            val who = signed.grantee
            val old = signed.grant
            if (floors.check(who).trust != Trust.PINNED) throw TreeError("contact_key_changed")
            if (old.nodeId != share.node || old.granteeId != share.grant.granteeId || share.id.toString() in floors.prefs.gone) throw LoginError("bad_response")
            if (old.epoch != node(share.node)!!.epoch) throw TreeError("stale_key")
            useAccount { _, seed ->
                if (signed.signature == null || !verifyGrant(signPublicKeyFromSeed(seed), old, who.pkEnc, signed.signature)) throw TreeError("grant_unverified")
                val g = Grant(old.grantId, old.nodeId, old.granteeId, role, old.epoch, old.granteeKeyVersion, old.sealed)
                g to signGrant(seed, g, who.pkEnc)
            }
        }
        io { link.api.changeRole(grant, signature) }
    }

    /** Quita el acceso y cambia las claves, siempre, diga lo que diga el servidor de si hace falta. */
    suspend fun removeShare(share: OutShare): Rotated = revoke(share.node, share.id, proof = null) { link.api.removeShare(share.id) }

    /**
     * [proof], solo en lo que no puede volver a usarse nunca: ¿consta que era de esa carpeta y de su epoch de
     * ahora? La carpeta la dice el servidor, y con otra la revocación parecería gastada antes de tiempo.
     */
    private suspend fun revoke(node: Id, id: Id, proof: (DriveTree.() -> Boolean)?, send: () -> Unit): Rotated {
        link.freshen(force = true)
        // Mío seguro: la intención se queda anotada hasta que se cumpla.
        work { if (node(node)?.let { !it.foreign && it.parent != null } != true) throw TreeError("forbidden") }
        val spent = work { spentGone() }
        val known = proof != null && work(proof)
        keyring.update {
            intend(node, "revoke", id)
            if (proof != null) addGone(id, spent)
        }
        try {
            io(send)
        } catch (e: LoginError) {
            // Ya no estaba: se rota igual.
            if (e.status != 404) throw e
        }
        return rotations.rotate(node).also {
            if (!known) return@also
            // Con la carpeta ya rotada su copia no abre. Si se cortó antes, la revocación cuenta como que protege.
            work { floors.removed(id, node, node(node)!!.epoch - 1) }
            link.saveFloors()
        }
    }

    /** Las revocaciones que ya no protegen nada. Se mira ahora: la lista se usa fuera del hilo del árbol. */
    private fun DriveTree.spentGone(): (String) -> Boolean = floors.prefs.gone.filterTo(HashSet()) { floors.spent(it) }::contains

    /** Dejo de tener acceso a algo recibido. No rota: ya tenía sus claves. */
    suspend fun leave(root: Id) {
        val grant = work { if (node(root)?.foreign == true) shared.firstOrNull { it.node == root } else null } ?: throw LoginError("not_found")
        try {
            io { link.api.removeShare(grant.id) }
        } catch (e: LoginError) {
            if (e.status != 404) throw e
        }
        work { floors.keepGrant(grant.id) }
        link.saveFloors()
        // Sin guardarla aquí, el llavero es lo único que la recuerda.
        if (work { floors.exposed(listOf(grant.id)) }) return link.resync(shared = true)
        try {
            keyring.update { grantEpochs -= grant.id }
        } catch (e: Exception) {
            // Solo ocupa sitio.
            if (link.errorOf(e).status == 401) throw e
        }
        link.resync(shared = true)
    }

    /** Acepta las claves de quien comparte conmigo, tal como se enseñaron. */
    suspend fun acceptOwner(who: Owner, replacing: String?) {
        link.freshen(force = true)
        if (!work { floors.check(who) }.valid) throw TreeError("contact_key_changed")
        keyring.update { accept(who, verified = false, replacing) }
        link.resync(shared = true)
    }

    suspend fun setVerified(who: Owner, verified: Boolean) {
        link.freshen()
        keyring.update {
            val c = contacts[who.id.toString()]
            val shown = who.contact()
            if (c == null || c.pkSign != shown.pkSign || c.pkEnc != shown.pkEnc) throw TreeError("contact_key_changed")
            contacts[who.id.toString()] = c.copy(verified = verified)
        }
    }

    /** Lo hecho ya está hecho: si no se puede sincronizar, lo dice la lista. */
    private suspend fun settle() = try {
        link.resync()
    } catch (e: Exception) {
        if (link.errorOf(e).status == 401) throw e else Unit
    }

    // --- Enlaces ---------------------------------------------------------------------------

    private fun url(kind: Char, id: Id, fragment: String) = Secret("$origin/$kind/$id#$fragment")

    /**
     * Claves de un enlace para la NK de ahora, siempre de [secret], que borra quien llama. Argon2id va fuera
     * del hilo del árbol.
     */
    private suspend fun credentials(node: Id, id: Id, secret: ByteArray, password: Secret?): LinkCredentials {
        val kdf = if (password == null) null else KdfParams.new()
        val keys = io { deriveLinkKeys(secret, password?.value, kdf) }
        try {
            return work {
                assertSharable(node)
                useKey(node) { nk, n ->
                    useAccount { mk, _ ->
                        LinkCredentials(
                            n.epoch,
                            wrapLinkNodeKey(keys.kLink, nk, id, node),
                            wrapLinkOwnerCopy(mk, LinkOwnerCopy(secret, keys.kLink), id, node, n.epoch),
                            keys.linkAuth.copyOf(),
                            kdf,
                        )
                    }
                }
            }
        } finally {
            memzero(keys.kLink, keys.linkAuth)
        }
    }

    /** Crea un enlace de solo lectura y da su dirección. */
    suspend fun createLink(node: Id, password: Secret?, expiresAt: Instant?, maxDownloads: Long?): Pair<Id, Secret> {
        ready(node)
        val id = Id.random()
        keyring.update { grants[id] = KeyringPrefs.GrantRecord(node, "link:$id") }
        val secret = randomBytes(KEY_BYTES)
        try {
            giving(id, {
                val c = credentials(node, id, secret, password)
                io { link.api.createLink(node, id, c, expiresAt, maxDownloads) }
                Unit
            }) { if (io { link.api.links(node) }.any { it.id == id }) Unit else null }
            val url = url('s', id, encodeFragment(secret))
            settle()
            return id to url
        } finally {
            memzero(secret)
        }
    }

    /** El secreto de un enlace mío: no revocado aquí y de las claves vigentes. Quien lo recibe lo borra. */
    private fun DriveTree.linkSecret(l: OwnerLink): ByteArray {
        if (l.id.toString() in floors.prefs.gone) throw TreeError("forbidden")
        // Pasa por los suelos: una carpeta revertida no vale para comparar.
        return useKey(l.node) { _, n ->
            if (n.foreign || n.epoch != l.epoch) throw TreeError("stale_key")
            useAccount { mk, _ ->
                val copy = unwrapLinkOwnerCopy(mk, l.ownerCopy, l.id, l.node, n.epoch)
                memzero(copy.kLink)
                copy.linkSecret
            }
        }
    }

    suspend fun linkUrl(l: OwnerLink): Secret {
        link.freshen()
        return work {
            val secret = linkSecret(l)
            try {
                url('s', l.id, encodeFragment(secret))
            } finally {
                memzero(secret)
            }
        }
    }

    /** Lo que venga a null queda como estaba. La dirección no cambia. */
    suspend fun updateLink(l: OwnerLink, password: To<Secret?>?, expiresAt: To<Instant?>?, maxDownloads: To<Long?>?) {
        var credentials: LinkCredentials? = null
        if (password != null) {
            ready(l.node)
            val secret = work { linkSecret(l) }
            try {
                credentials = credentials(l.node, l.id, secret, password.value)
            } finally {
                memzero(secret)
            }
        } else if (expiresAt == null && maxDownloads == null) return
        io { link.api.updateLink(l.id, expiresAt, maxDownloads, credentials) }
    }

    /** Lo borra, no vuelve a usarse aunque el servidor lo traiga, y cambia las claves: quien tuvo la dirección las conocía. */
    suspend fun revokeLink(l: OwnerLink): Rotated = revoke(l.node, l.id, {
        floors.prefs.grants[l.id]?.node == l.node || proves { memzero(linkSecret(l)) }
    }) { link.api.removeLink(l.id) }

    /** La copia del dueño lleva en el AAD su carpeta y su epoch: si abre, son esas. */
    private inline fun proves(open: () -> Unit): Boolean = try {
        open()
        true
    } catch (_: TreeError) {
        false
    } catch (_: CryptoError) {
        false
    }

    // --- Solicitudes -----------------------------------------------------------------------

    /** La clave privada de una solicitud mía no borrada aquí, y de las claves vigentes de su carpeta. */
    private fun <T> DriveTree.requestKey(r: OwnerRequest, block: (BoxKeyPair) -> T): T {
        if (floors.isGone(r.id)) throw TreeError("forbidden")
        val pair = useKey(r.folder) { _, n ->
            if (n.foreign || !n.folder || n.epoch != r.epoch) throw TreeError("stale_key")
            useAccount { mk, _ -> unwrapRequestOwnerKey(mk, r.ownerKey, r.id, r.folder, n.epoch, r.pkReq) }
        }
        try {
            return block(pair)
        } finally {
            memzero(pair.secretKey)
        }
    }

    /** null si no se puede leer. */
    suspend fun titleOf(r: OwnerRequest): String? = work {
        try {
            requestKey(r) { pair ->
                val secret = requestFragmentSecret(pair.secretKey)
                try {
                    decryptRequestTitle(secret, r.id, r.encTitle)
                } finally {
                    memzero(secret)
                }
            }
        } catch (_: CryptoError) {
            null
        } catch (_: TreeError) {
            null
        }
    }

    suspend fun requestUrl(r: OwnerRequest): Secret {
        link.freshen()
        return work { requestKey(r) { pair -> requestUrl(r.id, pair) } }
    }

    private fun requestUrl(id: Id, pair: BoxKeyPair): Secret {
        val secret = requestFragmentSecret(pair.secretKey)
        try {
            return url('r', id, RequestFragment(pair.publicKey, secret).encode())
        } finally {
            memzero(secret)
        }
    }

    suspend fun createRequest(folder: Id, o: RequestOptions): Pair<Id, Secret> {
        ready(folder)
        val id = Id.random()
        val pair = BoxKeyPair.generate()
        try {
            val new = work {
                assertSharable(folder)
                useKey(folder) { _, n ->
                    if (!n.folder) throw TreeError("forbidden")
                    val secret = requestFragmentSecret(pair.secretKey)
                    try {
                        useAccount { mk, _ ->
                            NewRequest(
                                id, folder, n.epoch, pair.publicKey, wrapRequestOwnerKey(mk, pair.secretKey, id, folder, n.epoch),
                                encryptRequestTitle(secret, id, o.title), requestAuth(secret),
                            )
                        }
                    } finally {
                        memzero(secret)
                    }
                }
            }
            try {
                io { link.api.createRequest(new, o.askName, o.expiresAt, o.maxFiles, o.maxBytes) }
            } catch (e: Exception) {
                if (!uncertain(e) || io { link.api.requests() }.none { it.id == id }) throw e
            }
            return id to requestUrl(id, pair)
        } finally {
            memzero(pair.secretKey)
        }
    }

    suspend fun closeRequest(r: OwnerRequest) = io { link.api.closeRequest(r.id) }

    /**
     * La borra, pero antes acepta lo que falte: después ya no se podría abrir. Lo primero es reservar su sitio entre
     * lo borrado: si no cabe (`gone_full`), no se ha tocado nada, y si se corta, no vuelve a usarse aunque el servidor
     * la traiga. Solo se retira de ahí si consta que no se borró.
     */
    suspend fun deleteRequest(r: OwnerRequest) {
        link.freshen(force = true)
        val spent = work { spentGone() }
        val floors = work { floors }
        // Si ya constaba, quizá se borró: no se acepta nada con ella y decide el servidor.
        var fresh = false
        var sent = false
        try {
            floors.deleting += r.id
            keyring.update {
                if (r.id.toString() !in gone) fresh = true
                addGone(r.id, spent)
            }
            if (!fresh) floors.deleting -= r.id
            if (!exists { link.api.closeRequest(r.id) }) return
            var known = false
            if (fresh) {
                for (n in work { received() }) if (n.wrapRef == r.id) adopt(n.id, listOf(r))
                link.resync()
                if (work { received().any { it.wrapRef == r.id } }) throw TreeError("request_pending")
                // Su carpeta y su epoch las dice el servidor.
                known = work { proves { requestKey(r) { } } }
            }
            sent = true
            exists { link.api.removeRequest(r.id) }
            if (!known) return
            work { floors.removed(r.id, r.folder, maxOf(r.epoch, node(r.folder)?.epoch ?: 0)) }
            link.saveFloors()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            val kept = if (sent) e is LoginError && !uncertain(e) && (fresh || e.code == "request_pending") else fresh && listed(r.id)
            if (kept) release(r.id)
            throw e
        } finally {
            floors.deleting -= r.id
        }
    }

    /** ¿Estaba lo que se pidió? */
    private suspend fun exists(send: () -> Unit): Boolean = try {
        io(send)
        true
    } catch (e: LoginError) {
        if (e.status != 404) throw e
        false
    }

    private suspend fun listed(id: Id): Boolean = try {
        io { link.api.requests() }.any { it.id == id }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        false
    }

    /** Si no se puede, se queda: al volver a borrarla lo dirá el servidor. */
    private suspend fun release(id: Id) = try {
        keyring.update { dropGone(id) }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
    }

    /**
     * Acepta un archivo recibido como una rotación suya: la clave la eligió quien lo envió, así que se cambia
     * por una nueva. Solo un archivo suelto con una versión, de una solicitud mía de esa misma carpeta, y con
     * la carpeta al día; lo demás se queda como está.
     */
    suspend fun adopt(id: Id, known: List<OwnerRequest>) {
        val n = work { node(id) } ?: throw LoginError("not_found")
        if (n.foreign || n.wrapKind != WrapKind.SEALED_REQUEST) return
        val parent = n.parent ?: throw TreeError("request_pending")
        val r = known.firstOrNull { it.id == n.wrapRef && it.folder == parent } ?: throw TreeError("request_pending")
        rotations.ensureWritable(parent)
        val versions = io { link.api.versions(id) }
        val (body, out) = work {
            val now = node(id)
            // Cambió mientras tanto: la próxima vez.
            if (now == null || !now.sameKeyPath(n) || now.folder || hasChildren(id) || versions.size != 1) throw TreeError("request_pending")
            if (now.epoch < floors.floor(id)) throw TreeError("key_rollback")
            assertWritable(parent)
            useKey(parent) { parentNk, folder ->
                requestKey(r) { pair ->
                    val sealed = RotationNode(id, parent, now.epoch, now.wrappedKey, now.encMeta, now.wrapKind, now.wrapRef)
                    val out = rekeySealedFile(pair, r.id, sealed, parentNk, versions.map { RotationVersion(it.id, id, it.wrappedCvk) })
                    JSONObject().put("keyEpoch", now.epoch).put("parentKeyEpoch", folder.epoch)
                        .put("wrappedKey", encodeB64Url(out.wrappedKey)).put("encMeta", encodeB64Url(out.encMeta))
                        .put("versions", JSONArray(out.versions.map { JSONObject().put("id", it.id.toString()).put("wrappedCvk", encodeB64Url(it.wrappedCvk)) })) to out
                }
            }
        }
        fun landed(a: DriveNode?) = a != null && a.id == id && a.parent == parent && a.wrapKind == WrapKind.PARENT && a.epoch == out.keyEpoch &&
            a.wrappedKey.contentEquals(out.wrappedKey) && a.encMeta.contentEquals(out.encMeta)
        val answer = try {
            io { link.api.adopt(id, body) }
        } catch (e: Exception) {
            if (!uncertain(e)) throw e
            link.resync()
            if (!work { landed(node(id)) }) throw e
            return
        }
        // Un sí con otra cosa no vale: podría seguir sirviendo la clave que eligió otro.
        if (!landed(answer)) {
            link.resync()
            throw TreeError("adopt_unverified")
        }
        work { upsert(answer) }
        link.changed()
    }
}

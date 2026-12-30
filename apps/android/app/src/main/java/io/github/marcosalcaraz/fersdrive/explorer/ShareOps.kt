package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.Grant
import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.KEY_BYTES
import io.github.marcosalcaraz.fersdrive.crypto.KdfParams
import io.github.marcosalcaraz.fersdrive.crypto.LinkOwnerCopy
import io.github.marcosalcaraz.fersdrive.crypto.deriveLinkKeys
import io.github.marcosalcaraz.fersdrive.crypto.encodeFragment
import io.github.marcosalcaraz.fersdrive.crypto.memzero
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.crypto.sealNodeKeyForUser
import io.github.marcosalcaraz.fersdrive.crypto.signGrant
import io.github.marcosalcaraz.fersdrive.crypto.signPublicKeyFromSeed
import io.github.marcosalcaraz.fersdrive.crypto.unwrapLinkOwnerCopy
import io.github.marcosalcaraz.fersdrive.crypto.verifyGrant
import io.github.marcosalcaraz.fersdrive.crypto.wrapLinkNodeKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapLinkOwnerCopy
import io.github.marcosalcaraz.fersdrive.login.LoginError
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import java.time.Instant

/** Una dirección con la clave en su fragmento, o una contraseña: nunca se escribe sola en un registro. */
class Secret(val value: String) {
    override fun toString() = "Secret"
}

/**
 * Compartir con personas y enlaces públicos, como en `apps/web/src/drive/store.ts`.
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
    suspend fun removeShare(share: OutShare): Rotated = revoke(share.node, share.id, forever = false) { link.api.removeShare(share.id) }

    private suspend fun revoke(node: Id, id: Id, forever: Boolean, send: () -> Unit): Rotated {
        link.freshen(force = true)
        // Mío seguro: la intención se queda anotada hasta que se cumpla.
        work { if (node(node)?.let { !it.foreign && it.parent != null } != true) throw TreeError("forbidden") }
        keyring.update {
            intend(node, "revoke", id)
            if (forever) addGone(id)
        }
        try {
            io(send)
        } catch (e: LoginError) {
            // Ya no estaba: se rota igual.
            if (e.status != 404) throw e
        }
        return rotations.rotate(node)
    }

    /** Dejo de tener acceso a algo recibido. No rota: ya tenía sus claves. */
    suspend fun leave(root: Id) {
        val grant = work { if (node(root)?.foreign == true) shared.firstOrNull { it.node == root } else null } ?: throw LoginError("not_found")
        try {
            io { link.api.removeShare(grant.id) }
        } catch (e: LoginError) {
            if (e.status != 404) throw e
        }
        work { floors.forgetGrant(grant.id) }
        link.saveFloors()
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
    suspend fun revokeLink(l: OwnerLink): Rotated = revoke(l.node, l.id, forever = true) { link.api.removeLink(l.id) }
}

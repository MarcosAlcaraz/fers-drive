package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.login.LoginError
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.time.Instant

/** Lo que hay que contar de las rotaciones retomadas. */
data class PendingUi(
    val done: Int = 0,
    val dropped: List<DroppedGrant> = emptyList(),
    val unconfirmed: List<Named> = emptyList(),
    val missing: List<Id> = emptyList(),
    val failed: List<Pair<Named, String>> = emptyList(),
) {
    val empty get() = done == 0 && dropped.isEmpty() && unconfirmed.isEmpty() && missing.isEmpty() && failed.isEmpty()
}

/** Un elemento propio y cómo se llama. */
class Named(val id: Id, val name: NodeName, val folder: Boolean)

/** Alguien que comparte conmigo y cuyas claves no he aceptado, o que ahora tiene otras. */
class Stranger(val owner: Owner, val trust: Identified) {
    val fingerprint = owner.fingerprint
}

enum class ShareTask { LOAD, FIND, ADD, ROLE, REMOVE, ROTATE, VERIFY, LINK, LINK_SHOW, LINK_EDIT, LINK_REVOKE, REQUEST, REQUEST_SHOW, REQUEST_CLOSE, REQUEST_DELETE, LEAVE, OWNER, RECEIVED }

/** Alguien con acceso, y qué se sabe de sus claves. */
class PersonUi(val share: OutShare, val trust: Identified) {
    val fingerprint = share.grantee.fingerprint
}

/** A quien se ha buscado: lo que se acepta es exactamente esto. */
class Candidate(val who: Owner, val trust: Identified) {
    val fingerprint = who.fingerprint
}

/** Quién llega a un elemento propio: las personas, las de una carpeta de encima, los enlaces y las solicitudes. */
class SharedWith(
    val people: List<PersonUi>,
    val inherited: List<OutShare>,
    val links: List<OwnerLink>,
    val requests: List<RequestUi>,
    /** Recibidos en esta carpeta y sin aceptar. */
    val received: Int,
    val rotationPending: Boolean,
) {
    val nobody get() = people.isEmpty() && inherited.isEmpty() && links.isEmpty() && requests.isEmpty()
}

class RequestUi(val request: OwnerRequest, val title: String?)

/** Lo último que salió bien. */
class ShareDone(val task: ShareTask, val name: String? = null, val quarantined: Int = 0)

/** El diálogo «Compartir» de un elemento propio. */
data class ShareUi(
    val id: Id,
    val name: String,
    val folder: Boolean,
    val loaded: Boolean = false,
    val busy: ShareTask? = null,
    val error: String? = null,
    val done: ShareDone? = null,
    val people: List<PersonUi> = emptyList(),
    val inherited: List<OutShare> = emptyList(),
    val candidate: Candidate? = null,
    val links: List<OwnerLink> = emptyList(),
    val requests: List<RequestUi> = emptyList(),
    /** Direcciones que se han pedido ver, por enlace o solicitud. */
    val urls: Map<Id, Secret> = emptyMap(),
    /** Recibidos en esta carpeta y sin aceptar. */
    val received: Int = 0,
    val rotationPending: Boolean = false,
    /** Lo ilegible que impide cambiar las claves mientras no se acepte lo que le pasaría. */
    val blocked: Set<Unreadable> = emptySet(),
    val dropped: List<DroppedGrant> = emptyList(),
) {
    override fun toString() = "ShareUi($id)"
}

/** Algo de compartir que se hizo sin el diálogo, o que acabó mal después de cerrarlo. */
class ShareNote(val task: ShareTask, val name: String?, val running: Boolean, val error: String? = null)

/**
 * Compartir en la pantalla: el diálogo, los avisos de rotaciones a medias y lo recibido por solicitudes. Vive
 * con el explorador, así que sobrevive a la actividad; lo secreto solo está mientras se ve el diálogo. Desde
 * el hilo principal.
 */
internal class Sharing(
    private val link: DriveLink,
    private val ops: ShareOps,
    private val rotations: Rotations,
    private val changes: Changes,
    private val scope: CoroutineScope,
    /** Pudo cambiar quién llega a algo. */
    private val onAccess: () -> Unit,
) {
    private suspend fun <T> work(block: DriveTree.() -> T): T = withContext(link.work) { link.tree.block() }
    private suspend fun <T> io(block: () -> T): T = withContext(link.io) { block() }

    init {
        rotations.onDropped = ::dropped
    }

    /** Lo que se pierde sin tener delante el diálogo se dice en el aviso, con su motivo. */
    private fun dropped(list: List<DroppedGrant>) = _pending.update { it.copy(dropped = it.dropped + list) }

    // --- Diálogo ---------------------------------------------------------------------------

    private val _ui = MutableStateFlow<ShareUi?>(null)
    val ui = _ui.asStateFlow()

    /** Uno por cada vez que se abre: lo que llega tarde de otro no se enseña en este. */
    private class Session(val id: Id, val name: String)

    private var shown: Session? = null
    private var running = 0

    /** Algo que no conviene cortar cerrando el explorador. */
    val busy get() = running > 0

    fun open(id: Id, name: String, folder: Boolean) {
        val s = Session(id, name)
        shown = s
        _ui.value = ShareUi(id, name, folder)
        act(ShareTask.LOAD) { null }
    }

    /** Lo que esté en marcha sigue; si acaba mal, lo dice un aviso. */
    fun hide() {
        shown = null
        _ui.value = null
    }

    private fun set(s: Session, change: ShareUi.() -> ShareUi) {
        if (shown === s) _ui.value = _ui.value?.change()
    }

    private fun act(task: ShareTask, block: suspend (Session) -> ShareDone?) {
        val s = shown ?: return
        if (_ui.value?.busy != null) return
        _ui.value = _ui.value?.copy(busy = task, error = null, done = null)
        running++
        scope.launch {
            var error: String? = null
            var blocked: Set<Unreadable>? = null
            var done: ShareDone? = null
            try {
                changes.exclusive { done = block(s) }
            } catch (e: Exception) {
                blocked = (e as? RotationBlocked)?.items
                val failed = link.errorOf(e)
                if (failed.status == 401) return@launch link.lost()
                error = failed.code
            } finally {
                running--
            }
            // También si falló: pudo quedarse a medias.
            if (task !in READING) onAccess()
            try {
                if (shown === s) reload(s)
            } catch (e: Exception) {
                val failed = link.errorOf(e)
                if (failed.status == 401) return@launch link.lost()
                error = error ?: failed.code
            }
            if (shown !== s) {
                if (error != null && task != ShareTask.LOAD) _note.value = ShareNote(task, s.name, running = false, error)
                return@launch
            }
            set(s) { copy(busy = null, error = error.takeIf { blocked == null }, done = done, blocked = blocked ?: this.blocked) }
        }
    }

    private suspend fun reload(s: Session) {
        val now = ops.access(s.id, _ui.value?.folder == true)
        val here = now.links.map { it.id } + now.requests.map { it.request.id }
        set(s) {
            copy(
                loaded = true, people = now.people, inherited = now.inherited, links = now.links, requests = now.requests, received = now.received,
                rotationPending = now.rotationPending, urls = urls.filterKeys { it in here },
            )
        }
    }

    /** Desde un aviso: abre el diálogo de lo que tiene la rotación pendiente, que puede ser una carpeta de encima. */
    fun openPending(id: Id) {
        scope.launch {
            val at = work { pendingOn(id).run { (first + second).firstOrNull() } ?: id.takeIf { node(it)?.foreign == false } } ?: return@launch
            val n = named(at)
            open(at, (n.name as? NodeName.Known)?.name ?: at.toString(), n.folder)
        }
    }

    fun reload() = act(ShareTask.LOAD) { null }

    fun find(username: String) {
        val name = username.trim().lowercase()
        if (!USERNAME.matches(name)) {
            _ui.value = _ui.value?.copy(error = "user_not_found", candidate = null)
            return
        }
        _ui.value = _ui.value?.copy(candidate = null)
        act(ShareTask.FIND) { s ->
            val (who, trust) = ops.lookup(name)
            set(s) { copy(candidate = Candidate(who, trust)) }
            null
        }
    }

    fun forgetCandidate() {
        if (_ui.value?.candidate != null) _ui.value = _ui.value?.copy(candidate = null)
    }

    /** [accept]: el usuario marcó que comprobó la huella nueva de [c]. */
    fun add(c: Candidate, role: GrantRole, verified: Boolean, accept: Boolean) = act(ShareTask.ADD) { s ->
        if (_ui.value?.people?.any { it.share.grantee.id == c.who.id } == true) throw LoginError("already_shared")
        ops.share(s.id, c.who, role, verified, if (accept) c.trust.previous else null)
        set(s) { copy(candidate = null) }
        ShareDone(ShareTask.ADD, c.who.username)
    }

    fun changeRole(p: PersonUi, role: GrantRole) = act(ShareTask.ROLE) {
        ops.changeRole(p.share, role)
        ShareDone(ShareTask.ROLE, p.share.grantee.username)
    }

    fun remove(p: PersonUi) = act(ShareTask.REMOVE) { s ->
        rotated(s, ops.removeShare(p.share))
        ShareDone(ShareTask.REMOVE, p.share.grantee.username)
    }

    fun setVerified(p: PersonUi, verified: Boolean) = act(ShareTask.VERIFY) {
        ops.setVerified(p.share.grantee, verified)
        null
    }

    /** [accepted]: lo ilegible que se enseñó y el usuario aceptó; otra cosa vuelve a preguntar. */
    fun rotate(accepted: Set<Unreadable> = emptySet()) = act(ShareTask.ROTATE) { s ->
        val r = rotations.rotate(s.id, accepted)
        rotated(s, r)
        ShareDone(ShareTask.ROTATE, quarantined = r.quarantined)
    }

    private fun rotated(s: Session, r: Rotated) {
        set(s) { copy(dropped = r.dropped, blocked = emptySet(), urls = emptyMap()) }
        if (shown !== s && r.dropped.isNotEmpty()) dropped(r.dropped)
        // Lo que se avisaba de este ya está hecho.
        _pending.value = _pending.value.run { copy(unconfirmed = unconfirmed.filter { it.id != s.id }, failed = failed.filter { it.first.id != s.id }) }
    }

    fun createLink(password: String, expiresAt: Instant?, maxDownloads: Long?) = act(ShareTask.LINK) { s ->
        val (id, url) = ops.createLink(s.id, password.ifEmpty { null }?.let(::Secret), expiresAt, maxDownloads)
        set(s) { copy(urls = urls + (id to url)) }
        ShareDone(ShareTask.LINK)
    }

    fun showLink(l: OwnerLink) = act(ShareTask.LINK_SHOW) { s ->
        val url = ops.linkUrl(l)
        set(s) { copy(urls = urls + (l.id to url)) }
        null
    }

    fun editLink(l: OwnerLink, password: To<Secret?>?, expiresAt: To<Instant?>?, maxDownloads: To<Long?>?) = act(ShareTask.LINK_EDIT) {
        ops.updateLink(l, password, expiresAt, maxDownloads)
        ShareDone(ShareTask.LINK_EDIT)
    }

    fun revokeLink(l: OwnerLink) = act(ShareTask.LINK_REVOKE) { s ->
        rotated(s, ops.revokeLink(l))
        ShareDone(ShareTask.LINK_REVOKE)
    }

    fun createRequest(o: RequestOptions) = act(ShareTask.REQUEST) { s ->
        val (id, url) = ops.createRequest(s.id, o)
        set(s) { copy(urls = urls + (id to url)) }
        ShareDone(ShareTask.REQUEST)
    }

    fun showRequest(r: OwnerRequest) = act(ShareTask.REQUEST_SHOW) { s ->
        val url = ops.requestUrl(r)
        set(s) { copy(urls = urls + (r.id to url)) }
        null
    }

    fun closeRequest(r: OwnerRequest) = act(ShareTask.REQUEST_CLOSE) {
        ops.closeRequest(r)
        null
    }

    fun deleteRequest(r: OwnerRequest) = act(ShareTask.REQUEST_DELETE) {
        ops.deleteRequest(r)
        null
    }

    // --- Sin diálogo -----------------------------------------------------------------------

    private val _note = MutableStateFlow<ShareNote?>(null)
    val note = _note.asStateFlow()

    fun dismissNote() {
        if (_note.value?.running == false) _note.value = null
    }

    private fun aside(task: ShareTask, name: String?, block: suspend () -> Unit) {
        if (_note.value?.running == true) return
        _note.value = ShareNote(task, name, running = true)
        running++
        scope.launch {
            try {
                changes.exclusive { block() }
                _note.value = ShareNote(task, name, running = false)
            } catch (e: Exception) {
                val error = link.errorOf(e)
                if (error.status == 401) link.lost() else _note.value = ShareNote(task, name, running = false, error.code)
            } finally {
                running--
            }
        }
    }

    /** Dejo de tener acceso a una raíz recibida. */
    fun leave(root: Id, name: String?) = aside(ShareTask.LEAVE, name) { ops.leave(root) }

    fun acceptOwner(s: Stranger) = aside(ShareTask.OWNER, s.owner.username) { ops.acceptOwner(s.owner, s.trust.previous) }

    /** «Aceptar primero»: uno recibido por una solicitud. */
    fun accept(id: Id) = aside(ShareTask.RECEIVED, null) {
        link.freshen(force = true)
        refused.remove(id)
        ops.adopt(id, io { link.api.requests() })
    }

    // --- Tras sincronizar ------------------------------------------------------------------

    private val _pending = MutableStateFlow(PendingUi())
    val pending = _pending.asStateFlow()

    /**
     * Las que fallaron: no se repiten en cada sincronización. Lo pasajero se reintenta solo, cada vez más
     * espaciado; lo demás espera a [retry].
     */
    private val tried = HashSet<Id>()
    private val fails = HashMap<Id, Int>()
    private val passing = HashSet<Id>()
    private var again: Job? = null

    /** Veces seguidas que ni se pudo empezar. */
    private var cuts = 0
    private var asked = false
    private var resuming: Job? = null

    /** Recibidos que no se pudieron aceptar, tal como estaban. */
    private val refused = HashMap<Id, Long>()

    /** Tras cada sincronización: retoma lo que anotó cualquiera de mis dispositivos y acepta lo recibido. */
    fun synced() {
        if (resuming?.isActive == true) return
        resuming = scope.launch {
            try {
                tidy()
                resume()
                cuts = 0
                receive()
            } catch (e: Exception) {
                if (link.errorOf(e).status == 401) link.lost()
                else if (work { floors.intents.any { it !in tried } }) again(++cuts)
            }
        }
    }

    /** Lo eliminado para siempre que aún conste en el llavero, antes de avisar de que no se encuentra. */
    private suspend fun tidy() {
        if (work { floors.purging.isEmpty() }) return
        work { seePurging() }
        link.saveFloors()
        if (work { purgedSince().isEmpty() }) return
        try {
            changes.exclusive { changes.tidy() }
        } catch (e: Exception) {
            // Queda anotado para la próxima sincronización, y no para lo demás.
            if (link.errorOf(e).status == 401) throw e
        }
    }

    private suspend fun resume() {
        val mine = work { if (floors.fresh) floors.intents.toSet() else null } ?: return
        // Lo que no se encontraba y ha vuelto se retoma.
        val lost = _pending.value.missing
        if (lost.isNotEmpty()) tried -= work { lost.filterTo(HashSet()) { node(it) != null } }
        if (asked && tried.containsAll(mine)) {
            // Lo que se completó o se quitó por otro camino ya no falla.
            _pending.update { p -> p.copy(failed = p.failed.filter { it.first.id in mine }, missing = p.missing.filter { it in mine }) }
            return
        }
        if (!asked) {
            val marked = io { link.api.pendingRotations() }
            work { pendingRotations = marked }
            asked = true
            if (mine.isEmpty() && marked.isEmpty()) return
        }
        val skip = tried.toSet()
        val r = changes.exclusive { rotations.resume(skip) }
        if (r.done > 0) onAccess()
        val left = work { floors.intents.toSet() }
        val failed = r.failed.map { it.id }.toSet()
        fails.keys.retainAll(left)
        tried.retainAll(left)
        // Lo que ya no está no falla: se avisa una vez.
        tried += failed + r.missing
        for (id in failed) fails[id] = (fails[id] ?: 0) + 1
        passing.retainAll(tried)
        passing -= failed
        r.failed.filter { it.passing }.mapTo(passing) { it.id }
        if (passing.isNotEmpty()) again(passing.minOf { fails[it] ?: 1 })
        val unconfirmed = r.unconfirmed.map { named(it) }
        val now = r.failed.map { named(it.id) to it.code }
        // Lo que ya se hizo se sigue enseñando hasta que se cierre: un reintento no puede taparlo.
        _pending.update { p ->
            PendingUi(p.done + r.done, p.dropped + r.dropped, unconfirmed, r.missing, p.failed.filter { it.first.id in skip && it.first.id in left } + now)
        }
    }

    private fun again(times: Int) {
        again?.cancel()
        again = scope.launch {
            delay(minOf(RETRY_MS shl (times - 1).coerceAtMost(10), RETRY_MAX_MS))
            resuming?.join()
            tried -= passing
            synced()
        }
    }

    /** «Reintentar» lo que falló al retomarlo. */
    fun retry() {
        again?.cancel()
        tried.clear()
        fails.clear()
        passing.clear()
        _pending.update { it.copy(failed = emptyList()) }
        synced()
    }

    private suspend fun named(id: Id) = work {
        val n = node(id)
        Named(id, if (n == null) NodeName.Unreadable else decryptNames(listOf(n)).let { peekName(n) }, n?.folder == true)
    }

    private suspend fun receive() {
        val waiting = work {
            if (!floors.fresh) emptyList() else received().filter { refused[it.id] != it.changeSeq && it.wrapRef?.let(floors::isGone) != true }
        }
        if (waiting.isEmpty()) return
        val known = io { link.api.requests() }
        for (n in waiting) {
            // De uno en uno: entre medias caben los cambios del usuario.
            try {
                changes.exclusive { ops.adopt(n.id, known) }
            } catch (e: Exception) {
                val error = link.errorOf(e)
                if (error.status == 401) throw e
                if (uncertain(e)) return
                if (error.code !in AGAIN) refused[n.id] = n.changeSeq
            }
        }
    }

    fun dismissPending() {
        _pending.value = PendingUi(missing = _pending.value.missing)
    }

    /** El dueño dice que lo borró: se olvida esa rotación. */
    fun discard(id: Id) {
        scope.launch {
            try {
                changes.exclusive { rotations.discard(id) }
                _pending.value = _pending.value.run { copy(missing = missing - id) }
            } catch (e: Exception) {
                val error = link.errorOf(e)
                if (error.status == 401) link.lost() else _note.value = ShareNote(ShareTask.ROTATE, null, running = false, error.code)
            }
        }
    }

    fun close() {
        hide()
        _note.value = null
        _pending.value = PendingUi()
    }

    private companion object {
        /** Solo miran. */
        val READING = setOf(ShareTask.LOAD, ShareTask.FIND, ShareTask.VERIFY, ShareTask.LINK_SHOW, ShareTask.REQUEST_SHOW)

        /** `usernameSchema` de la web. */
        val USERNAME = Regex("^[a-z0-9][a-z0-9._-]{2,31}$")

        const val RETRY_MS = 15_000L
        const val RETRY_MAX_MS = 15 * 60_000L

        /** Se arreglan solos, sin que cambie el archivo. */
        val AGAIN = setOf("rotation_pending", "rotation_pending_owner", "stale_key", "keyring_stale", "too_many_requests", "rate_limited")
    }
}

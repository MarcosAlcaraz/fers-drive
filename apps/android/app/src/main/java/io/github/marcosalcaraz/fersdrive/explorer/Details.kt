package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.Id
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Una versión en la lista. La fecha y quién la subió los dice el servidor. */
class VersionItem(
    internal val version: DriveVersion,
    /** La primera que se subió es la 1. */
    val number: Int,
    /** La que el árbol da por vigente. */
    val current: Boolean,
    /** La subió esta cuenta. */
    val mine: Boolean,
) {
    val id get() = version.id
    val at get() = version.createdAt
    val size get() = version.cipherSize
}

/** Lo que se sabe de un elemento sin pedir nada. */
class DetailsItem(
    val row: Row,
    /** Lo que ocupa cifrado, con todas sus versiones. */
    val bytes: Long,
    /** Carpetas en las que está, desde «Mi unidad» o la raíz recibida. */
    val location: List<NodeName>,
    val inMyDrive: Boolean,
    val sender: String?,
    val createdAt: Long,
    /** Él o una carpeta suya. */
    val inTrash: Boolean,
)

/** Lo que guardó quien subió la versión vigente. */
class ExactMeta(val size: Long, val mime: String?, val mtime: Long?)

data class DetailsUi(
    /** Elementos elegidos y lo que ocupan juntos; con más de uno no hay nada más. */
    val count: Int,
    val bytes: Long = 0,
    val item: DetailsItem? = null,
    val meta: ExactMeta? = null,
    /** null mientras se piden. */
    val versions: List<VersionItem>? = null,
    val error: String? = null,
    /** Quién llega a él, si es mío y se puede compartir; null mientras se pide. */
    val sharing: SharedWith? = null,
    val sharingError: String? = null,
)

/**
 * Panel de detalles (`DetailsPanel.tsx`). Vive con el explorador y sigue los cambios del árbol; las
 * versiones se piden otra vez si cambia la vigente o lo que ocupa. Todo desde el hilo principal.
 */
class Details internal constructor(
    private val link: DriveLink,
    private val host: ExplorerHost,
    private val scope: CoroutineScope,
    private val outer: CoroutineScope,
    private val synced: () -> Boolean,
    private val rows: (DriveTree, List<DriveNode>) -> List<Row>,
    private val access: suspend (Id, folder: Boolean) -> SharedWith,
    private val ids: List<Id>,
    /** Ya no hay nada que enseñar. */
    private val onGone: () -> Unit,
) {
    private val _ui = MutableStateFlow(DetailsUi(ids.size))
    val ui = _ui.asStateFlow()
    private val _viewer = MutableStateFlow<Viewer?>(null)

    /** Una versión concreta a pantalla completa, encima del panel. */
    val viewer = _viewer.asStateFlow()

    private var closed = false
    private var loading: Job? = null

    /** De qué son las versiones que se enseñan o se están pidiendo. */
    private var loaded: Pair<Id?, Long>? = null

    /** El árbol cambió. */
    internal suspend fun refresh(t: DriveTree) {
        val (found, item) = withContext(link.work) { ids.mapNotNull(t::node).let { it to it.singleOrNull()?.takeIf { ids.size == 1 }?.let { n -> itemOf(t, n) } } }
        if (closed) return
        if (found.isEmpty()) return onGone()
        if (ids.size > 1) return _ui.update { DetailsUi(found.size, found.sumOf { it.cipherBytes }) }
        val n = found[0]
        _ui.update { it.copy(bytes = n.cipherBytes, item = item) }
        follow(n)
        val now = _ui.value
        if (!shareable()) {
            asking?.cancel()
            _ui.update { it.copy(sharing = null, sharingError = null) }
        } else if (synced() && asking?.isActive != true && (now.sharing == null && now.sharingError == null || now.sharingError == "network")) reshare()
    }

    private var asking: Job? = null

    /** Lo mío, aceptado y fuera de la papelera: lo mismo que se deja compartir. */
    private fun shareable() = _ui.value.item?.let { it.row.canShare && !it.inTrash } == true

    /** Pide otra vez quién llega a él: pudo cambiar, o antes falló. */
    fun reshare() {
        if (closed || !shareable()) return
        val row = _ui.value.item!!.row
        asking?.cancel()
        _ui.update { it.copy(sharingError = null) }
        asking = scope.launch {
            try {
                if (!synced()) throw java.io.IOException("offline")
                val now = access(row.id, row.folder)
                _ui.update { it.copy(sharing = now) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val error = link.errorOf(e)
                // Lo de antes ya no se sabe si vale.
                if (error.status == 401) link.lost() else _ui.update { it.copy(sharing = null, sharingError = error.code) }
            }
        }
    }

    /** Hubo un cambio, y la lista tarda un poco en pintarse: la que ya no es vigente no puede seguir pareciéndolo. */
    internal suspend fun changed(t: DriveTree) {
        if (ids.size == 1) withContext(link.work) { t.node(ids[0]) }?.let { if (!closed) follow(it) }
    }

    private fun follow(n: DriveNode) {
        val key = n.version to n.cipherBytes
        if (n.folder || n.version == null) loading?.cancel()
        else if (key != loaded || _ui.value.error == "network" && synced()) load(n.id, key)
    }

    private fun itemOf(t: DriveTree, n: DriveNode): DetailsItem {
        val path = t.ancestors(n.id)
        t.decryptNames(path + n)
        return DetailsItem(
            rows(t, listOf(n)).single(),
            n.cipherBytes,
            path.filter { it.id != t.rootId }.map(t::peekName),
            inMyDrive = path.firstOrNull()?.id == t.rootId,
            sender = t.senderOf(n),
            createdAt = n.createdAt,
            inTrash = t.isTrashed(n, HashMap()),
        )
    }

    private fun load(id: Id, key: Pair<Id?, Long>) {
        loading?.cancel()
        loaded = key
        _ui.update { it.copy(meta = null, versions = null, error = null) }
        loading = scope.launch {
            try {
                if (!synced()) throw java.io.IOException("offline")
                val all = link.versions(id)
                val current = key.first
                val (me, now, meta) = withContext(link.work) {
                    val t = link.tree
                    Triple(t.userId, t.node(id), all.firstOrNull { it.id == current }?.let { exact(t, id, it) })
                }
                // Cambió mientras llegaba: esta lista es de antes.
                if (now != null && now.version to now.cipherBytes != key) return@launch follow(now)
                _ui.update {
                    it.copy(meta = meta, versions = all.mapIndexed { i, v -> VersionItem(v, all.size - i, v.id == current, v.createdBy == me) })
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val error = link.errorOf(e)
                if (error.status == 401) link.lost() else _ui.update { it.copy(error = error.code) }
            }
        }
    }

    /** null si no se puede abrir: queda el tamaño aproximado. */
    private fun exact(t: DriveTree, id: Id, v: DriveVersion): ExactMeta? = try {
        t.openVersion(id, v) { _, m ->
            ExactMeta(
                m.size,
                (m.fields["mime"] as? String)?.takeIf(Explorer.MIME::matches),
                (m.fields["mtime"] as? Long)?.takeIf { it in 1..DriveApi.MAX_INSTANT },
            )
        }
    } catch (_: CryptoError) {
        null
    } catch (_: TreeError) {
        null
    }

    /** Pide otra vez las versiones: tras un fallo, o porque se eliminó una. */
    fun reload() {
        val row = _ui.value.item?.row ?: return
        if (!row.folder) loaded?.let { load(row.id, it) }
    }

    /** Abre justo esa versión. Lo que está en la papelera se restaura antes, como al tocarlo en la lista. */
    fun view(v: VersionItem) {
        val item = _ui.value.item ?: return
        if (host.locked || item.inTrash || !Viewer.shows(item.row)) return
        closeViewer()
        _viewer.value = Viewer(link, host, scope, outer, synced, {}, ::closeViewer, listOf(item.row.of(v.version)), 0, v)
    }

    fun closeViewer() {
        _viewer.value?.dispose()
        _viewer.value = null
    }

    internal fun dispose() {
        closed = true
        loading?.cancel()
        asking?.cancel()
        closeViewer()
        // Quien aún lo tenga a mano no conserva ningún nombre.
        _ui.value = DetailsUi(ids.size)
    }
}

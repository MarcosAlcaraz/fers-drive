package io.github.marcosalcaraz.fersdrive.explorer

import android.app.ActivityManager
import android.os.Build
import android.os.Environment
import android.webkit.MimeTypeMap
import androidx.appcompat.app.AppCompatDelegate
import io.github.marcosalcaraz.fersdrive.AppController
import io.github.marcosalcaraz.fersdrive.R
import io.github.marcosalcaraz.fersdrive.account.Account
import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol.SaveMode
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.files.PhoneFiles
import io.github.marcosalcaraz.fersdrive.files.PhotoRenderer
import io.github.marcosalcaraz.fersdrive.files.SaveTarget
import io.github.marcosalcaraz.fersdrive.files.SaveTargets
import io.github.marcosalcaraz.fersdrive.login.CookieJar
import io.github.marcosalcaraz.fersdrive.login.KeyVault
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.SignedIn
import io.github.marcosalcaraz.fersdrive.viewer.IsolatedDecoder
import io.github.marcosalcaraz.fersdrive.viewer.MediaPlayback
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

/**
 * Exploradores nativos abiertos, uno por cuenta, y si cada cuenta enseña el explorador o la web. Con el
 * ajuste apagado no hay ninguno. Todo desde el hilo principal.
 */
class Explorers(private val controller: AppController, private val vault: KeyVault, private val vaultIo: CoroutineDispatcher) {
    private class Entry(val explorer: Explorer, val watch: Job)

    /** En orden de uso: el primero es el más antiguo. */
    private val live = LinkedHashMap<String, Entry>(8, 0.75f, true)
    private val _open = MutableStateFlow<Map<String, Explorer>>(emptyMap())
    val open = _open.asStateFlow()

    /** De las cuentas que ahora enseñan la web, cómo se vuelve. */
    private val visits = HashMap<String, WebReturn>()
    private val _visiting = MutableStateFlow<Set<String>>(emptySet())
    val visiting = _visiting.asStateFlow()

    private val floors = FloorStore(File(controller.app.filesDir, "floors"))

    /** Cola de subidas de cada cuenta, cifrada con sus claves. */
    private val queues = SessionFiles(AccountFiles(File(controller.app.filesDir, "uploads")))
    val phone = PhoneFiles(controller.app)

    /** Copia del árbol, actividad y miniaturas de cada cuenta. No sobreviven a la sesión. */
    private val copies = LocalCopies(controller.app.filesDir, controller.app.cacheDir)
    private val trees get() = copies.trees
    private val recents get() = copies.recents
    private val thumbs get() = copies.thumbs

    /** Aparte de los demás: otra app puede dejar bloqueados estos hilos. */
    @OptIn(ExperimentalCoroutinesApi::class)
    val files = Dispatchers.IO.limitedParallelism(16)

    /** Lo que aún falta por escribir de cada descarga, para no contar dos veces el mismo hueco. */
    private val reserved = ConcurrentHashMap<FileSink, Long>()

    private val enabled get() = controller.settingsState.value.nativeExplorer

    /**
     * Abre el explorador de la cuenta activa si toca, o lo cambia si la sesión del perfil es otra.
     * [retry]: volver a probar uno que terminó (la web acaba de decir que hay sesión).
     */
    fun ensure(retry: Boolean = false) {
        if (!enabled) {
            live.keys.toList().forEach { close(it) }
            _visiting.value = emptySet()
            visits.clear()
            return
        }
        val id = controller.activeId.value ?: return
        val account = controller.account(id) ?: return
        if (!controller.settingsState.value.explores(account)) return close(id)
        // Iniciando sesión: se abre al terminar, ya con sus claves.
        if (!controller.loaded.value || controller.lock.locked.value || id in controller.logins.value) return
        val cookies = controller.cookies(account).getCookie(account.origin)
        val session = CookieJar.sessionOf(cookies)
        val current = live[id]?.explorer
        if (current != null && current.session == session && !(retry && current.ui.value.step == Step.ENDED)) return
        close(id)
        controller.pendingOpens.check(id)
        if (session != null) start(account, session, cookies)
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    private fun start(account: Account, session: String, cookies: String) {
        val id = account.id
        val explorer = Explorer(
            Host(account, session),
            session,
            DriveHttp(account.origin, controller.userAgent, cookies),
            controller.scope,
            Dispatchers.IO,
            Dispatchers.Default.limitedParallelism(1),
            controller.settingsState.value.explorerSort,
            files,
        )
        val watch = controller.scope.launch {
            // La web de debajo se calla cuando el explorador la tapa.
            launch { explorer.ui.map { it.step }.distinctUntilChanged().collect { controller.pool.get(id)?.let(controller::applyMediaHold) } }
            explorer.activity.distinctUntilChanged().conflate().collect {
                controller.onNativeActivity(id, it)
                delay(1000)
            }
        }
        live[id] = Entry(explorer, watch)
        while (live.size > MAX_LIVE) {
            val victim = live.entries.firstOrNull { it.key != id && !it.value.explorer.busy } ?: break
            close(victim.key)
        }
        publish()
        explorer.open()
    }

    private fun publish() {
        _open.value = live.mapValues { it.value.explorer }
    }

    /** Cierra y borra claves y datos de la memoria. */
    fun close(id: String, keepFloors: Boolean = true, forget: Boolean = false) {
        val e = live.remove(id) ?: return
        e.watch.cancel()
        e.explorer.close(keepFloors, forget)
        controller.onNativeActivity(id, null)
        publish()
        visits.remove(id)
        _visiting.value -= id
        controller.pool.get(id)?.let(controller::applyMediaHold)
        releaseUnused()
    }

    fun remove(id: String) {
        close(id, keepFloors = false, forget = true)
        controller.scope.launch(vaultIo) { floors.delete(id) }
        forget(id)
    }

    /** Sesión cerrada o cuenta quitada: tampoco se reanudará ninguna subida. */
    fun forget(id: String) {
        close(id, forget = true)
        // Desde ya no vale ningún guardado de la sesión que se va.
        queues.forget(id)
        forgetCopies(listOf(id))
        controller.scope.launch {
            withContext(vaultIo) { queues.purge(id) }
            releaseUnused()
        }
    }

    /** Lo que hay en el teléfono solo para ver más deprisa. */
    private fun forgetCopies(ids: Collection<String>) {
        ids.forEach(copies::forget)
        controller.scope.launch(vaultIo) { ids.forEach(copies::purge) }
    }

    /** El usuario apagó el explorador. */
    fun turnedOff() {
        live.keys.toList().forEach { close(it) }
        forgetCopies(controller.accounts.value.map { it.id })
    }

    private var sweeping: Job? = null
    private var sweepAgain = false

    /**
     * Suelta los permisos de lectura que no usa ninguna cola. La de una cuenta sin explorador abierto está
     * cifrada con sus claves y no se puede mirar: mientras exista, no se suelta nada.
     */
    private fun releaseUnused() {
        sweepAgain = true
        if (sweeping?.isActive == true) return
        sweeping = controller.scope.launch {
            while (sweepAgain) {
                delay(1000)
                sweepAgain = false
                // En este orden: lo que cambie después hace que no se suelte.
                val epoch = phone.grants.epoch
                val open = live.mapValues { it.value.explorer.uploads.refs }
                withContext(vaultIo) { phone.grants.sweep(epoch, open.values + (queues.ids() - open.keys).map { null }) }
            }
        }
    }

    /** Cierra lo que se esté viendo, con sus claves; en la cuenta [except], no. */
    fun closeViewers(except: String? = null) = live.forEach { (id, e) -> if (id != except) e.explorer.hide() }

    /** Para lo que está en marcha en todas las cuentas; se puede seguir después. */
    fun halt(reason: String) = live.values.forEach { it.explorer.halt(reason) }

    /** La app vuelve a verse. */
    fun resumed() = live.values.forEach { it.explorer.resumed() }

    /** El explorador de la cuenta, si se abre sin pedir nada y con conexión; espera al desbloqueo. */
    suspend fun ready(id: String): Explorer? {
        controller.lock.locked.first { !it }
        ensure()
        val e = _open.value[id] ?: return null
        // Con la copia a la vista aún se están abriendo las claves.
        return e.takeIf { e.ui.first { it.step != Step.OPENING && (it.step != Step.READY || it.open || it.error != null) }.run { step == Step.READY && open } }
    }

    fun keysStored(id: String) {
        _open.value[id]?.keysStored()
    }

    /** Restos de cuentas quitadas a medias. */
    suspend fun retain(ids: Set<String>, copies: Boolean) {
        floors.retain(ids)
        queues.retain(ids)
        this.copies.retain(if (copies) ids else emptySet())
        withContext(Dispatchers.Main) { releaseUnused() }
    }

    /** Borra las copias de una cuenta. El explorador abierto no las rehace: vuelven al abrirlo otra vez. */
    suspend fun clearCopies(id: String) {
        copies.forget(id)
        withContext(vaultIo) { copies.purge(id) }
    }

    /** Tras restaurar un respaldo del servidor: olvida los suelos y contadores de una cuenta. */
    fun forgetFloors(id: String) {
        close(id, keepFloors = false)
        controller.scope.launch {
            withContext(vaultIo) { floors.delete(id) }
            controller.toast(controller.app.getString(R.string.explorer_forgotten))
            ensure()
        }
    }

    // --- Explorador o web ------------------------------------------------------------------

    /** El explorador que se ve en esa cuenta, o null si se ve la web. */
    fun shown(id: String?): Explorer? =
        _open.value[id]?.takeIf { id !in _visiting.value && id !in controller.logins.value && it.ui.value.step != Step.ENDED }

    /** Enseña la web donde esté (p. ej. para subir algo compartido desde otra app). */
    fun showWeb(id: String) {
        if (!enabled) return
        val session = controller.pool.get(id)
        session?.cancelVisit()
        visits[id] = WebReturn(session?.historyIndex() ?: -1)
        setVisiting(id, true)
    }

    /** Abre una ruta de la web; atrás vuelve al explorador. */
    fun openInWeb(id: String, path: String) {
        val session = controller.account(id)?.let(controller.pool::obtain) ?: return
        // Si la web aún no está lista, la posición de entrada es la de cuando por fin navega.
        val back = WebReturn(session.historyIndex())
        visits[id] = back
        session.visit(path) { back.entry = it }
        setVisiting(id, true)
    }

    fun backToExplorer(id: String) = setVisiting(id, false)

    private fun canReturn(id: String) =
        id in _visiting.value && _open.value[id]?.ui?.value?.step.let { it != null && it != Step.ENDED }

    /** Atrás en la web: true si con esto se ha vuelto al explorador. */
    fun backFromWeb(id: String): Boolean {
        if (!canReturn(id)) return false
        val back = visits[id] ?: WebReturn(-1)
        val session = controller.pool.get(id)
        val at = session?.historyIndex() ?: -1
        if (!back.onBack(at)) return false
        // También se deshace la página que se abrió, para que no quede su vista previa debajo.
        if (at == back.entry + 1 && session?.webView?.canGoBack() == true) session.webView.goBack()
        setVisiting(id, false)
        return true
    }

    /** El historial de la web cambió: quizá un «atrás» se saltó la entrada. */
    fun onWebHistory(id: String) {
        val at = controller.pool.get(id)?.historyIndex() ?: return
        if (visits[id]?.onMoved(at) == true && canReturn(id)) setVisiting(id, false)
    }

    private fun setVisiting(id: String, web: Boolean) {
        if (!web) controller.pool.get(id)?.cancelVisit()
        _visiting.value = if (web) _visiting.value + id else _visiting.value - id
        controller.pool.get(id)?.let(controller::applyMediaHold)
    }

    // --- Lo que cada explorador pide a la app ----------------------------------------------

    private inner class Host(private val account: Account, private val session: String) : ExplorerHost {
        override val locked get() = controller.lock.locked.value

        override fun openKeys(userId: Id, sessionSecret: ByteArray) = vault.open(account.id, account.origin, userId, sessionSecret)
        override fun sealKeys(user: SignedIn) = vault.seal(account.id, account.origin, user)
        override fun storeKeys(sealed: ByteArray) = controller.storeKeys(account.id, sealed)

        override fun loadFloors(userId: String) = floors.load(account.id, userId)
        override suspend fun saveFloors(text: String) = withContext(vaultIo) { floors.save(account.id, text) }

        /** Como `Intl.Collator(idioma, { numeric: true, sensitivity: 'base' })`. */
        private val collator by lazy {
            val locale = AppCompatDelegate.getApplicationLocales()[0] ?: Locale.getDefault()
            android.icu.text.Collator.getInstance(locale).apply {
                strength = android.icu.text.Collator.PRIMARY
                (this as? android.icu.text.RuleBasedCollator)?.numericCollation = true
            }
        }

        @Suppress("UNCHECKED_CAST") // Todas las claves salen del mismo comparador.
        override fun sortKey(name: String) = collator.getCollationKey(name) as Comparable<Any>

        override fun canSave(mode: SaveMode): Boolean {
            if (mode != SaveMode.DOWNLOAD || Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q || controller.hasLegacyStoragePermission()) {
                return true
            }
            controller.askLegacyStoragePermission()
            return false
        }

        override fun sink(mode: SaveMode, name: String, mime: String, size: Long): FileSink {
            val app = controller.app
            @Suppress("DEPRECATION")
            val dir = if (mode == SaveMode.DOWNLOAD) Environment.getExternalStorageDirectory() else app.cacheDir
            if (!SaveTargets.hasSpace(dir, size + reserved.values.sum())) throw LoginError("insufficient_storage")
            val type = mime.ifEmpty { MimeTypeMap.getSingleton().getMimeTypeFromExtension(FileKind.extensionOf(name)) ?: "application/octet-stream" }
            val target = if (mode == SaveMode.DOWNLOAD) SaveTargets.download(app, name, type)
            else SaveTargets.cache(app, Id.random().toString(), name)
            return Sink(target, mode, type).also { reserved[it] = size }
        }

        override fun saved(sink: FileSink) {
            val s = sink as Sink
            controller.onSaved(account.id, session, s.mode, s.uri ?: return, s.target.displayName, s.mime, s.target::abort)
        }

        override val origin get() = account.origin
        override fun sessionLost() = controller.onExplorerSessionLost(account)

        override fun copyName(name: String) = controller.app.getString(R.string.explorer_copy_name, name)

        private val generation = queues.open(account.id)
        override suspend fun loadUploads() = withContext(vaultIo) { queues.load(account.id, generation) }
        override suspend fun saveUploads(sealed: ByteArray?) = withContext(vaultIo) { queues.save(account.id, generation, sealed) }
        override fun source(ref: String) = phone.source(ref)
        override fun sweep() = releaseUnused()

        private val treeGeneration = trees.open(account.id)
        private val recentsGeneration = recents.open(account.id)
        private val thumbsGeneration = thumbs.open(account.id)
        override fun loadTree() = try {
            trees.load(account.id, treeGeneration, account.origin, session)
        } catch (_: OutOfMemoryError) {
            null
        }
        override fun saveTree(s: Snapshot) {
            try {
                trees.save(account.id, treeGeneration, account.origin, session, s)
            } catch (_: OutOfMemoryError) {
                // Un árbol enorme en un teléfono justo: se queda la copia anterior.
            }
        }
        override suspend fun loadRecents() = withContext(vaultIo) {
            try {
                recents.load(account.id, recentsGeneration)
            } catch (_: IOException) {
                null
            }
        }
        override suspend fun saveRecents(sealed: ByteArray) {
            withContext(vaultIo) { recents.save(account.id, recentsGeneration, sealed) }
        }
        override fun loadThumb(version: Id) = thumbs.get(account.id, thumbsGeneration, version)
        override fun saveThumb(version: Id, sealed: ByteArray) = thumbs.put(account.id, thumbsGeneration, version, sealed)
        override fun render(open: () -> InputStream) = PhotoRenderer.render(open)

        override fun decoder(): Decoder {
            val app = controller.app
            val screen = app.resources.displayMetrics.let { maxOf(it.widthPixels, it.heightPixels) }
            // El doble de la pantalla, para ampliar; con poca memoria, justo la pantalla.
            val low = app.getSystemService(ActivityManager::class.java).isLowRamDevice
            return IsolatedDecoder(app, (if (low) screen else screen * 2).coerceIn(1024, 4096), if (low) 4_000_000 else 12_000_000)
        }

        override fun playback(reader: ContentReader, video: Boolean, position: Long, listener: Playback.Listener) =
            MediaPlayback(controller.app, reader, video, position, listener)
    }

    private inner class Sink(val target: SaveTarget, val mode: SaveMode, val mime: String) : FileSink {
        @Volatile var uri: android.net.Uri? = null
            private set

        override fun open(): OutputStream {
            val out = target.open()
            return object : java.io.FilterOutputStream(out) {
                override fun write(b: ByteArray, off: Int, len: Int) {
                    out.write(b, off, len)
                    reserved.computeIfPresent(this@Sink) { _, left -> maxOf(0, left - len) }
                }
            }
        }

        override fun commit() {
            uri = target.commit()
            reserved.remove(this)
        }

        override fun abort() {
            reserved.remove(this)
            target.abort()
        }
    }

    private companion object {
        /** Como los WebViews vivos. */
        const val MAX_LIVE = 3
    }
}

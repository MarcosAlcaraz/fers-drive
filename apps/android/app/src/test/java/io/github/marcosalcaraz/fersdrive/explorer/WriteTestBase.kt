package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.CryptoTestBase
import io.github.marcosalcaraz.fersdrive.crypto.Id
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope

@OptIn(ExperimentalCoroutinesApi::class)
abstract class WriteTestBase : CryptoTestBase() {
    internal val drive = FakeDrive()
    internal val host = FakeExplorerHost(drive)

    internal fun TestScope.settle() = testScheduler.runCurrent()

    /** Deja correr las esperas de los reintentos. */
    internal fun TestScope.pass(seconds: Int) {
        testScheduler.advanceTimeBy(seconds * 1000L)
        settle()
    }

    internal fun TestScope.opened(files: CoroutineDispatcher? = null): Explorer {
        host.remember()
        val d = StandardTestDispatcher(testScheduler)
        return Explorer(host, "full", drive, backgroundScope, d, d, files = files ?: d).also {
            host.refs = { it.uploads.refs }
            it.open()
            settle()
        }
    }

    internal fun Explorer.names() = ui.value.rows.map { (it.name as? NodeName.Known)?.name ?: it.name.toString() }
    internal fun Explorer.changeError() = change.value?.error
    internal fun writes(what: String) = drive.writes.count { it.startsWith(what) }
    internal fun only(parent: Id): Id = drive.childrenOf(parent).single()
}

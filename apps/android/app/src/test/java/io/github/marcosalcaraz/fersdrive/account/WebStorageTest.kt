package io.github.marcosalcaraz.fersdrive.account

import io.github.marcosalcaraz.fersdrive.web.AccountSession
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** La app borra datos de la web por su nombre: si allí cambian, aquí hay que cambiarlos. */
class WebStorageTest {
    private fun web(name: String) = File("../../web/src/drive/$name").readText()

    @Test
    fun `los nombres que se borran son los de la web`() {
        val vault = web("localVault.ts")
        assertTrue("DB_NAME = 'fd-local'" in vault && "indexedDB.open(DB_NAME, 1)" in vault)
        assertTrue("STORE = 'records'" in vault && "KEEP_PREFIX = 'fd.local.keep.'" in vault)
        for (name in listOf("'fd-local',1", "'records'", "'fd.local.keep.'")) assertTrue(name in AccountSession.CLEAR_COPIES)
        assertTrue("PREFIX = 'fd.epochs.'" in web("epochMarks.ts") && "`fd.prefsCounter." in web("keyring.ts"))
        for (name in listOf("'fd.epochs.'", "'fd.prefsCounter.'")) assertTrue(name in AccountSession.FORGET_MARKS)
    }
}

package io.github.marcosalcaraz.fersdrive.web

import io.github.marcosalcaraz.fersdrive.crypto.Id
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

@OptIn(ExperimentalCoroutinesApi::class)
class WebStoresTest {
    private val user = Id.parse("11111111-1111-4111-8111-111111111111")
    private val root = Id.parse("22222222-2222-4222-8222-222222222222")

    private fun web(name: String) = File("../../web/src/$name").readText()

    /** La app borra datos de la web por su nombre: si allí cambian, aquí hay que cambiarlos. */
    @Test
    fun `los nombres que se borran son los de la web, y solo lo de ese usuario`() {
        val vault = web("drive/localVault.ts")
        assertTrue("DB_NAME = 'fd-local'" in vault && "indexedDB.open(DB_NAME, 1)" in vault)
        assertTrue("STORE = 'records'" in vault && "KEEP_PREFIX = 'fd.local.keep.'" in vault)
        val copies = WebStores.clearCopies(user)
        for (name in listOf("'fd-local',1", "'records'", "'fd.local.keep.$user'", "IDBKeyRange.bound('$user:','$user:\\uffff')")) assertTrue(name, name in copies)
        assertFalse("clear()" in copies)
        assertTrue("PREFIX = 'fd.epochs.'" in web("drive/epochMarks.ts") && "epochMarks.bind(this.rootId)" in web("drive/store.ts"))
        assertTrue("`fd.prefsCounter.\${userId}`" in web("drive/keyring.ts"))
        for (name in listOf("'fd.epochs.$root'", "'fd.prefsCounter.$user'")) assertTrue(name in WebStores.forgetMarks(user, root))
        val device = web("crypto/device-store.ts")
        assertTrue("DB_NAME = 'fd-device'" in device && "STORE = 'session'" in device && "indexedDB.open(DB_NAME, 1)" in device)
        assertTrue("KEY = 'current'" in device && "userId: string;" in device)
        for (name in listOf("'fd-device',1", "'session'", "s.clear()")) assertTrue(name in WebStores.clearKeys(null, shared = false)!!)
    }

    @Test
    fun `si otra cuenta comparte el almacén solo se borran las claves de este usuario`() {
        val own = WebStores.clearKeys(user, shared = true)!!
        assertFalse("clear()" in own)
        assertTrue("s.get('current')" in own && "if(g.result&&g.result.userId==='$user')s.delete('current')" in own)
        // Sin saber de quién es la cuenta no se toca nada.
        assertNull(WebStores.clearKeys(null, shared = true))
    }

    @Test
    fun `un borrado solo cuenta cuando la base de datos lo confirma`() = runTest {
        fun page(vararg states: String?): suspend (String) -> String? {
            val left = ArrayDeque(states.toList())
            return { script -> if (script == "borra") null else left.removeFirst() }
        }
        assertTrue(WebStores.run("borra", page("\"busy\"", "\"busy\"", "\"ok\"")))
        assertFalse(WebStores.run("borra", page("\"busy\"", "\"error\"")))
        // La página se fue a mitad.
        assertFalse(WebStores.run("borra", page("\"busy\"", "null")))
        // Sin respuesta, o esperando para siempre.
        assertFalse(WebStores.run("borra") { awaitCancellation() })
        assertFalse(WebStores.run("borra") { "\"busy\"" })
        assertEquals(2 * WebStores.LIMIT_MS, testScheduler.currentTime - 200)
    }

    @Test
    fun `las claves se borran desde la página propia, no desde la que hubiera`() = runTest {
        assertTrue("<title>fd-blank</title>" in WebStores.BLANK)
        val titles = ArrayDeque(listOf("\"Fer's Drive\"", "\"\"", "\"fd-blank\""))
        assertTrue(WebStores.awaitBlank { titles.removeFirst() })
        assertFalse(WebStores.awaitBlank { "\"Fer's Drive\"" })
    }
}

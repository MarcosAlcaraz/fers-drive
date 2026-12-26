package io.github.marcosalcaraz.fersdrive

import io.github.marcosalcaraz.fersdrive.web.Fullscreen
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FullscreenTest {
    private val screen = Fullscreen<String>()
    private var hidden = 0

    @Test
    fun `sale una sola vez aunque la web responda pidiendo ocultar`() {
        screen.enter("a", "video", allowed = true) {
            hidden++
            screen.exit("a")
        }
        assertEquals("video", screen.content.value)
        assertTrue(screen.exit())
        assertFalse(screen.exit())
        assertEquals(1, hidden)
        assertNull(screen.content.value)
    }

    @Test
    fun `bloqueada o en segundo plano no se muestra y la web lo sabe`() {
        screen.enter("a", "video", allowed = false) { hidden++ }
        assertNull(screen.content.value)
        assertEquals(1, hidden)
    }

    @Test
    fun `una cuenta no cierra la pantalla completa de otra`() {
        screen.enter("a", "video", allowed = true) { hidden++ }
        assertFalse(screen.exit("b"))
        assertEquals("video", screen.content.value)
        assertTrue(screen.exit("a"))
    }

    @Test
    fun `lo nuevo sustituye a lo anterior y lo avisa`() {
        screen.enter("a", "uno", allowed = true) { hidden++ }
        screen.enter("a", "dos", allowed = true) {}
        assertEquals(1, hidden)
        assertEquals("dos", screen.content.value)
    }
}

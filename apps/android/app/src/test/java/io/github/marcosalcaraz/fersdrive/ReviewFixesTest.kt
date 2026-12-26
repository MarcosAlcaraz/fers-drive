package io.github.marcosalcaraz.fersdrive

import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol
import io.github.marcosalcaraz.fersdrive.core.Labels
import io.github.marcosalcaraz.fersdrive.core.NavigationPolicy
import io.github.marcosalcaraz.fersdrive.core.RateLimiter
import io.github.marcosalcaraz.fersdrive.files.IncomingShares
import io.github.marcosalcaraz.fersdrive.update.UpdateChecker
import io.github.marcosalcaraz.fersdrive.upload.UploadGate
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream

class ReviewFixesTest {
    @Test fun uploadGate() {
        val g = UploadGate(stallMs = 1000)
        assertTrue(g.onProgress(0))
        assertTrue(g.wanted)
        assertFalse(g.stalled(999))
        assertTrue(g.stalled(1000))
        g.onStalled()
        assertFalse(g.wanted)
        assertTrue(g.onProgress(2000))
        // «Detener»: ignora el progreso hasta que acaben las subidas.
        g.onUserStop()
        assertFalse(g.wanted)
        assertFalse(g.onProgress(2500))
        assertFalse(g.stalled(10_000))
        g.onIdle()
        assertTrue(g.onProgress(3000))
    }

    private fun mismatch(block: () -> Unit) {
        try {
            block()
            fail("expected size_mismatch")
        } catch (e: IncomingShares.ReadError) {
            assertEquals("size_mismatch", e.code)
        }
    }

    @Test fun readChunkProbesPastDeclaredSize() {
        val data = ByteArray(10) { it.toByte() }
        val (a, eofA) = IncomingShares.readChunk(ByteArrayInputStream(data), 0, 10, 4)
        assertArrayEquals(data.copyOf(4), a)
        assertFalse(eofA)
        val (b, eofB) = IncomingShares.readChunk(ByteArrayInputStream(data), 0, 10, 512 * 1024)
        assertArrayEquals(data, b)
        assertTrue(eofB)
        // El proveedor declara 8 pero hay 10: no se trunca en silencio.
        mismatch { IncomingShares.readChunk(ByteArrayInputStream(data), 0, 8, 512 * 1024) }
        // Declara 12 pero hay 10.
        mismatch { IncomingShares.readChunk(ByteArrayInputStream(data), 0, 12, 512 * 1024) }
        val (empty, eofE) = IncomingShares.readChunk(ByteArrayInputStream(ByteArray(0)), 0, 0, 10)
        assertEquals(0, empty.size)
        assertTrue(eofE)
    }

    @Test fun releasePageUrl() {
        val repo = "MarcosAlcaraz/fers-drive"
        val tag = "android-v0.2.0"
        assertTrue(UpdateChecker.isReleasePage("https://github.com/$repo/releases/tag/$tag", repo, tag))
        assertFalse(UpdateChecker.isReleasePage("https://github.com/$repo/releases/tag/other", repo, tag))
        assertFalse(UpdateChecker.isReleasePage("https://github.com.evil.example/$repo/releases/tag/$tag", repo, tag))
        assertFalse(UpdateChecker.isReleasePage("https://u:@github.com/$repo/releases/tag/$tag", repo, tag))
        assertFalse(UpdateChecker.isReleasePage("https://github.com:8443/$repo/releases/tag/$tag", repo, tag))
        assertFalse(UpdateChecker.isReleasePage("https://github.com/$repo/releases/tag/$tag/../../x", repo, tag))
        assertFalse(UpdateChecker.isReleasePage("http://github.com/$repo/releases/tag/$tag", repo, tag))
        assertFalse(UpdateChecker.isReleasePage("https://github.com/$repo/releases/tag/$tag?x=1", repo, tag))
    }

    @Test fun rateLimiter() {
        var now = 0L
        val l = RateLimiter(1000) { now }
        assertTrue(l.tryAcquire("a"))
        assertFalse(l.tryAcquire("a"))
        assertTrue(l.tryAcquire("b"))
        now = 999
        assertFalse(l.tryAcquire("a"))
        now = 1000
        assertTrue(l.tryAcquire("a"))
    }

    @Test fun labels() {
        assertEquals("Casa", Labels.clean("  Ca\u202Esa\u0000 "))
        assertNull(Labels.clean("\u200B\u200F"))
        assertEquals(65, Labels.clean("x".repeat(100))!!.length)
    }

    @Test fun peekId() {
        assertEquals("w12", BridgeProtocol.peekId("""{"v":1,"id":"w12","type":"save.chunk"}"""))
        assertNull(BridgeProtocol.peekId("""{"v":1,"type":"hello"}"""))
        assertNull(BridgeProtocol.peekId("""{"id":"bad id"}"""))
    }

    @Test fun externalUrlParser() {
        assertTrue(NavigationPolicy.isExternalOpenAllowed("https://github.com/MarcosAlcaraz"))
        assertFalse(NavigationPolicy.isExternalOpenAllowed("https://user:@github.com/"))
        assertFalse(NavigationPolicy.isExternalOpenAllowed("https:///nohost"))
        assertFalse(NavigationPolicy.isExternalOpenAllowed("HTTP://github.com/"))
        assertFalse(NavigationPolicy.isExternalOpenAllowed("https://exa mple.com/"))
        assertFalse(NavigationPolicy.isExternalOpenAllowed("https://x.example/" + "a".repeat(2048)))
    }
}

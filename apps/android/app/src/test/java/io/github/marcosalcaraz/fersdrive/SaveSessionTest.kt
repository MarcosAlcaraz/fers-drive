package io.github.marcosalcaraz.fersdrive

import io.github.marcosalcaraz.fersdrive.bridge.SaveSession
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayOutputStream

class SaveSessionTest {
    private fun rejected(code: String, block: () -> Unit) {
        try {
            block()
            fail("expected $code")
        } catch (e: SaveSession.Rejected) {
            assertEquals(code, e.code)
        }
    }

    @Test fun assemblesInOrder() {
        val out = ByteArrayOutputStream()
        val s = SaveSession("h", 5, out)
        s.accept(0, byteArrayOf(1, 2))
        s.accept(1, byteArrayOf(3, 4, 5))
        s.finish()
        assertArrayEquals(byteArrayOf(1, 2, 3, 4, 5), out.toByteArray())
    }

    @Test fun rejectsGapsRepeatsAndOverflow() {
        val s = SaveSession("h", 4, ByteArrayOutputStream())
        rejected("out_of_order") { s.accept(1, byteArrayOf(1)) }
        s.accept(0, byteArrayOf(1, 2))
        rejected("out_of_order") { s.accept(0, byteArrayOf(1)) }
        rejected("size_exceeded") { s.accept(1, byteArrayOf(1, 2, 3)) }
        rejected("size_mismatch") { s.finish() }
    }

    @Test fun closedRejectsEverything() {
        val s = SaveSession("h", 0, ByteArrayOutputStream())
        s.finish()
        rejected("closed") { s.accept(0, byteArrayOf(1)) }
        rejected("closed") { s.finish() }
    }
}

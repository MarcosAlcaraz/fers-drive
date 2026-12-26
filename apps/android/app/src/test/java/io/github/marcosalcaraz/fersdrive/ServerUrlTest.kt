package io.github.marcosalcaraz.fersdrive

import io.github.marcosalcaraz.fersdrive.core.ServerUrl
import io.github.marcosalcaraz.fersdrive.core.ServerUrlResult
import io.github.marcosalcaraz.fersdrive.core.ServerUrlResult.Reason
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ServerUrlTest {
    private fun ok(input: String) = (ServerUrl.normalize(input) as ServerUrlResult.Ok).origin
    private fun bad(input: String) = (ServerUrl.normalize(input) as ServerUrlResult.Invalid).reason

    @Test fun addsHttpsAndLowercases() {
        assertEquals("https://drive.example.com", ok("Drive.Example.COM"))
        assertEquals("https://drive.example.com", ok("  https://drive.example.com/  "))
        assertEquals("https://drive.example.com", ok("HTTPS://drive.example.com"))
    }

    @Test fun dropsDefaultPortKeepsOthers() {
        assertEquals("https://drive.example.com", ok("drive.example.com:443"))
        assertEquals("https://drive.example.com:8443", ok("drive.example.com:8443"))
    }

    @Test fun dropsQueryAndFragmentAndTrailingDot() {
        assertEquals("https://drive.example.com", ok("https://drive.example.com/?x=1#y"))
        assertEquals("https://drive.example.com", ok("drive.example.com."))
    }

    @Test fun idnToAscii() {
        assertEquals("https://xn--espaol-zwa.example", ok("español.example"))
    }

    @Test fun rejectsHttpAndOtherSchemes() {
        assertEquals(Reason.HTTPS_REQUIRED, bad("http://drive.example.com"))
        assertEquals(Reason.HTTPS_REQUIRED, bad("ftp://drive.example.com"))
        assertEquals(Reason.HTTPS_REQUIRED, bad("javascript://x"))
    }

    @Test fun rejectsBadInput() {
        assertEquals(Reason.EMPTY, bad("   "))
        assertEquals(Reason.CREDENTIALS, bad("https://user:pw@drive.example.com"))
        assertEquals(Reason.PATH_NOT_ALLOWED, bad("drive.example.com/sub"))
        assertEquals(Reason.MALFORMED, bad("drive example.com"))
        assertEquals(Reason.MALFORMED, bad("https://"))
        assertEquals(Reason.MALFORMED, bad("drive.example.com:99999"))
    }

    @Test fun originOf() {
        assertEquals("https://a.example.com", ServerUrl.originOf("https://A.example.com:443/x?y"))
        assertEquals("http://a.example.com:8080", ServerUrl.originOf("http://a.example.com:8080/"))
        assertNull(ServerUrl.originOf("file:///etc/passwd"))
        assertNull(ServerUrl.originOf("https://u@a.example.com/"))
    }
}

class ServerUrlConsistencyTest {
    @org.junit.Test fun acceptedOriginsAreComparable() {
        for (input in listOf("drive.example.com", "español.example", "a.example.com:8443", "[::1]:8443")) {
            val r = ServerUrl.normalize(input)
            if (r is ServerUrlResult.Ok) org.junit.Assert.assertEquals(r.origin, ServerUrl.originOf(r.origin))
        }
        org.junit.Assert.assertTrue(ServerUrl.normalize("under_score.example.com") is ServerUrlResult.Invalid)
    }
}

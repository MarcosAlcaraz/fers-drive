package io.github.marcosalcaraz.fersdrive

import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol
import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol.Parsed
import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol.Request
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

class BridgeProtocolTest {
    private fun msg(type: String, vararg kv: Pair<String, Any?>): String {
        val o = JSONObject().put("v", 1).put("id", "w1").put("type", type)
        kv.forEach { (k, v) -> o.put(k, v) }
        return o.toString()
    }

    private fun req(raw: String) = (BridgeProtocol.parse(raw) as Parsed.Ok).request
    private fun err(raw: String) = (BridgeProtocol.parse(raw) as Parsed.Error).code

    @Test fun hello() {
        assertTrue(req(msg("hello")) is Request.Hello)
        val r = JSONObject(BridgeProtocol.ok("w1", BridgeProtocol.helloResult("0.1.0", listOf("save"))))
        assertEquals(1, r.getInt("v"))
        assertEquals("w1", r.getString("id"))
        assertTrue(r.getBoolean("ok"))
        assertEquals("android", r.getJSONObject("result").getString("platform"))
    }

    @Test fun dropsWithoutValidId() {
        assertEquals(Parsed.Drop, BridgeProtocol.parse("not json"))
        assertEquals(Parsed.Drop, BridgeProtocol.parse("[1,2]"))
        assertEquals(Parsed.Drop, BridgeProtocol.parse("""{"v":1,"type":"hello"}"""))
        assertEquals(Parsed.Drop, BridgeProtocol.parse("""{"v":1,"id":"","type":"hello"}"""))
        assertEquals(Parsed.Drop, BridgeProtocol.parse("""{"v":1,"id":"${"x".repeat(65)}","type":"hello"}"""))
        assertEquals(Parsed.Drop, BridgeProtocol.parse("x".repeat(BridgeProtocol.MAX_MESSAGE_CHARS + 1)))
        assertEquals(Parsed.Drop, BridgeProtocol.parse(null))
    }

    @Test fun rejectsVersionUnknownTypeAndExtraFields() {
        assertEquals("unsupported_version", err("""{"v":2,"id":"w1","type":"hello"}"""))
        assertEquals("unknown_type", err(msg("fs.delete")))
        // La web nunca elige la dirección de la actualización.
        assertEquals("invalid_request", err(msg("update.open", "url" to "https://evil.example")))
        assertEquals("invalid_request", err(msg("hello", "extra" to 1)))
        assertEquals("invalid_request", err("""{"v":1,"id":"w1"}"""))
    }

    @Test fun saveBegin() {
        val r = req(msg("save.begin", "name" to "foto.jpg", "mime" to "image/JPEG", "size" to 1234, "mode" to "share")) as Request.SaveBegin
        assertEquals("image/jpeg", r.mime)
        assertEquals(1234L, r.size)
        assertEquals(BridgeProtocol.SaveMode.SHARE, r.mode)
        val empty = req(msg("save.begin", "name" to "a", "mime" to "", "size" to 0, "mode" to "download")) as Request.SaveBegin
        assertEquals("application/octet-stream", empty.mime)
        assertEquals("invalid_request", err(msg("save.begin", "name" to "a", "mime" to "x", "size" to 1, "mode" to "open")))
        assertEquals("invalid_request", err(msg("save.begin", "name" to "a", "mime" to "a/b", "size" to -1, "mode" to "open")))
        assertEquals("invalid_request", err(msg("save.begin", "name" to "a", "mime" to "a/b", "size" to 1.5, "mode" to "open")))
        assertEquals("invalid_request", err(msg("save.begin", "name" to "a", "mime" to "a/b", "size" to 1, "mode" to "print")))
        assertEquals("invalid_request", err(msg("save.begin", "name" to "  ", "mime" to "a/b", "size" to 1, "mode" to "open")))
        assertEquals("invalid_request", err(msg("save.begin", "name" to "a".repeat(1025), "mime" to "a/b", "size" to 1, "mode" to "open")))
        assertEquals("invalid_request", err(msg("save.begin", "name" to "a", "mime" to "a/b", "size" to "1", "mode" to "open")))
        assertEquals("invalid_request", err(msg("save.begin", "name" to "a", "mime" to "a/b", "size" to (1L shl 41), "mode" to "open")))
    }

    @Test fun saveChunk() {
        val data = ByteArray(BridgeProtocol.CHUNK_BYTES) { it.toByte() }
        val b64 = Base64.getEncoder().encodeToString(data)
        val r = req(msg("save.chunk", "handle" to "h", "seq" to 0, "dataB64" to b64)) as Request.SaveChunk
        assertArrayEquals(data, r.data)
        // Un mensaje con un trozo completo cabe en el tope.
        assertTrue(msg("save.chunk", "handle" to "h", "seq" to 0, "dataB64" to b64).length < BridgeProtocol.MAX_MESSAGE_CHARS)
        val tooBig = Base64.getEncoder().encodeToString(ByteArray(BridgeProtocol.CHUNK_BYTES + 1))
        assertEquals("invalid_request", err(msg("save.chunk", "handle" to "h", "seq" to 0, "dataB64" to tooBig)))
        assertEquals("invalid_request", err(msg("save.chunk", "handle" to "h", "seq" to 0, "dataB64" to "@@@@")))
        assertEquals("invalid_request", err(msg("save.chunk", "handle" to "h", "seq" to 0, "dataB64" to "abc")))
        assertEquals("invalid_request", err(msg("save.chunk", "handle" to "h", "seq" to 0, "dataB64" to "")))
        assertEquals("invalid_request", err(msg("save.chunk", "handle" to "h", "seq" to -1, "dataB64" to "AA==")))
        assertEquals("invalid_request", err(msg("save.chunk", "handle" to "", "seq" to 0, "dataB64" to "AA==")))
    }

    @Test fun sessionChangedNeverPrintsUser() {
        val r = req(msg("session.changed", "state" to "signed_in", "username" to "ana", "serverName" to "Casa")) as Request.SessionChanged
        assertTrue(r.signedIn)
        assertEquals("ana", r.username)
        assertFalse(r.toString().contains("ana"))
        val out = req(msg("session.changed", "state" to "signed_out")) as Request.SessionChanged
        assertFalse(out.signedIn)
        assertEquals("invalid_request", err(msg("session.changed", "state" to "maybe")))
        assertEquals("invalid_request", err(msg("session.changed", "state" to "signed_in", "username" to 5)))
    }

    @Test fun uploadActivityAndIncoming() {
        val a = req(msg("upload.activity", "active" to true, "done" to 2, "total" to 5)) as Request.UploadActivity
        assertEquals(5L, a.total)
        assertEquals("invalid_request", err(msg("upload.activity", "active" to "yes", "done" to 0, "total" to 0)))
        val r = req(msg("incoming.read", "token" to "t", "offset" to 0, "length" to BridgeProtocol.CHUNK_BYTES)) as Request.IncomingRead
        assertEquals(BridgeProtocol.CHUNK_BYTES, r.length)
        assertEquals("invalid_request", err(msg("incoming.read", "token" to "t", "offset" to 0, "length" to BridgeProtocol.CHUNK_BYTES + 1)))
        assertEquals("invalid_request", err(msg("incoming.read", "token" to "t", "offset" to 0, "length" to 0)))
        assertTrue(req(msg("incoming.done", "batch" to "b")) is Request.IncomingDone)
    }

    @Test fun externalOpenOnlyHttps() {
        assertTrue(req(msg("external.open", "url" to "https://github.com/x")) is Request.ExternalOpen)
        assertEquals("url_not_allowed", err(msg("external.open", "url" to "http://example.com")))
        assertEquals("url_not_allowed", err(msg("external.open", "url" to "intent://x#Intent;end")))
        assertEquals("url_not_allowed", err(msg("external.open", "url" to "javascript:alert(1)")))
    }

    @Test fun errorAndEventShapes() {
        val e = JSONObject(BridgeProtocol.error("w9", "unknown_handle"))
        assertFalse(e.getBoolean("ok"))
        assertEquals("unknown_handle", e.getJSONObject("error").getString("code"))
        val ev = JSONObject(BridgeProtocol.event("incoming.files", JSONObject().put("batch", "b")))
        assertEquals("event", ev.getString("type"))
        assertEquals("incoming.files", ev.getString("event"))
        assertEquals(1, ev.getInt("v"))
    }
}

class BridgeDepthTest {
    @org.junit.Test fun deepNestingIsDroppedWithoutRecursion() {
        val deep = """{"v":1,"id":"w1","type":"hello","x":""" + "[".repeat(200_000) + "]".repeat(200_000) + "}"
        org.junit.Assert.assertEquals(BridgeProtocol.Parsed.Drop, BridgeProtocol.parse(deep))
        // Corchetes dentro de cadenas no cuentan.
        org.junit.Assert.assertTrue(BridgeProtocol.shallow("""{"a":"[[[[[[[[[["}"""))
        org.junit.Assert.assertTrue(BridgeProtocol.shallow("""{"a":"\"[[[[[[["}"""))
    }
}

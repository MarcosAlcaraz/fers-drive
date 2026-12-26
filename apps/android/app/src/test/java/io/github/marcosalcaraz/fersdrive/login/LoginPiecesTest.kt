package io.github.marcosalcaraz.fersdrive.login

import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol
import io.github.marcosalcaraz.fersdrive.crypto.BoxKeyPair
import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.CryptoTestBase
import io.github.marcosalcaraz.fersdrive.crypto.HandoffContext
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.openAppHandoff
import io.github.marcosalcaraz.fersdrive.crypto.sealAppHandoff
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.security.GeneralSecurityException
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

class LoginPiecesTest : CryptoTestBase() {
    @get:Rule val tmp = TemporaryFolder()

    @Test
    fun `entrega - abre la caja de la web y sella igual`() {
        val v = vectors("handoff")
        val keys = BoxKeyPair(v.bytes("recipientPublicKeyHex"), v.bytes("recipientSecretKeyHex"))
        val nonce = v.bytes("nonceHex")
        val origin = v.getString("origin")
        val ctx = HandoffContext(nonce, origin, Id.parse(v.getString("userId")))
        val mk = v.bytes("mkHex")
        assertArrayEquals(mk, openAppHandoff(keys, v.bytes("sealedHex"), ctx))
        val sealed = sealAppHandoff(keys.publicKey, ctx, mk)
        assertEquals(v.bytes("sealedHex").size, sealed.size)
        assertArrayEquals(mk, openAppHandoff(keys, sealed, ctx))
        for (bad in listOf(
            HandoffContext(nonce.flip(0), origin, ctx.userId),
            HandoffContext(nonce, "$origin:8443", ctx.userId),
            HandoffContext(nonce, origin, Ids.user2),
        )) assertCode(CryptoError.Code.CONTEXT_MISMATCH) { openAppHandoff(keys, sealed, bad) }
    }

    @Test
    fun `cookies - no envía la sesión anterior y conserva las recibidas tal cual`() {
        val jar = CookieJar("a=1; __Host-fd_session=vieja; __Host-fd_device=x=y")
        assertEquals("a=1; __Host-fd_device=x=y", jar.header())
        assertFalse(jar.hasSession)
        jar.accept("__Host-fd_session=uno; Path=/; Secure")
        jar.accept("__Host-fd_session=dos; Path=/; Secure; Max-Age=60")
        jar.accept("basura")
        assertTrue(jar.hasSession)
        assertEquals(listOf("__Host-fd_session=dos; Path=/; Secure; Max-Age=60"), jar.received())
        jar.accept(CookieJar.CLEAR_SESSION)
        assertFalse(jar.hasSession)
        assertNull(CookieJar(null).header())
    }

    /** Como el Keystore, pero en memoria. */
    private class MemoryKeys(var broken: Boolean = false) : DeviceKeys {
        val keys = HashMap<String, ByteArray>()
        private fun run(mode: Int, alias: String, iv: ByteArray, data: ByteArray, aad: ByteArray): ByteArray {
            val key = keys[alias] ?: throw GeneralSecurityException()
            return Cipher.getInstance("AES/GCM/NoPadding").run {
                init(mode, SecretKeySpec(key, "AES"), GCMParameterSpec(128, iv))
                updateAAD(aad)
                doFinal(data)
            }
        }
        override fun create(alias: String) {
            if (broken) throw IllegalStateException("keystore")
            keys[alias] = io.github.marcosalcaraz.fersdrive.crypto.randomBytes(32)
        }
        override fun encrypt(alias: String, plain: ByteArray, aad: ByteArray): ByteArray {
            val iv = io.github.marcosalcaraz.fersdrive.crypto.randomBytes(12)
            return iv + run(Cipher.ENCRYPT_MODE, alias, iv, plain, aad)
        }
        override fun decrypt(alias: String, data: ByteArray, aad: ByteArray) =
            run(Cipher.DECRYPT_MODE, alias, data.copyOf(12), data.copyOfRange(12, data.size), aad)
        override fun delete(alias: String) {
            keys.remove(alias)
        }
    }

    @Test
    fun `claves guardadas - solo se abren con su cuenta, origen, usuario y sesión`() {
        val a = "a".repeat(32)
        val b = "b".repeat(32)
        val device = MemoryKeys()
        val vault = KeyVault(tmp.root, device)
        val user = SignedIn(Ids.user, AccountKeys(pattern(32, 1), pattern(32, 2), pattern(32, 3)), pattern(32, 4))
        val sealed = vault.seal(a, ORIGIN, user)!!
        assertNull(vault.open(a, ORIGIN, Ids.user, user.sessionSecret))
        vault.store(a, sealed)
        val back = vault.open(a, ORIGIN, Ids.user, user.sessionSecret)!!
        assertArrayEquals(user.keys.mk, back.mk)
        assertArrayEquals(user.keys.skEnc, back.skEnc)
        assertArrayEquals(user.keys.signSeed, back.signSeed)

        assertNull(vault.open(a, ORIGIN, Ids.user, pattern(32, 5)))
        assertNull(vault.open(a, ORIGIN, Ids.user2, user.sessionSecret))
        assertNull(vault.open(a, "https://otro.example.com", Ids.user, user.sessionSecret))
        vault.store(b, sealed)
        device.keys["fd-keys-$b"] = device.keys["fd-keys-$a"]!!
        assertNull(vault.open(b, ORIGIN, Ids.user, user.sessionSecret))

        vault.retain(setOf(a))
        assertEquals(listOf(a), tmp.root.list()!!.toList())
        assertEquals(setOf("fd-keys-$a"), device.keys.keys)
        assertNotNull(vault.open(a, ORIGIN, Ids.user, user.sessionSecret))
        vault.delete(a)
        assertNull(vault.open(a, ORIGIN, Ids.user, user.sessionSecret))
        assertTrue(device.keys.isEmpty())

        device.broken = true
        assertNull(vault.seal(a, ORIGIN, user))
    }

    @Test
    fun `Turnstile - solo carga el widget y Cloudflare`() {
        for (dedicated in listOf(null, "https://t.example.com")) {
            val page = TurnstilePage(ORIGIN, TurnstileConfig("0xabc", dedicated), "es")
            val frame = dedicated ?: ORIGIN
            assertTrue(page.allows(page.url, true))
            assertFalse(page.allows("$ORIGIN/", true))
            assertTrue(page.allows("$frame/turnstile.html", false))
            assertTrue(page.allows("https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit", false))
            assertFalse(page.allows("$ORIGIN/api/me", false))
            assertFalse(page.allows("$frame/", false))
            assertFalse(page.allows("https://evil.example.com/turnstile.html", false))
            assertFalse(page.allows("http://drive.example.com/turnstile.html", false))
            val html = page.html("n")
            assertTrue(html.contains("$frame/turnstile.html#sitekey=0xabc&amp;origin=https%3A%2F%2Fdrive.example.com&amp;action=login&amp;lang=es"))
            assertTrue(page.headers("n")["Content-Security-Policy"]!!.contains("frame-src $frame;"))
        }
        assertEquals("0.abc-DEF_", TurnstilePage.tokenOf("0.abc-DEF_"))
        for (bad in listOf(null, "", "a b", "x".repeat(4097))) assertNull(TurnstilePage.tokenOf(bad))
    }

    @Test
    fun `puente - mensajes de inicio de sesión estrictos`() {
        val key = encodeB64Url(pattern(32, 9))
        fun parse(rest: String) = BridgeProtocol.parse("""{"v":1,"id":"1",$rest}""")
        fun ok(rest: String) = (parse(rest) as BridgeProtocol.Parsed.Ok).request
        val claim = ok(""""type":"login.claim","nonce":"$key","pk":"$key"""") as BridgeProtocol.Request.LoginClaim
        assertArrayEquals(pattern(32, 9), claim.pk)
        assertTrue((ok(""""type":"login.open","expired":true""") as BridgeProtocol.Request.LoginOpen).expired)
        assertFalse((ok(""""type":"login.finish","nonce":"$key","ok":false""") as BridgeProtocol.Request.LoginFinish).ok)
        for (bad in listOf(
            """"type":"login.open"""",
            """"type":"login.open","expired":"true"""",
            """"type":"login.claim","nonce":"$key"""",
            """"type":"login.claim","nonce":"$key","pk":"${key}A"""",
            """"type":"login.claim","nonce":"$key","pk":"${key.dropLast(1)}="""",
            """"type":"login.finish","nonce":"$key","ok":true,"extra":1""",
        )) assertEquals("invalid_request", (parse(bad) as BridgeProtocol.Parsed.Error).code)
    }
}

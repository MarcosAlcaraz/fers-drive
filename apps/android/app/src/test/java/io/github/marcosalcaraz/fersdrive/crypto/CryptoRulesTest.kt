package io.github.marcosalcaraz.fersdrive.crypto

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError.Code
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** Rechazos: rebajas, manipulación, contexto equivocado y diferencias entre Java y JavaScript. */
class CryptoRulesTest : CryptoTestBase() {
    private val key = pattern(32, 1)
    private val other = pattern(32, 2)

    @Test fun kdfFloorAndCeiling() {
        val salt = ByteArray(16)
        fun reject(code: Code, p: KdfParams) = assertCode(code) { derivePasswordKeys("x", p) }
        reject(Code.KDF_BELOW_FLOOR, KdfParams(65535, 3, salt))
        reject(Code.KDF_BELOW_FLOOR, KdfParams(65536, 2, salt))
        reject(Code.KDF_BELOW_FLOOR, KdfParams(65536, 3, ByteArray(8)))
        reject(Code.KDF_ABOVE_LIMIT, KdfParams(1024 * 1024 + 1, 3, salt))
        reject(Code.KDF_ABOVE_LIMIT, KdfParams(65536, 17, salt))
        reject(Code.KDF_UNSUPPORTED, KdfParams(65536, 3, salt, alg = "argon2i13"))
        reject(Code.KDF_UNSUPPORTED, KdfParams(65536, 3, salt, parallelism = 2))
        assertFalse(KdfParams.new().needsUpgrade())
        assertEquals(16, KdfParams.new().salt.size)
    }

    @Test fun passwordEncodingMatchesTheWeb() {
        assertArrayEquals(passwordBytes("contrase\u00f1a"), passwordBytes("contrasen\u0303a"))
        // TextEncoder cambia un sustituto suelto por U+FFFD (Java pondría «?»).
        assertHex("61efbfbd62", utf8("a\uD83Db"))
        assertHex("efbfbdefbfbd", utf8("\uDE00\uD83D"))
        assertHex("f09f9880", utf8("\uD83D\uDE00"))
    }

    @Test fun envelopeRejects() {
        val aad = contextAad("fd/v1/x")
        val env = sealEnvelope(key, utf8("hola"), aad)
        assertArrayEquals(utf8("hola"), openEnvelope(key, env, aad))
        assertNotEquals(hex(env), hex(sealEnvelope(key, utf8("hola"), aad)))
        for (i in 2 until env.size) assertCode(Code.DECRYPT_FAILED) { openEnvelope(key, env.flip(i), aad) }
        assertCode(Code.UNSUPPORTED_ENVELOPE) { openEnvelope(key, env.flip(0), aad) }
        assertCode(Code.UNSUPPORTED_ENVELOPE) { openEnvelope(key, env.flip(1, 3), aad) }
        assertCode(Code.INVALID_ENVELOPE) { openEnvelope(key, env.copyOf(41), aad) }
        assertCode(Code.DECRYPT_FAILED) { openEnvelope(other, env, aad) }
        assertCode(Code.DECRYPT_FAILED) { openEnvelope(key, env, contextAad("fd/v1/y")) }
        assertThrows(IllegalArgumentException::class.java) { openEnvelope(ByteArray(31), env, aad) }
    }

    @Test fun keyWrapsAreBoundToTheirContext() {
        val nk = generateKey()
        val w = wrapNodeKey(key, nk, Ids.file, Ids.folder, 3)
        assertArrayEquals(nk, unwrapNodeKey(key, w, Ids.file, Ids.folder, 3))
        assertCode(Code.DECRYPT_FAILED) { unwrapNodeKey(key, w, Ids.file, Ids.folder, 4) }
        assertCode(Code.DECRYPT_FAILED) { unwrapNodeKey(key, w, Ids.file, Ids.root, 3) }
        assertCode(Code.DECRYPT_FAILED) { unwrapNodeKey(key, w, Ids.folder, Ids.file, 3) }
        assertCode(Code.DECRYPT_FAILED) { unwrapContentKey(key, w, Ids.file, Ids.folder, 3) }
        val mk = wrapMasterKey(key, nk, Ids.user, MasterKeyKind.PW)
        assertCode(Code.DECRYPT_FAILED) { unwrapMasterKey(key, mk, Ids.user, MasterKeyKind.REC) }
        assertCode(Code.DECRYPT_FAILED) { unwrapMasterKey(key, mk, Ids.user2, MasterKeyKind.PW) }
        // Un sobre auténtico con otra longitud no es una clave.
        val short = sealEnvelope(key, ByteArray(31), Aad.mk(Ids.user, MasterKeyKind.PW))
        assertCode(Code.INVALID_ENVELOPE) { unwrapMasterKey(key, short, Ids.user, MasterKeyKind.PW) }
        assertThrows(IllegalArgumentException::class.java) { wrapNodeKey(key, nk, Ids.file, Ids.folder, -1) }
        assertThrows(IllegalArgumentException::class.java) { wrapNodeKey(key, nk, Ids.file, Ids.folder, 1L shl 32) }
        assertNotEquals(hex(deriveDerivativeKey(key, DerivativeKind.THUMB)), hex(deriveDerivativeKey(key, DerivativeKind.PREVIEW)))
    }

    @Test fun recoveryKeyTyping() {
        val rk = unhex("acb0bcf36c1aecb77a62b0625a7ed0bb")
        val text = "FDRK-NJRB-SWVC-3BPB-EYK2-P1H5-MZPG-QCVC-0TSV"
        assertEquals(text, RecoveryKey.format(rk))
        for (typed in listOf(
            text.lowercase().replace('-', ' '),
            text.removePrefix("FDRK-"),
            text.replace("P1H5", "PIH5").replace("0TSV", "OTSV"),
            text.replace("P1H5", "PlH5"),
            "\u00a0$text\u2003\n",
            text.replace('-', '_'),
        )) assertArrayEquals(typed, rk, RecoveryKey.parse(typed))
        assertCode(Code.RECOVERY_CHECKSUM) { RecoveryKey.parse(text.dropLast(1) + "W") }
        assertCode(Code.INVALID_RECOVERY_KEY) { RecoveryKey.parse(text.dropLast(1)) }
        assertCode(Code.INVALID_RECOVERY_KEY) { RecoveryKey.parse(text.dropLast(1) + "U") }
        assertCode(Code.INVALID_RECOVERY_KEY) { RecoveryKey.parse("") }
        assertCode(Code.INVALID_RECOVERY_KEY) { RecoveryKey.format(ByteArray(15)) }
    }

    @Test fun grants() {
        val owner = Identity.generate()
        val me = Identity.generate()
        val nk = generateKey()
        val sealed = sealNodeKeyForUser(me.enc.publicKey, Ids.folder, 7, nk)
        fun grant(node: Id = Ids.folder, role: GrantRole = GrantRole.READER, epoch: Long = 7, s: ByteArray = sealed) =
            Grant(Ids.grant, node, Ids.user2, role, epoch, 1, s)
        val sig = signGrant(owner.signSeed, grant(), me.enc.publicKey)
        assertArrayEquals(nk, openGrant(me.enc, grant(), sig, owner.signPublicKey))
        fun reject(code: Code, g: Grant, s: ByteArray = sig, keys: BoxKeyPair = me.enc, pk: ByteArray = owner.signPublicKey) =
            assertCode(code) { openGrant(keys, g, s, pk) }
        reject(Code.INVALID_SIGNATURE, grant(role = GrantRole.EDITOR))
        reject(Code.INVALID_SIGNATURE, grant(epoch = 6))
        reject(Code.INVALID_SIGNATURE, grant(s = sealed.flip(60)))
        reject(Code.INVALID_SIGNATURE, grant(), s = sig.flip(0))
        reject(Code.INVALID_SIGNATURE, grant(), s = sig.copyOf(63))
        reject(Code.INVALID_SIGNATURE, grant(), keys = Identity.generate().enc)
        reject(Code.INVALID_SIGNATURE, grant(), pk = me.signPublicKey)
        // Firma válida del dueño sobre un nodo distinto del que va dentro del sobre.
        val wrong = grant(node = Ids.file)
        reject(Code.CONTEXT_MISMATCH, wrong, s = signGrant(owner.signSeed, wrong, me.enc.publicKey))
    }

    @Test fun sealedKeysDoNotCrossUses() {
        val keys = BoxKeyPair.generate()
        val nk = generateKey()
        val req = sealNodeKeyForRequest(keys.publicKey, Ids.file, Ids.request, nk)
        assertArrayEquals(nk, openSealedNodeKeyForRequest(keys, req, Ids.file, Ids.request))
        assertCode(Code.CONTEXT_MISMATCH) { openSealedNodeKeyForRequest(keys, req, Ids.file, Ids.link) }
        assertCode(Code.CONTEXT_MISMATCH) { openSealedNodeKeyForImport(keys, req, Ids.file, Ids.request) }
        assertCode(Code.DECRYPT_FAILED) { openSealedNodeKeyForRequest(keys, req.flip(40), Ids.file, Ids.request) }
        assertCode(Code.DECRYPT_FAILED) { openSealedNodeKeyForRequest(BoxKeyPair.generate(), req, Ids.file, Ids.request) }
        assertCode(Code.INVALID_ENVELOPE) { openSealedNodeKeyForRequest(keys, req.copyOf(49), Ids.file, Ids.request) }
        assertThrows(IllegalArgumentException::class.java) { sealNodeKeyForUser(ByteArray(32), Ids.file, 0, nk) }
    }

    @Test fun fingerprintAndKeySignature() {
        val id = Identity.generate()
        assertTrue(Regex("[0-9A-F]{4}( [0-9A-F]{4}){11}").matches(identityFingerprint(id.signPublicKey, id.enc.publicKey)))
        val sig = signEncryptionKey(id.signSeed, Ids.user, id.enc.publicKey)
        assertFalse(verifyEncryptionKey(id.signPublicKey, Ids.user2, id.enc.publicKey, sig))
        assertFalse(verifyEncryptionKey(id.signPublicKey, Ids.user, id.enc.publicKey.flip(3), sig))
    }

    @Test fun paddingLengths() {
        assertEquals(64, paddedLength(0))
        assertEquals(64, paddedLength(63))
        assertEquals(128, paddedLength(64))
        assertEquals(1024, paddedLength(1023))
        assertEquals(1088, paddedLength(1024))
        // Padmé: valores de la fórmula de metadata.ts.
        assertEquals(listOf(0L, 1L, 2L, 10L, 10L, 5120L, 2621440L), listOf(0L, 1L, 2L, 9L, 10L, 5000L, 2621440L).map(::padme))
        for (n in listOf(0, 1, 63, 64, 1023, 1024, 5000)) {
            val data = pattern(n, n)
            assertArrayEquals(data, unpad(pad(data)))
        }
        // Un claro que acaba en ceros o en 0x80 también vuelve igual.
        assertHex("8000", unpad(pad(unhex("8000"))))
        assertCode(Code.INVALID_METADATA) { unpad(ByteArray(64)) }
        assertCode(Code.INVALID_METADATA) { unpad(pattern(64).also { it[63] = 1 }) }
    }

    @Test fun metadataKeepsUnknownFieldsAndRejectsGarbage() {
        val fields = linkedMapOf("name" to "a/b \"ñ\" 😀", "future" to listOf(1L, 1.5, null, mapOf("x" to true)))
        val meta = decryptNodeMeta(key, Ids.file, encryptNodeMeta(key, Ids.file, NodeMeta(fields)))
        assertEquals(fields, meta.fields)
        fun sealed(raw: ByteArray) = withSubkey(key, Labels.META) { sealEnvelope(it, pad(raw), Aad.meta(Ids.file)) }
        for (bad in listOf("", "{", "[]", "null", "{\"name\":1}", "{\"x\":\"y\"}", "{'name':'a'}", "{\"name\":\"a\"} x")) {
            assertCode(Code.INVALID_METADATA) { decryptNodeMeta(key, Ids.file, sealed(utf8(bad))) }
        }
        assertCode(Code.INVALID_METADATA) { decryptNodeMeta(key, Ids.file, sealed(unhex("7b226e616d65223a22ff227d"))) }
        assertCode(Code.DECRYPT_FAILED) { decryptNodeMeta(key, Ids.folder, sealed(utf8("{\"name\":\"a\"}"))) }

        fun version(raw: String) = withSubkey(key, Labels.VMETA) { sealEnvelope(it, pad(utf8(raw)), Aad.vmeta(Ids.blob)) }
        assertEquals(1000L, decryptVersionMeta(key, Ids.blob, version("{\"size\":1e3}")).size)
        for (bad in listOf("{}", "{\"size\":-1}", "{\"size\":1.5}", "{\"size\":\"1\"}", "{\"size\":9007199254740992}")) {
            assertCode(Code.INVALID_METADATA) { decryptVersionMeta(key, Ids.blob, version(bad)) }
        }
        assertCode(Code.INVALID_METADATA) { VersionMeta(mapOf("size" to MAX_SAFE_INTEGER + 1)) }
    }

    @Test fun prefsCounter() {
        val value = mapOf("contacts" to emptyList<Any>())
        val enc = encryptPrefs(key, Ids.user, Prefs(5, value))
        assertHex("0000000000000005", enc.copyOf(8))
        val back = decryptPrefs(key, Ids.user, enc)
        assertEquals(5L, back.counter)
        assertEquals(value, back.value)
        assertCode(Code.DECRYPT_FAILED) { decryptPrefs(key, Ids.user, enc.flip(7)) }
        assertCode(Code.DECRYPT_FAILED) { decryptPrefs(key, Ids.user2, enc) }
        assertCode(Code.INVALID_ENVELOPE) { decryptPrefs(key, Ids.user, enc.copyOf(8)) }
        assertCode(Code.INVALID_ENVELOPE) { decryptPrefs(key, Ids.user, ByteArray(8) + enc.copyOfRange(8, enc.size)) }
        assertCode(Code.INVALID_ENVELOPE) { decryptPrefs(key, Ids.user, enc.flip(0, 0x80)) }
        val lying = withSubkey(key, Labels.PREFS) {
            concatBytes(u64be(6), sealEnvelope(it, pad(utf8("{\"counter\":5}")), Aad.prefs(Ids.user, 6)))
        }
        assertCode(Code.CONTEXT_MISMATCH) { decryptPrefs(key, Ids.user, lying) }
        assertThrows(IllegalArgumentException::class.java) { encryptPrefs(key, Ids.user, Prefs(0, null)) }
    }

    @Test fun localDataIsBoundToItsPurpose() {
        val enc = encryptLocal(key, Ids.user, LocalPurpose.RECENT, listOf("a"))
        assertEquals(listOf("a"), decryptLocal(key, Ids.user, LocalPurpose.RECENT, enc))
        assertCode(Code.DECRYPT_FAILED) { decryptLocal(key, Ids.user, LocalPurpose.SEARCH_INDEX, enc) }
        assertCode(Code.DECRYPT_FAILED) { decryptLocal(key, Ids.user2, LocalPurpose.RECENT, enc) }
        assertHex("66642f76312f6c6f63616c00" + "0190a1b2c3d47e5f8a9b0c1d2e3f4a5b" + hex(utf8("search-index")), Aad.local(Ids.user, LocalPurpose.SEARCH_INDEX))
    }

    @Test fun linkOwnerCopyAndFragment() {
        val copy = LinkOwnerCopy(generateKey(), generateKey())
        val env = wrapLinkOwnerCopy(key, copy, Ids.link, Ids.file, 2)
        val back = unwrapLinkOwnerCopy(key, env, Ids.link, Ids.file, 2)
        assertArrayEquals(copy.linkSecret, back.linkSecret)
        assertArrayEquals(copy.kLink, back.kLink)
        assertCode(Code.DECRYPT_FAILED) { unwrapLinkOwnerCopy(key, env, Ids.link, Ids.file, 3) }
        val text = encodeFragment(copy.linkSecret)
        assertEquals(43, text.length)
        assertArrayEquals(copy.linkSecret, decodeFragment(text))
        assertCode(Code.INVALID_ENVELOPE) { decodeFragment("$text=") }
        assertCode(Code.INVALID_ENVELOPE) { decodeFragment(text.dropLast(1)) }
        assertCode(Code.INVALID_ENVELOPE) { decodeFragment("+" + text.drop(1)) }
        // Bits sobrantes distintos de cero: dos textos no pueden ser el mismo secreto.
        assertCode(Code.INVALID_ENVELOPE) { decodeFragment("A".repeat(42) + "B") }
    }

    @Test fun requestKeys() {
        val req = BoxKeyPair.generate()
        val env = wrapRequestOwnerKey(key, req.secretKey, Ids.request, Ids.folder, 2)
        assertCode(Code.CONTEXT_MISMATCH) {
            unwrapRequestOwnerKey(key, env, Ids.request, Ids.folder, 2, BoxKeyPair.generate().publicKey)
        }
        assertCode(Code.DECRYPT_FAILED) { unwrapRequestOwnerKey(key, env, Ids.request, Ids.folder, 1, req.publicKey) }
        assertCode(Code.DECRYPT_FAILED) { unwrapRequestOwnerKey(other, env, Ids.request, Ids.folder, 2, req.publicKey) }
        val title = encryptRequestTitle(key, Ids.request, "x")
        assertCode(Code.DECRYPT_FAILED) { decryptRequestTitle(key, Ids.link, title) }
        assertThrows(IllegalArgumentException::class.java) { encryptRequestTitle(key, Ids.request, "x".repeat(201)) }
        for (bad in listOf<Any?>(null, mapOf("title" to 1L), mapOf("title" to "x".repeat(201)))) {
            val enc = withSubkey(key, Labels.REQ_TITLE) { sealJson(it, bad, Aad.reqTitle(Ids.request)) }
            assertCode(Code.INVALID_METADATA) { decryptRequestTitle(key, Ids.request, enc) }
        }
        assertCode(Code.INVALID_ENVELOPE) { RequestFragment.decode(encodeFragment(key)) }
    }

    @Test fun ids() {
        assertEquals("0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", Id.parse("0190A1B2-C3D4-7E5F-8A9B-0C1D2E3F4A5B").toString())
        assertEquals(Ids.user, Id.of(Ids.user.toBytes()))
        assertTrue(Regex("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}").matches(Id.random().toString()))
        for (bad in listOf("", "0190a1b2c3d47e5f8a9b0c1d2e3f4a5b", "../../../../etc/passwd", "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5g")) {
            assertThrows(IllegalArgumentException::class.java) { Id.parse(bad) }
        }
    }

    @Test fun jsonMatchesJavaScript() {
        // Salidas de JSON.stringify en Node.
        val cases = listOf(
            "a/b" to "\"a/b\"",
            "\"\\\b\u000C\n\r\t\u0001\u007f\u2028" to "\"\\\"\\\\\\b\\f\\n\\r\\t\\u0001\u007f\u2028\"",
            "\uD83D" to "\"\\ud83d\"",
            "\uD83D\uDE00" to "\"\uD83D\uDE00\"",
            0.1 to "0.1", -0.0 to "0", 1e21 to "1e+21", 1.5e-7 to "1.5e-7", 1e-6 to "0.000001", 123456789012345680000.0 to "123456789012345680000",
            -1.25e30 to "-1.25e+30", Double.NaN to "null",
        )
        for ((value, text) in cases) assertEquals(text, Json.stringify(value))
        assertEquals("{\"b\":1,\"a\":[true,null]}", Json.stringify(linkedMapOf("b" to 1L, "a" to listOf(true, null))))
        assertThrows(IllegalArgumentException::class.java) { Json.stringify(MAX_SAFE_INTEGER + 1) }
        assertEquals("/\u00f1\uD83D", Json.parse(" \"\\/\\u00F1\\ud83d\" "))
        assertEquals(9007199254740991L, Json.parse("9007199254740991"))
        assertNull(Json.parse("null"))
        assertEquals(mapOf("a" to 2L), Json.parse("{\"a\":1,\"a\":2}"))
        for (bad in listOf("01", "1.", ".5", "+1", "NaN", "[1,]", "{\"a\":1,}", "\"\t\"", "\"\\x\"", "\"\\u12g4\"", "tru", "'a'", "[", "\"", "1 2", "[".repeat(5000))) {
            assertThrows(bad, Json.Invalid::class.java) { Json.parse(bad) }
        }
    }

    @Test fun testHooksAreOnlyForTests() = assertTrue(isTestEnvironment())
}

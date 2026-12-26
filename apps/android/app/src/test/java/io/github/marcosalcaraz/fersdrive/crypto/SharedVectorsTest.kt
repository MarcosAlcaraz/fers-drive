package io.github.marcosalcaraz.fersdrive.crypto

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream

/**
 * Los vectores de `packages/crypto/test-vectors`, reproducidos byte a byte con el mismo RNG
 * determinista y abiertos con su contexto: la app y la web escriben y leen lo mismo.
 */
class SharedVectorsTest : CryptoTestBase() {
    private fun params(o: JSONObject) = KdfParams(o.getLong("memKiB"), o.getLong("iterations"), o.bytes("saltHex"))

    @Test fun kdf() {
        val cases = vectors("kdf").getJSONArray("cases")
        assertEquals(3, cases.length())
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            assertHex(c.getString("prkHex"), argon2id(c.getString("password"), params(c)))
            val keys = derivePasswordKeys(c.getString("password"), params(c))
            assertHex(c.getString("authKeyHex"), keys.authKey)
            assertHex(c.getString("kekPwHex"), keys.kekPw)
        }
    }

    @Test fun recovery() = deterministic("fd-vectors/recovery") {
        val cases = vectors("recovery").getJSONArray("cases")
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val rk = RecoveryKey.generate()
            assertHex(c.getString("rkHex"), rk)
            assertEquals(c.getString("formatted"), RecoveryKey.format(rk))
            assertArrayEquals(rk, RecoveryKey.parse(c.getString("formatted")))
            val keys = RecoveryKey.deriveKeys(rk)
            assertHex(c.getString("recAuthHex"), keys.recAuth)
            assertHex(c.getString("kekRecHex"), keys.kekRec)
        }
    }

    @Test fun envelopesByteForByte() {
        val v = vectors("envelopes")
        val k = v.getJSONObject("keys")
        val e = v.getJSONObject("envelopes")
        val chain = v.getJSONObject("chain")
        val kekPw = derivePasswordKeys(chain.getString("password"), params(chain)).kekPw
        assertHex(k.getString("kekPwHex"), kekPw)
        val seen = mutableSetOf<String>()
        fun same(name: String, value: ByteArray) {
            assertEquals(name, e.getString(name), hex(value))
            seen += name
        }
        // Mismo orden que `buildEnvelopeVectors`: el RNG determinista se consume en secuencia.
        deterministic("fd-vectors/envelopes") {
            val kekRec = generateKey()
            val mk = generateKey()
            val id = Identity.generate()
            val nkRoot = generateKey()
            val nkFolder = generateKey()
            val nkFile = generateKey()
            val cvk = generateKey()
            val req = BoxKeyPair.generate()
            val linkSecret = generateKey()
            mapOf(
                "kekRecHex" to kekRec, "mkHex" to mk, "encSecretKeyHex" to id.enc.secretKey,
                "encPublicKeyHex" to id.enc.publicKey, "signSeedHex" to id.signSeed,
                "signPublicKeyHex" to id.signPublicKey, "nkRootHex" to nkRoot, "nkFolderHex" to nkFolder,
                "nkFileHex" to nkFile, "cvkHex" to cvk, "skReqHex" to req.secretKey, "pkReqHex" to req.publicKey,
                "linkSecretHex" to linkSecret,
            ).forEach { (name, value) -> assertEquals(name, k.getString(name), hex(value)) }

            same("mkPw", wrapMasterKey(kekPw, mk, Ids.user, MasterKeyKind.PW))
            same("mkRec", wrapMasterKey(kekRec, mk, Ids.user, MasterKeyKind.REC))
            same("skEnc", wrapSecretKey(mk, id.enc.secretKey, Ids.user, 1, SecretKeyType.ENC))
            same("skSign", wrapSecretKey(mk, id.signSeed, Ids.user, 1, SecretKeyType.SIGN))
            same("nkRoot", wrapRootNodeKey(mk, nkRoot, Ids.user, Ids.root))
            same("nkFolder", wrapNodeKey(nkRoot, nkFolder, Ids.folder, Ids.root, 0))
            same("nkFile", wrapNodeKey(nkFolder, nkFile, Ids.file, Ids.folder, 3))
            same("cvk", wrapContentKey(nkFile, cvk, Ids.version, Ids.file, 3))
            same("skReq", wrapRequestSecretKey(nkFolder, req.secretKey, Ids.request, Ids.folder))
            same("linkSecret", wrapLinkSecret(nkFile, linkSecret, Ids.link, Ids.file))
            same("metaFolder", encryptNodeMeta(nkFolder, Ids.folder, NodeMeta(linkedMapOf("name" to "Documentos", "type" to "folder"))))
            same(
                "metaFile",
                encryptNodeMeta(
                    nkFile,
                    Ids.file,
                    NodeMeta(linkedMapOf("name" to "informe final ñ.pdf", "type" to "file", "mime" to "application/pdf")),
                ),
            )
            same(
                "vmeta",
                encryptVersionMeta(
                    cvk,
                    Ids.blob,
                    VersionMeta(linkedMapOf("size" to 2621440L, "mtime" to 1766534400000L, "mime" to "application/pdf")),
                ),
            )
        }
        assertEquals(e.keys().asSequence().toSet(), seen)
    }

    @Test fun envelopeAads() {
        val a = vectors("envelopes").getJSONObject("aad")
        val mine = mapOf(
            "mkPw" to Aad.mk(Ids.user, MasterKeyKind.PW),
            "mkRec" to Aad.mk(Ids.user, MasterKeyKind.REC),
            "skEnc" to Aad.sk(Ids.user, 1, SecretKeyType.ENC),
            "skSign" to Aad.sk(Ids.user, 1, SecretKeyType.SIGN),
            "nkRoot" to Aad.nkRoot(Ids.user, Ids.root),
            "nkFolder" to Aad.nk(Ids.folder, Ids.root, 0),
            "nkFile" to Aad.nk(Ids.file, Ids.folder, 3),
            "cvk" to Aad.cvk(Ids.version, Ids.file, 3),
            "skReq" to Aad.req(Ids.request, Ids.folder),
            "linkSecret" to Aad.link(Ids.link, Ids.file),
            "metaFolder" to Aad.meta(Ids.folder),
            "metaFile" to Aad.meta(Ids.file),
            "vmeta" to Aad.vmeta(Ids.blob),
        )
        assertEquals(a.keys().asSequence().toSet(), mine.keys)
        mine.forEach { (name, value) -> assertEquals(name, a.getString(name), hex(value)) }
    }

    @Test fun opensTheWholeChain() {
        val v = vectors("envelopes")
        val k = v.getJSONObject("keys")
        val e = v.getJSONObject("envelopes")
        val mk = unwrapMasterKey(k.bytes("kekPwHex"), e.bytes("mkPw"), Ids.user, MasterKeyKind.PW)
        assertHex(k.getString("mkHex"), mk)
        assertArrayEquals(mk, unwrapMasterKey(k.bytes("kekRecHex"), e.bytes("mkRec"), Ids.user, MasterKeyKind.REC))
        assertHex(k.getString("encSecretKeyHex"), unwrapSecretKey(mk, e.bytes("skEnc"), Ids.user, 1, SecretKeyType.ENC))
        assertHex(k.getString("signSeedHex"), unwrapSecretKey(mk, e.bytes("skSign"), Ids.user, 1, SecretKeyType.SIGN))
        val root = unwrapRootNodeKey(mk, e.bytes("nkRoot"), Ids.user, Ids.root)
        val folder = unwrapNodeKey(root, e.bytes("nkFolder"), Ids.folder, Ids.root, 0)
        val file = unwrapNodeKey(folder, e.bytes("nkFile"), Ids.file, Ids.folder, 3)
        val cvk = unwrapContentKey(file, e.bytes("cvk"), Ids.version, Ids.file, 3)
        assertHex(k.getString("cvkHex"), cvk)
        assertHex(k.getString("skReqHex"), unwrapRequestSecretKey(folder, e.bytes("skReq"), Ids.request, Ids.folder))
        assertHex(k.getString("linkSecretHex"), unwrapLinkSecret(file, e.bytes("linkSecret"), Ids.link, Ids.file))
        assertEquals("Documentos", decryptNodeMeta(folder, Ids.folder, e.bytes("metaFolder")).name)
        val meta = decryptNodeMeta(file, Ids.file, e.bytes("metaFile"))
        assertEquals("informe final ñ.pdf", meta.name)
        assertEquals("application/pdf", meta.fields["mime"])
        val vmeta = decryptVersionMeta(cvk, Ids.blob, e.bytes("vmeta"))
        assertEquals(2621440L, vmeta.size)
        assertEquals(1766534400000L, vmeta.fields["mtime"])
        // La CVK de la cadena descifra los archivos de file.json.
        assertHex(vectors("file").getString("cvkHex"), cvk)
    }

    @Test fun identity() {
        val v = vectors("identity")
        val g = v.getJSONObject("grant")
        deterministic("fd-vectors/identity") {
            val id = Identity.generate()
            assertHex(v.getString("encSecretKeyHex"), id.enc.secretKey)
            assertHex(v.getString("encPublicKeyHex"), id.enc.publicKey)
            assertHex(v.getString("signSeedHex"), id.signSeed)
            assertHex(v.getString("signPublicKeyHex"), id.signPublicKey)
            val sig = signEncryptionKey(id.signSeed, Ids.user, id.enc.publicKey)
            assertHex(v.getString("pkSigHex"), sig)
            assertTrue(verifyEncryptionKey(id.signPublicKey, Ids.user, id.enc.publicKey, sig))
            val sealed = concatBytes(byteArrayOf(1, 2), randomBytes(32 + 52 + 16))
            assertHex(g.getString("sealedHex"), sealed)
            val grant = Grant(Ids.grant, Ids.folder, Ids.user2, GrantRole.EDITOR, 7, 2, sealed)
            val grantSig = signGrant(id.signSeed, grant, id.enc.publicKey)
            assertHex(g.getString("sigHex"), grantSig)
            assertTrue(verifyGrant(id.signPublicKey, grant, id.enc.publicKey, grantSig))
        }
    }

    @Test fun sealed() {
        val v = vectors("sealed")
        val keys = BoxKeyPair.fromSecret(v.bytes("recipientSecretKeyHex"))
        assertHex(v.getString("recipientPublicKeyHex"), keys.publicKey)
        val nk = v.getString("nkHex")
        assertHex(nk, openSealedNodeKeyForUserUnverified(keys, v.getJSONObject("user").bytes("sealedHex"), Ids.folder, 7))
        assertHex(nk, openSealedNodeKeyForRequest(keys, v.getJSONObject("request").bytes("sealedHex"), Ids.file, Ids.request))
        assertHex(nk, openSealedNodeKeyForImport(keys, v.getJSONObject("import").bytes("sealedHex"), Ids.root, Ids.import))
    }

    @Test fun link() {
        val v = vectors("link")
        deterministic("fd-vectors/link") {
            val secret = generateKey()
            val nk = generateKey()
            val salt = randomBytes(16)
            assertHex(v.getString("linkSecretHex"), secret)
            assertHex(v.getString("nkHex"), nk)
            val plain = deriveLinkKeys(secret)
            val p = v.getJSONObject("withPassword")
            assertHex(p.getString("saltHex"), salt)
            val withPw = deriveLinkKeys(secret, p.getString("password"), KdfParams(65536, 3, salt))
            val n = v.getJSONObject("noPassword")
            assertHex(n.getString("kLinkHex"), plain.kLink)
            assertHex(n.getString("wrappedNkHex"), wrapLinkNodeKey(plain.kLink, nk, Ids.link, Ids.file))
            assertHex(p.getString("kLinkHex"), withPw.kLink)
            assertHex(p.getString("linkAuthHex"), withPw.linkAuth)
            assertHex(p.getString("wrappedNkHex"), wrapLinkNodeKey(withPw.kLink, nk, Ids.link, Ids.file))
            assertArrayEquals(nk, unwrapLinkNodeKey(withPw.kLink, p.bytes("wrappedNkHex"), Ids.link, Ids.file))
        }
    }

    @Test fun account() {
        val v = vectors("account")
        val l = v.getJSONObject("link")
        val r = v.getJSONObject("request")
        val local = v.getJSONObject("local")
        val p = v.getJSONObject("prefs")
        deterministic("fd-vectors/account") {
            val mk = generateKey()
            val id = Identity.generate()
            val req = BoxKeyPair.generate()
            val linkSecret = generateKey()
            val kLink = generateKey()
            val cvk = generateKey()
            assertHex(v.getString("mkHex"), mk)
            assertEquals(v.getString("fingerprint"), identityFingerprint(id.signPublicKey, id.enc.publicKey))

            val prefs = Json.parse(p.getString("json"))
            assertEquals(p.getString("json"), Json.stringify(prefs))
            assertHex(p.getString("encHex"), encryptPrefs(mk, Ids.user, Prefs(5, prefs)))
            assertEquals(prefs, decryptPrefs(mk, Ids.user, p.bytes("encHex")).value)
            for ((name, purpose) in listOf("recent" to LocalPurpose.RECENT, "searchIndex" to LocalPurpose.SEARCH_INDEX)) {
                val o = local.getJSONObject(name)
                val value = Json.parse(o.getString("json"))
                assertHex(o.getString("encHex"), encryptLocal(mk, Ids.user, purpose, value))
                assertEquals(value, decryptLocal(mk, Ids.user, purpose, o.bytes("encHex")))
            }

            assertHex(l.getString("ownerCopyHex"), wrapLinkOwnerCopy(mk, LinkOwnerCopy(linkSecret, kLink), Ids.link, Ids.file, 3))
            assertArrayEquals(kLink, unwrapLinkOwnerCopy(mk, l.bytes("ownerCopyHex"), Ids.link, Ids.file, 3).kLink)

            assertHex(r.getString("ownerKeyHex"), wrapRequestOwnerKey(mk, req.secretKey, Ids.request, Ids.folder, 2))
            val opened = unwrapRequestOwnerKey(mk, r.bytes("ownerKeyHex"), Ids.request, Ids.folder, 2, r.bytes("pkReqHex"))
            assertArrayEquals(req.secretKey, opened.secretKey)
            val secret = requestFragmentSecret(req.secretKey)
            assertEquals(r.getString("fragment"), RequestFragment(req.publicKey, secret).encode())
            assertArrayEquals(secret, RequestFragment.decode(r.getString("fragment")).reqSecret)
            assertHex(r.getString("authHex"), requestAuth(secret))
            assertHex(r.getString("encTitleHex"), encryptRequestTitle(secret, Ids.request, r.getString("title")))
            assertEquals(r.getString("title"), decryptRequestTitle(secret, Ids.request, r.bytes("encTitleHex")))

            val d = v.getJSONObject("derivatives")
            assertHex(d.getString("cvkHex"), cvk)
            assertHex(d.getString("thumbHex"), deriveDerivativeKey(cvk, DerivativeKind.THUMB))
            assertHex(d.getString("previewHex"), deriveDerivativeKey(cvk, DerivativeKind.PREVIEW))
        }
        val sizes = v.getJSONArray("padme")
        for (i in 0 until sizes.length()) {
            assertEquals(sizes.getJSONArray(i).getLong(1), padme(sizes.getJSONArray(i).getLong(0)))
        }
    }

    @Test fun files() {
        val v = vectors("file")
        val cases = v.getJSONArray("cases")
        assertEquals(10, cases.length())
        deterministic("fd-vectors/file") {
            for (i in 0 until cases.length()) {
                val c = cases.getJSONObject(i)
                val name = c.getString("name")
                val size = c.getInt("plainSize")
                val padding = c.getBoolean("padding")
                val keys = ContentKeys(v.bytes("cvkHex"), Id.parse(v.getString("blobId")), c.getInt("chunkLog2"))
                val plain = pattern(size, c.getInt("patternSalt"))
                val out = ByteArrayOutputStream()
                assertEquals(size.toLong(), encryptStream(keys, ByteArrayInputStream(plain), out, padding))
                val blob = out.toByteArray()
                assertEquals(name, c.getInt("cipherSize"), blob.size)
                assertEquals(name, c.getString("headerHex"), hex(blob.copyOf(HEADER_BYTES)))
                assertEquals(name, c.getString("blobSha256"), sha256(blob))
                if (c.has("blobHex")) assertEquals(name, c.getString("blobHex"), hex(blob))
                val back = ByteArrayOutputStream()
                decryptStream(keys, ByteArrayInputStream(blob), back, realSize = size.toLong())
                assertArrayEquals(name, plain, back.toByteArray())
            }
        }
    }
}

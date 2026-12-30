package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.BoxKeyPair
import io.github.marcosalcaraz.fersdrive.crypto.CryptoTestBase
import io.github.marcosalcaraz.fersdrive.crypto.Grant
import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.Json
import io.github.marcosalcaraz.fersdrive.crypto.KdfParams
import io.github.marcosalcaraz.fersdrive.crypto.LinkOwnerCopy
import io.github.marcosalcaraz.fersdrive.crypto.Prefs
import io.github.marcosalcaraz.fersdrive.crypto.RequestFragment
import io.github.marcosalcaraz.fersdrive.crypto.deriveLinkKeys
import io.github.marcosalcaraz.fersdrive.crypto.encodeFragment
import io.github.marcosalcaraz.fersdrive.crypto.encryptPrefs
import io.github.marcosalcaraz.fersdrive.crypto.encryptRequestTitle
import io.github.marcosalcaraz.fersdrive.crypto.identityFingerprint
import io.github.marcosalcaraz.fersdrive.crypto.openGrant
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.crypto.requestAuth
import io.github.marcosalcaraz.fersdrive.crypto.requestFragmentSecret
import io.github.marcosalcaraz.fersdrive.crypto.sealNodeKeyForUser
import io.github.marcosalcaraz.fersdrive.crypto.signGrant
import io.github.marcosalcaraz.fersdrive.crypto.signPublicKeyFromSeed
import io.github.marcosalcaraz.fersdrive.crypto.wrapLinkNodeKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapLinkOwnerCopy
import io.github.marcosalcaraz.fersdrive.crypto.wrapRequestOwnerKey
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

/**
 * Lo que la app da a otros: permiso, enlaces, solicitud y llavero. `android-share.json` lo abre
 * `packages/crypto/test/vectors.test.ts` con el código de la web. El sobre sellado lleva azar de libsodium y se
 * guarda una vez; lo demás se reproduce byte a byte. Con FD_WRITE_VECTORS=1 se regenera.
 */
class ShareVectorsTest : CryptoTestBase() {
    private val file = File(System.getProperty("fd.cryptoVectors")!!, "android-share.json")

    private fun build(): LinkedHashMap<String, Any?> = deterministic("fd-vectors/android-share") {
        val mk = randomBytes(32)
        val nk = randomBytes(32)
        val seed = randomBytes(32)
        val grantee = BoxKeyPair.fromSecret(randomBytes(32))
        val pkSign = signPublicKeyFromSeed(seed)
        val sealed = sealNodeKeyForUser(grantee.publicKey, Ids.folder, 4, nk)
        val grant = Grant(Ids.grant, Ids.folder, Ids.user2, GrantRole.EDITOR, 4, 2, sealed)
        val links = listOf(null, "contraseña del enlace 😀").map { password ->
            val secret = randomBytes(32)
            val kdf = password?.let { KdfParams(65536, 3, randomBytes(16)) }
            val keys = deriveLinkKeys(secret, password, kdf)
            linkedMapOf<String, Any?>(
                "fragment" to encodeFragment(secret), "password" to password, "saltHex" to kdf?.let { hex(it.salt) },
                "linkAuthHex" to hex(keys.linkAuth), "wrappedNkHex" to hex(wrapLinkNodeKey(keys.kLink, nk, Ids.link, Ids.folder)),
                "ownerCopyHex" to hex(wrapLinkOwnerCopy(mk, LinkOwnerCopy(secret, keys.kLink), Ids.link, Ids.folder, 4)),
            )
        }
        val req = BoxKeyPair.fromSecret(randomBytes(32))
        val reqSecret = requestFragmentSecret(req.secretKey)
        val prefs = KeyringPrefs.parse(null).apply {
            contacts[Ids.user2.toString()] = KeyringPrefs.Contact(
                "ana", encodeB64Url(pkSign), encodeB64Url(grantee.publicKey), identityFingerprint(pkSign, grantee.publicKey), true, "2026-01-02T03:04:05.678Z",
            )
            rotations[Ids.folder] = KeyringPrefs.Intent(listOf(Ids.grant.toString()), "revoke", "2026-01-02T03:04:05.678Z")
            grants[Ids.grant] = KeyringPrefs.GrantRecord(Ids.folder, Ids.user2.toString())
            grants[Ids.link] = KeyringPrefs.GrantRecord(Ids.folder, "link:${Ids.link}")
            addGone(Ids.request)
            raise(Ids.folder, 4)
        }.toJson()
        linkedMapOf(
            "note" to "Escrito por la app Android; lo reproduce ShareVectorsTest y lo abre vectors.test.ts.",
            "mkHex" to hex(mk), "nkHex" to hex(nk), "epoch" to 4L, "signPublicKeyHex" to hex(pkSign),
            "granteeSecretKeyHex" to hex(grantee.secretKey), "granteePublicKeyHex" to hex(grantee.publicKey),
            "grant" to linkedMapOf(
                "role" to "editor", "granteeKeyVersion" to 2L, "sealedHex" to hex(sealed),
                "signatureHex" to hex(signGrant(seed, grant, grantee.publicKey)),
            ),
            "links" to links,
            "request" to linkedMapOf(
                "title" to "Fotos del viaje ñ", "fragment" to RequestFragment(req.publicKey, reqSecret).encode(),
                "encTitleHex" to hex(encryptRequestTitle(reqSecret, Ids.request, "Fotos del viaje ñ")), "reqAuthHex" to hex(requestAuth(reqSecret)),
                "ownerKeyHex" to hex(wrapRequestOwnerKey(mk, req.secretKey, Ids.request, Ids.folder, 4)),
            ),
            "keyring" to linkedMapOf("encHex" to hex(encryptPrefs(mk, Ids.user, Prefs(9, prefs))), "counter" to 9L, "prefs" to prefs),
        )
    }

    @Test fun `lo que la app comparte se reproduce byte a byte`() {
        val built = build()
        if (System.getenv("FD_WRITE_VECTORS") == "1") file.writeText(Json.stringify(built) + "\n")
        val stored = JSONObject(file.readText())
        val again = JSONObject(Json.stringify(built))
        val saved = stored.getJSONObject("grant")
        // Del permiso, solo lo que no depende del azar; el guardado se abre.
        again.put("grant", saved)
        assertEquals(stored.toString(), again.toString())
        val grant = Grant(Ids.grant, Ids.folder, Ids.user2, GrantRole.EDITOR, 4, 2, saved.bytes("sealedHex"))
        val nk = openGrant(BoxKeyPair.fromSecret(stored.bytes("granteeSecretKeyHex")), grant, saved.bytes("signatureHex"), stored.bytes("signPublicKeyHex"))
        assertArrayEquals(stored.bytes("nkHex"), nk)
    }
}

package io.github.marcosalcaraz.fersdrive.crypto

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** Vectores públicos: RFC 5869, draft-irtf-cfrg-xchacha, RFC 7748, RFC 8032 y AES-GCM (NIST). */
class KnownVectorsTest : CryptoTestBase() {
    @Test fun hkdfRfc5869() {
        val ikm = ByteArray(22) { 0x0b }
        assertHex(
            "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
            hkdfSha256(ikm, unhex("000102030405060708090a0b0c"), unhex("f0f1f2f3f4f5f6f7f8f9"), 42),
        )
        assertHex(
            "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8",
            hkdfSha256(ikm, ByteArray(0), ByteArray(0), 42),
        )
    }

    @Test fun xchacha20Poly1305() {
        val key = unhex("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f")
        val nonce = unhex("404142434445464748494a4b4c4d4e4f5051525354555657")
        val aad = unhex("50515253c0c1c2c3c4c5c6c7")
        val pt = utf8(
            "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, " +
                "sunscreen would be it.",
        )
        val out = ByteArray(pt.size + 16)
        val s = SodiumProvider.sodium
        assertEquals(
            0,
            s.crypto_aead_xchacha20poly1305_ietf_encrypt(
                out, null, pt, pt.size.toLong(), aad, aad.size.toLong(), null, nonce, key,
            ),
        )
        assertHex(
            "bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb731c7f1b0b4aa6440bf3a82f4eda7e39" +
                "ae64c6708c54c216cb96b72e1213b4522f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff9" +
                "21f9664c97637da9768812f615c68b13b52ec0875924c1c7987947deafd8780acf49",
            out,
        )
    }

    @Test fun x25519() {
        val a = BoxKeyPair.fromSecret(unhex("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a"))
        val b = BoxKeyPair.fromSecret(unhex("5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb"))
        assertHex("8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a", a.publicKey)
        assertHex("de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f", b.publicKey)
    }

    @Test fun ed25519() {
        val cases = listOf(
            listOf(
                "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
                "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
                "",
                "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46b" +
                    "d25bf5f0595bbe24655141438e7a100b",
            ),
            listOf(
                "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
                "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
                "72",
                "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c" +
                    "387b2eaeb4302aeeb00d291612bb0c00",
            ),
        )
        for ((seed, pk, msg, sig) in cases) {
            assertHex(pk, signPublicKeyFromSeed(unhex(seed)))
            assertHex(sig, signDetached(unhex(seed), unhex(msg)))
            assertTrue(verifyDetached(unhex(pk), unhex(msg), unhex(sig)))
        }
    }

    @Test fun aesGcm() {
        fun gcm(key: String, iv: String, pt: String, aad: String): String {
            fun cipher(mode: Int) = Cipher.getInstance("AES/GCM/NoPadding").apply {
                init(mode, SecretKeySpec(unhex(key), "AES"), GCMParameterSpec(128, unhex(iv)))
                updateAAD(unhex(aad))
            }
            val out = cipher(Cipher.ENCRYPT_MODE).doFinal(unhex(pt))
            assertArrayEquals(unhex(pt), cipher(Cipher.DECRYPT_MODE).doFinal(out))
            return hex(out)
        }
        val zero = "00".repeat(32)
        assertEquals("530f8afbc74536b9a963b4f1c4cb738b", gcm(zero, "00".repeat(12), "", ""))
        assertEquals(
            "cea7403d4d606b6e074ec5d3baf39d18d0d1c8a799996bf0265b98b5d48ab919",
            gcm(zero, "00".repeat(12), "00".repeat(16), ""),
        )
        assertEquals(
            "522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838" +
                "c5f61e6393ba7a0abcc9f66276fc6ece0f4e1768cddf8853bb2d551b",
            gcm(
                "feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308",
                "cafebabefacedbaddecaf888",
                "d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525" +
                    "b16aedf5aa0de657ba637b39",
                "feedfacedeadbeeffeedfacedeadbeefabaddad2",
            ),
        )
    }
}

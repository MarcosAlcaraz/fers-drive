package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.ContentKeys
import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.blake2b
import io.github.marcosalcaraz.fersdrive.crypto.contextAad
import io.github.marcosalcaraz.fersdrive.crypto.decryptStream
import io.github.marcosalcaraz.fersdrive.crypto.encryptStream
import io.github.marcosalcaraz.fersdrive.crypto.hkdfSha256
import io.github.marcosalcaraz.fersdrive.crypto.memzero
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.crypto.utf8
import io.github.marcosalcaraz.fersdrive.login.DeviceKeys
import io.github.marcosalcaraz.fersdrive.login.KeystoreDeviceKeys
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.security.GeneralSecurityException

/** Lo último sincronizado de una cuenta. Lleva nombres, pero ninguna clave. */
class Snapshot(
    val userId: Id,
    val rootId: Id,
    val since: Long,
    val nodes: List<Pair<DriveNode, String?>>,
    val grants: List<Received>,
) {
    fun encode(): ByteArray {
        val bytes = ByteArrayOutputStream(64 + nodes.size * 400)
        val out = DataOutputStream(bytes)
        fun id(id: Id) = out.write(id.toBytes())
        fun optional(id: Id?) {
            out.writeBoolean(id != null)
            id?.let(::id)
        }
        fun short(b: ByteArray) {
            out.writeShort(b.size)
            out.write(b)
        }
        out.writeByte(VERSION)
        id(userId)
        id(rootId)
        out.writeLong(since)
        out.writeInt(nodes.size)
        for ((n, name) in nodes) {
            id(n.id)
            optional(n.parent)
            out.writeByte(
                (if (n.folder) 1 else 0) or (if (n.starred) 2 else 0) or (if (n.shared) 4 else 0) or
                    (if (n.trashed) 8 else 0) or (if (n.foreign) 16 else 0) or (if (name != null) 32 else 0),
            )
            short(n.encMeta)
            short(n.wrappedKey)
            out.writeByte(n.wrapKind.ordinal)
            optional(n.wrapRef)
            out.writeLong(n.epoch)
            optional(n.version)
            out.writeLong(n.cipherBytes)
            out.writeLong(n.updatedAt)
            out.writeLong(n.changeSeq)
            out.writeLong(n.trashedAt)
            out.writeLong(n.createdAt)
            name?.let { short(utf8(it)) }
        }
        out.writeInt(grants.size)
        for (g in grants) {
            id(g.id)
            id(g.node)
            out.writeByte(g.role.ordinal)
            out.writeLong(g.epoch)
            short(g.sealed)
            short(g.signature)
            id(g.owner.id)
            short(utf8(g.owner.username))
            short(g.owner.pkEnc)
            short(g.owner.pkSign)
            short(g.owner.pkSig)
        }
        return bytes.toByteArray()
    }

    companion object {
        /** La 2 no llegó a publicarse y hubo dos distintas: se descarta. */
        private const val VERSION = 3

        /** null si no es de esta versión de la app o no está entera. */
        fun decode(data: ByteArray): Snapshot? = try {
            val input = DataInputStream(ByteArrayInputStream(data))
            fun id() = Id.of(ByteArray(16).also(input::readFully))
            fun optional() = if (input.readBoolean()) id() else null
            fun short() = ByteArray(input.readUnsignedShort()).also(input::readFully)
            fun count(max: Int) = input.readInt().also { require(it in 0..max) }
            val version = input.readByte().toInt()
            require(version == 1 || version == VERSION)
            val user = id()
            val root = id()
            // La 1 no llevaba fechas ni a qué solicitud va sellado cada recibido: se enseña igual, y se pide todo otra vez para tenerlo.
            val since = input.readLong().let { if (version == 1) 0 else it }
            fun date() = if (version == 1) 0 else input.readLong()
            val nodes = List(count(DriveTree.MAX_NODES)) {
                val nodeId = id()
                val parent = optional()
                val flags = input.readByte().toInt()
                val meta = short()
                val key = short()
                val kind = WrapKind.entries[input.readByte().toInt()]
                val ref = if (version == 1) null else optional()
                val node = DriveNode(
                    nodeId, parent, flags and 1 != 0, meta, key, kind, input.readLong(),
                    optional(), input.readLong(), flags and 2 != 0, flags and 4 != 0, flags and 8 != 0, input.readLong(), input.readLong(),
                    flags and 16 != 0, ref, date(), date(),
                )
                node to if (flags and 32 != 0) String(short(), Charsets.UTF_8) else null
            }
            val grants = List(count(DriveApi.PAGE)) {
                Received(
                    id(), id(), GrantRole.entries[input.readByte().toInt()], input.readLong(), short(), short(),
                    Owner(id(), String(short(), Charsets.UTF_8), short(), short(), short()),
                )
            }
            require(input.read() < 0)
            Snapshot(user, root, since, nodes, grants)
        } catch (_: IOException) {
            null
        } catch (_: IllegalArgumentException) {
            null
        } catch (_: IndexOutOfBoundsException) {
            null
        }
    }
}

/**
 * Copia cifrada del árbol de cada cuenta. Se abre sin red: su clave sale de un secreto nuevo en cada
 * guardado, que envuelve el Keystore, y de la cuenta, el servidor y la sesión. Formato:
 * `u16 longitud ‖ secreto envuelto ‖ blob(16) ‖ archivo cifrado` (docs/criptografia.md §2.3).
 * Bloquea: fuera del hilo principal, salvo [open] y [forget].
 */
class TreeCache(files: AccountFiles, private val device: DeviceKeys = KeystoreDeviceKeys) {
    private val files = SessionFiles(files)

    private fun alias(accountId: String) = "fd-tree-$accountId"

    private fun context(accountId: String, origin: String, session: String) =
        contextAad("fd/v1/app-tree", blake2b(32, utf8(accountId)), blake2b(32, utf8(origin)), blake2b(32, utf8(session)))

    private fun keys(secret: ByteArray, context: ByteArray, blob: Id): ContentKeys {
        val key = hkdfSha256(secret, ByteArray(0), context, 32)
        try {
            return ContentKeys(key, blob)
        } finally {
            memzero(key)
        }
    }

    fun open(id: String): Int = files.open(id)
    fun forget(id: String) = files.forget(id)

    /** null si no hay, está dañada o es de otra cuenta, servidor o sesión: entonces se borra. */
    fun load(id: String, generation: Int, origin: String, session: String): Snapshot? {
        val data = try {
            files.load(id, generation)
        } catch (_: IOException) {
            null
        } ?: return null
        val snapshot = read(data, id, context(id, origin, session))
        if (snapshot == null) files.save(id, generation, null)
        return snapshot
    }

    private fun read(data: ByteArray, id: String, context: ByteArray): Snapshot? {
        var secret: ByteArray? = null
        try {
            val input = DataInputStream(ByteArrayInputStream(data))
            val wrapped = ByteArray(input.readUnsignedShort()).also(input::readFully)
            val blob = Id.of(ByteArray(16).also(input::readFully))
            secret = device.decrypt(alias(id), wrapped, context)
            val out = ByteArrayOutputStream(data.size)
            // Lo descifrado solo se mira si termina bien.
            keys(secret, context, blob).use { decryptStream(it, input, out) }
            return Snapshot.decode(out.toByteArray())
        } catch (_: IOException) {
        } catch (_: CryptoError) {
        } catch (_: GeneralSecurityException) {
        } catch (_: RuntimeException) {
            // El Keystore de algunos fabricantes lanza otras cosas.
        } finally {
            memzero(secret)
        }
        return null
    }

    fun save(id: String, generation: Int, origin: String, session: String, s: Snapshot): Boolean {
        val plain = s.encode()
        if (plain.size > MAX_BYTES) return files.save(id, generation, null)
        val context = context(id, origin, session)
        val secret = randomBytes(32)
        val sealed = try {
            val wrapped = wrap(id, secret, context) ?: return false
            val blob = Id.random()
            val bytes = ByteArrayOutputStream(plain.size + plain.size / 1000 + 1024)
            val out = DataOutputStream(bytes)
            out.writeShort(wrapped.size)
            out.write(wrapped)
            out.write(blob.toBytes())
            keys(secret, context, blob).use { encryptStream(it, ByteArrayInputStream(plain), out) }
            bytes.toByteArray()
        } finally {
            memzero(secret, plain)
        }
        return files.save(id, generation, sealed)
    }

    /** La clave del dispositivo se crea la primera vez. */
    private fun wrap(id: String, secret: ByteArray, context: ByteArray): ByteArray? {
        for (create in listOf(false, true)) {
            try {
                if (create) device.create(alias(id))
                val wrapped = device.encrypt(alias(id), secret, context)
                // Hay teléfonos con un Keystore que cifra y luego no abre.
                if (device.decrypt(alias(id), wrapped, context).contentEquals(secret)) return wrapped
            } catch (_: GeneralSecurityException) {
            } catch (_: RuntimeException) {
            }
        }
        return null
    }

    /** Tras [forget]: la copia y su clave. */
    fun purge(id: String) {
        files.purge(id)
        if (id in files.ids()) return
        try {
            device.delete(alias(id))
        } catch (_: Exception) {
            // Sin el archivo, la clave que quede no abre nada.
        }
    }

    fun retain(ids: Set<String>) = (files.ids() - ids).forEach {
        files.forget(it)
        purge(it)
    }

    private companion object {
        const val MAX_BYTES = 64 * 1024 * 1024
    }
}

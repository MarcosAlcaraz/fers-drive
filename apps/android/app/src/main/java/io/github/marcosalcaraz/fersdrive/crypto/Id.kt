package io.github.marcosalcaraz.fersdrive.crypto

/**
 * Identificador (usuario, nodo, versión, blob, enlace…): UUID de 16 bytes. En AAD y cargas selladas
 * va siempre como 16 bytes, así las concatenaciones tienen campos de longitud fija.
 */
class Id private constructor(private val raw: ByteArray) {
    internal fun toBytes(): ByteArray = raw.copyOf()

    override fun toString(): String {
        val h = buildString(32) {
            for (b in raw) append(HEX[b.toInt() shr 4 and 0xf]).append(HEX[b.toInt() and 0xf])
        }
        return "${h.take(8)}-${h.substring(8, 12)}-${h.substring(12, 16)}-${h.substring(16, 20)}-${h.substring(20)}"
    }

    override fun equals(other: Any?): Boolean = other is Id && raw.contentEquals(other.raw)
    override fun hashCode(): Int = raw.contentHashCode()

    companion object {
        private const val HEX = "0123456789abcdef"
        private val UUID_RE = Regex("^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$")

        fun parse(text: String): Id {
            require(UUID_RE.matches(text)) { "id: se esperaba un UUID" }
            val hex = text.replace("-", "")
            return Id(ByteArray(16) { hex.substring(it * 2, it * 2 + 2).toInt(16).toByte() })
        }

        fun of(bytes: ByteArray): Id {
            require(bytes.size == 16) { "id: se esperaban 16 bytes" }
            return Id(bytes.copyOf())
        }

        /** UUID v4 aleatorio (p. ej. `blobId` de un contenido cifrado nuevo). */
        fun random(): Id {
            val b = randomBytes(16)
            b[6] = ((b[6].toInt() and 0x0f) or 0x40).toByte()
            b[8] = ((b[8].toInt() and 0x3f) or 0x80).toByte()
            return Id(b)
        }
    }
}

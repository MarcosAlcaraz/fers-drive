package io.github.marcosalcaraz.fersdrive.bridge

import java.io.IOException
import java.io.OutputStream

/**
 * Ensambla un archivo a partir de trozos en orden (`save.chunk`). Rechaza huecos o repeticiones
 * en `seq` y cualquier byte que supere el tamaño declarado; `finish` exige el tamaño exacto.
 */
class SaveSession(
    val handle: String,
    val declaredSize: Long,
    private val out: OutputStream,
) {
    var nextSeq: Long = 0
        private set
    var written: Long = 0
        private set
    var closed = false
        private set

    class Rejected(val code: String) : Exception(code)

    @Throws(Rejected::class, IOException::class)
    fun accept(seq: Long, data: ByteArray) {
        if (closed) throw Rejected("closed")
        if (seq != nextSeq) throw Rejected("out_of_order")
        if (written + data.size > declaredSize) throw Rejected("size_exceeded")
        out.write(data)
        written += data.size
        nextSeq++
    }

    @Throws(Rejected::class, IOException::class)
    fun finish() {
        if (closed) throw Rejected("closed")
        if (written != declaredSize) throw Rejected("size_mismatch")
        closed = true
        out.flush()
        out.close()
    }

    fun close() {
        if (closed) return
        closed = true
        try {
            out.close()
        } catch (_: IOException) {
        }
    }
}

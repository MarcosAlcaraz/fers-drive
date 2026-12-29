package io.github.marcosalcaraz.fersdrive.viewer

import io.github.marcosalcaraz.fersdrive.explorer.DecodeError
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Lo que va por las tuberías entre la app y el proceso que decodifica. La app no se fía de lo que vuelve:
 * si el archivo se hizo con ese proceso, lo más que puede hacer es enseñar otros píxeles.
 */
internal object DecoderWire {
    const val IMAGE = 1
    const val PDF = 2
    const val PAGE = 3
    const val KILL = 4

    const val OK = 1

    /** Lo más que se espera entre dos fotogramas. */
    const val MAX_FRAME_MS = 60_000L

    /** Detrás del archivo, cuando ya está entero y comprobado. */
    const val COMMIT = 0x5a

    private val CODES = mapOf(2 to "damaged", 3 to "too_large", 4 to "password")

    fun codeOf(e: Throwable): Int = when (e) {
        is DecodeError -> CODES.entries.firstOrNull { it.value == e.code }?.key ?: 2
        is OutOfMemoryError -> 3
        else -> 2
    }

    /** Cuerpo de [size] bytes que no vale hasta su [COMMIT]; null si falta algo. Reserva solo lo que se le dijo. */
    fun readBody(input: InputStream, size: Int): ByteArray? {
        val out = ByteArray(size)
        var n = 0
        while (n < size) {
            val r = input.read(out, n, size - n)
            if (r < 0) return null
            n += r
        }
        return out.takeIf { input.read() == COMMIT }
    }

    /** Tamaño de los bloques de píxeles. */
    fun rows(width: Int, height: Int) = minOf(height, maxOf(1, 65536 / width))
}

internal class Head(val width: Int, val height: Int, val animated: Boolean)

/** Lado de la app. */
internal class DecoderInput(input: InputStream) {
    private val data = DataInputStream(input.buffered(1 shl 16))

    /** El proceso murió o lo mataron. */
    private fun <T> reading(block: () -> T): T = try {
        block()
    } catch (_: IOException) {
        throw DecodeError("gone")
    }

    private fun status() = reading {
        when (val s = data.readUnsignedByte()) {
            DecoderWire.OK -> Unit
            3 -> throw DecodeError("too_large")
            4 -> throw DecodeError("password")
            else -> throw DecodeError(if (s == 2) "damaged" else "gone")
        }
    }

    /** Medidas de lo que viene, dentro de lo que se pidió. Se comprueban antes de reservar la imagen. */
    fun head(edge: Int, pixels: Int): Head {
        status()
        val h = reading { Head(data.readInt(), data.readInt(), data.readBoolean()) }
        if (h.width !in 1..edge || h.height !in 1..edge || h.width.toLong() * h.height > pixels) throw DecodeError("gone")
        return h
    }

    /** Páginas, y medidas de la primera. */
    fun pdf(): Triple<Int, Int, Int> {
        status()
        val t = reading { Triple(data.readInt(), data.readInt(), data.readInt()) }
        if (t.first < 1 || t.second !in 1..MAX_POINTS || t.third !in 1..MAX_POINTS) throw DecodeError("damaged")
        return t
    }

    /** Copia el siguiente fotograma con [put], si lo hay. */
    fun next(h: Head, put: (y: Int, rows: Int, colors: IntArray) -> Unit): Boolean = more().also { if (it) pixels(h, put) }

    private fun more(): Boolean = reading { data.readUnsignedByte() == DecoderWire.OK }

    /** Exactamente [h] píxeles, por franjas: [put] recibe la primera fila, cuántas son y sus colores. */
    fun pixels(h: Head, put: (y: Int, rows: Int, colors: IntArray) -> Unit) {
        val step = DecoderWire.rows(h.width, h.height)
        val bytes = ByteArray(h.width * step * 4)
        val colors = IntArray(h.width * step)
        val view = ByteBuffer.wrap(bytes).order(ByteOrder.nativeOrder()).asIntBuffer()
        var y = 0
        while (y < h.height) {
            val rows = minOf(step, h.height - y)
            reading { data.readFully(bytes, 0, h.width * rows * 4) }
            view.rewind()
            view.get(colors, 0, h.width * rows)
            put(y, rows, colors)
            y += rows
        }
    }

    companion object {
        /** Lado de página, en puntos: PDF admite 14 400, y con otras unidades algo más. */
        const val MAX_POINTS = 1_000_000
    }
}

/** Lado del proceso aislado. */
internal class DecoderOutput(output: OutputStream) {
    private val data = DataOutputStream(output.buffered(1 shl 16))

    fun fail(code: Int) {
        data.writeByte(code)
        data.flush()
    }

    fun head(width: Int, height: Int, animated: Boolean) {
        data.writeByte(DecoderWire.OK)
        data.writeInt(width)
        data.writeInt(height)
        data.writeBoolean(animated)
    }

    fun pdf(pages: Int, width: Int, height: Int) {
        data.writeByte(DecoderWire.OK)
        data.writeInt(pages)
        data.writeInt(width)
        data.writeInt(height)
        data.flush()
    }

    fun more(yes: Boolean) {
        data.writeByte(if (yes) DecoderWire.OK else 0)
        if (!yes) data.flush()
    }

    fun pixels(width: Int, height: Int, get: (y: Int, rows: Int, colors: IntArray) -> Unit) {
        val step = DecoderWire.rows(width, height)
        val bytes = ByteArray(width * step * 4)
        val colors = IntArray(width * step)
        val view = ByteBuffer.wrap(bytes).order(ByteOrder.nativeOrder()).asIntBuffer()
        var y = 0
        while (y < height) {
            val rows = minOf(step, height - y)
            get(y, rows, colors)
            view.rewind()
            view.put(colors, 0, width * rows)
            data.write(bytes, 0, width * rows * 4)
            y += rows
        }
        data.flush()
    }
}


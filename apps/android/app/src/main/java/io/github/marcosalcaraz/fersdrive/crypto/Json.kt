package io.github.marcosalcaraz.fersdrive.crypto

import java.math.BigDecimal
import java.util.Locale

/**
 * JSON de los metadatos cifrados, compatible byte a byte con `JSON.stringify` y `JSON.parse`.
 * `org.json` no sirve aquí: en Android escapa `/` y acepta texto que no es JSON.
 *
 * Valores: `null`, `Boolean`, `String`, `Long` (entero seguro de JavaScript), `Double`, `List` y
 * `Map<String, …>` (conserva el orden).
 */
internal object Json {
    class Invalid : Exception("json")

    private const val MAX_DEPTH = 200

    fun stringify(value: Any?): String = StringBuilder().also { write(it, value, 0) }.toString()

    private fun write(out: StringBuilder, value: Any?, depth: Int) {
        require(depth <= MAX_DEPTH) { "JSON demasiado anidado" }
        when (value) {
            null -> out.append("null")
            is Boolean -> out.append(value)
            is String -> quote(out, value)
            is Int -> out.append(value)
            is Long -> {
                require(value in -MAX_SAFE_INTEGER..MAX_SAFE_INTEGER) { "entero no seguro en JavaScript" }
                out.append(value)
            }
            is Double -> out.append(number(value))
            is List<*> -> {
                out.append('[')
                value.forEachIndexed { i, v ->
                    if (i > 0) out.append(',')
                    write(out, v, depth + 1)
                }
                out.append(']')
            }
            is Map<*, *> -> {
                out.append('{')
                var first = true
                for ((k, v) in value) {
                    require(k is String) { "clave JSON no válida" }
                    if (!first) out.append(',')
                    first = false
                    quote(out, k)
                    out.append(':')
                    write(out, v, depth + 1)
                }
                out.append('}')
            }
            else -> throw IllegalArgumentException("tipo no representable en JSON")
        }
    }

    /**
     * Como `Number.prototype.toString`. El valor es siempre exacto; en Android antiguo algún decimal
     * raro puede llevar más cifras que en JavaScript (NaN e infinitos → null, como
     * `JSON.stringify`).
     */
    private fun number(d: Double): String {
        if (d.isNaN() || d.isInfinite()) return "null"
        if (d == 0.0) return "0"
        val dec = BigDecimal(d.toString()).stripTrailingZeros()
        val abs = Math.abs(d)
        if (abs >= 1e-6 && abs < 1e21) return dec.toPlainString()
        val digits = dec.unscaledValue().abs().toString()
        val exp = digits.length - 1 - dec.scale()
        return buildString {
            if (d < 0) append('-')
            append(digits[0])
            if (digits.length > 1) append('.').append(digits, 1, digits.length)
            append('e').append(if (exp < 0) '-' else '+').append(Math.abs(exp))
        }
    }

    private fun quote(out: StringBuilder, s: String) {
        out.append('"')
        for ((i, c) in s.withIndex()) {
            when {
                c == '"' -> out.append("\\\"")
                c == '\\' -> out.append("\\\\")
                c == '\b' -> out.append("\\b")
                c == '\u000C' -> out.append("\\f")
                c == '\n' -> out.append("\\n")
                c == '\r' -> out.append("\\r")
                c == '\t' -> out.append("\\t")
                c < ' ' || isLoneSurrogate(s, i) -> out.append("\\u%04x".format(Locale.ROOT, c.code))
                else -> out.append(c)
            }
        }
        out.append('"')
    }

    private fun isLoneSurrogate(s: String, i: Int): Boolean = when {
        s[i].isHighSurrogate() -> i + 1 >= s.length || !s[i + 1].isLowSurrogate()
        s[i].isLowSurrogate() -> i == 0 || !s[i - 1].isHighSurrogate()
        else -> false
    }

    fun parse(text: String): Any? = Parser(text).run {
        val v = value(0)
        space()
        if (pos != text.length) throw Invalid()
        v
    }

    private val NUMBER = Regex("-?(0|[1-9][0-9]*)(\\.[0-9]+)?([eE][+-]?[0-9]+)?")

    private class Parser(private val s: String) {
        var pos = 0

        fun space() {
            while (pos < s.length && s[pos] in " \t\n\r") pos++
        }

        private fun next(): Char = if (pos < s.length) s[pos++] else throw Invalid()

        private fun literal(word: String, v: Any?): Any? {
            if (!s.startsWith(word, pos)) throw Invalid()
            pos += word.length
            return v
        }

        fun value(depth: Int): Any? {
            if (depth > MAX_DEPTH) throw Invalid()
            space()
            if (pos >= s.length) throw Invalid()
            return when (s[pos]) {
                '{' -> obj(depth)
                '[' -> arr(depth)
                '"' -> str()
                't' -> literal("true", true)
                'f' -> literal("false", false)
                'n' -> literal("null", null)
                else -> num()
            }
        }

        private fun obj(depth: Int): Map<String, Any?> {
            pos++
            val out = LinkedHashMap<String, Any?>()
            space()
            if (pos < s.length && s[pos] == '}') {
                pos++
                return out
            }
            while (true) {
                space()
                if (pos >= s.length || s[pos] != '"') throw Invalid()
                val key = str()
                space()
                if (next() != ':') throw Invalid()
                out[key] = value(depth + 1)
                space()
                when (next()) {
                    ',' -> Unit
                    '}' -> return out
                    else -> throw Invalid()
                }
            }
        }

        private fun arr(depth: Int): List<Any?> {
            pos++
            val out = ArrayList<Any?>()
            space()
            if (pos < s.length && s[pos] == ']') {
                pos++
                return out
            }
            while (true) {
                out += value(depth + 1)
                space()
                when (next()) {
                    ',' -> Unit
                    ']' -> return out
                    else -> throw Invalid()
                }
            }
        }

        private fun str(): String {
            pos++
            val out = StringBuilder()
            while (true) {
                val c = next()
                when {
                    c == '"' -> return out.toString()
                    c < ' ' -> throw Invalid()
                    c != '\\' -> out.append(c)
                    else -> when (val e = next()) {
                        '"', '\\', '/' -> out.append(e)
                        'b' -> out.append('\b')
                        'f' -> out.append('\u000C')
                        'n' -> out.append('\n')
                        'r' -> out.append('\r')
                        't' -> out.append('\t')
                        'u' -> {
                            var code = 0
                            repeat(4) {
                                val h = next()
                                val digit = if (h.code < 128) Character.digit(h, 16) else -1
                                if (digit < 0) throw Invalid()
                                code = code * 16 + digit
                            }
                            out.append(code.toChar())
                        }
                        else -> throw Invalid()
                    }
                }
            }
        }

        private fun num(): Any {
            val m = NUMBER.matchAt(s, pos) ?: throw Invalid()
            pos = m.range.last + 1
            // Un número es siempre un double, como en JavaScript; los enteros seguros, como Long.
            val d = m.value.toDouble()
            return if (d == Math.rint(d) && Math.abs(d) <= MAX_SAFE_INTEGER.toDouble()) d.toLong() else d
        }
    }
}

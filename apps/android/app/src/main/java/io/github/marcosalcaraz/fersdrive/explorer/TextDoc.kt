package io.github.marcosalcaraz.fersdrive.explorer

import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.Charset

enum class TokenKind { COMMENT, STRING, NUMBER, KEYWORD }

/** Un trozo `[from, to)` de texto con su clase. */
class Token(val kind: TokenKind, val from: Int, val to: Int)

/** Unas líneas seguidas, con su salto final si lo tienen. */
class TextBlock(val text: String, val tokens: List<Token>)

/**
 * Texto para enseñar, y nada más que texto: ni HTML ni Markdown se interpretan. En bloques pequeños, para que
 * ni un archivo de una sola línea obligue a medirlo entero de una vez.
 */
class TextDoc(val blocks: List<TextBlock>, val code: Boolean) {
    val length = blocks.sumOf { it.text.length }

    fun all() = buildString(length) { blocks.forEach { append(it.text) } }

    companion object {
        const val BLOCK = 2000

        fun of(bytes: ByteArray, ext: String): TextDoc {
            val text = decode(bytes).replace("\r\n", "\n").replace('\r', '\n')
            val code = ext in Highlight.CODE
            return TextDoc(split(text, if (code) Highlight.tokens(text, ext) else emptyList()), code)
        }

        /** UTF-8 si lo es; si no, lo que diga su marca o sus ceros, y en último caso Windows-1252. */
        fun decode(b: ByteArray): String {
            fun starts(vararg v: Int) = b.size >= v.size && v.indices.all { b[it].toInt() and 0xff == v[it] }
            fun from(at: Int, charset: Charset) = String(b, at, b.size - at, charset)
            if (starts(0xef, 0xbb, 0xbf)) return from(3, Charsets.UTF_8)
            if (starts(0xff, 0xfe, 0, 0)) return from(4, Charsets.UTF_32LE)
            if (starts(0, 0, 0xfe, 0xff)) return from(4, Charsets.UTF_32BE)
            if (starts(0xff, 0xfe)) return from(2, Charsets.UTF_16LE)
            if (starts(0xfe, 0xff)) return from(2, Charsets.UTF_16BE)
            wide(b)?.let { return from(0, it) }
            return try {
                Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(b)).toString()
            } catch (_: CharacterCodingException) {
                from(0, Charset.forName("windows-1252"))
            }
        }

        /** UTF-16 sin marca: en un texto occidental, casi la mitad de los bytes son ceros y siempre del mismo lado. */
        private fun wide(b: ByteArray): Charset? {
            val n = minOf(b.size, 4096) and 1.inv()
            if (n < 4) return null
            val even = (0 until n step 2).count { b[it] == 0.toByte() }
            val odd = (1 until n step 2).count { b[it] == 0.toByte() }
            val many = n / 2 * 7 / 10
            return when {
                odd > many && even * 10 < odd -> Charsets.UTF_16LE
                even > many && odd * 10 < even -> Charsets.UTF_16BE
                else -> null
            }
        }

        private fun split(text: String, tokens: List<Token>): List<TextBlock> {
            val out = ArrayList<TextBlock>()
            var at = 0
            var t = 0
            while (at < text.length) {
                var end = minOf(text.length, at + BLOCK)
                if (end < text.length) {
                    val line = text.lastIndexOf('\n', end - 1)
                    if (line >= at) end = line + 1
                    else if (text[end - 1].isHighSurrogate()) end--
                }
                while (t < tokens.size && tokens[t].to <= at) t++
                val here = ArrayList<Token>()
                var i = t
                while (i < tokens.size && tokens[i].from < end) {
                    val k = tokens[i++]
                    here += Token(k.kind, maxOf(k.from, at) - at, minOf(k.to, end) - at)
                }
                out += TextBlock(text.substring(at, end), here)
                at = end
            }
            return out
        }
    }
}

/** Resaltado básico de `apps/web/src/previews/highlight.ts`: heurístico, lineal y solo con textos cortos. */
object Highlight {
    private const val MAX = 200_000

    private val KEYWORDS = (
        "abstract as async await break case catch class const continue def default del delete do elif " +
            "else enum export extends false final finally fn for from func function go if impl import in " +
            "instanceof interface is let match module mut new nil none null package private protected " +
            "pub public return self static struct super switch this throw true try type typeof undefined " +
            "use var void while with yield True False None SELECT FROM WHERE INSERT UPDATE DELETE CREATE " +
            "TABLE JOIN AND OR NOT NULL select where insert update create table join and or not"
        ).split(' ').toSet()
    private val HASH = "py rb sh bash zsh yml yaml toml ini env dockerfile".split(' ').toSet()
    private val MARKUP = setOf("html", "htm", "xml", "vue", "svelte")
    val CODE = "js mjs cjs ts tsx jsx json css scss py rb go rs java kt c h cpp hpp cs php sh bash zsh sql yml yaml toml swift lua dart ini env dockerfile"
        .split(' ').toSet() + MARKUP

    private fun starts(c: Char) = c in 'a'..'z' || c in 'A'..'Z' || c == '_' || c == '$'
    private fun digit(c: Char) = c in '0'..'9'
    private fun word(c: Char) = starts(c) || digit(c)

    fun tokens(text: String, ext: String): List<Token> {
        if (ext !in CODE || text.length > MAX) return emptyList()
        val hash = ext in HASH
        val dash = ext == "sql" || ext == "lua"
        val markup = ext in MARKUP
        val n = text.length
        val out = ArrayList<Token>()
        fun until(mark: String, from: Int, with: Int) = text.indexOf(mark, from).let { if (it < 0) n else it + with }
        var i = 0
        while (i < n) {
            val c = text[i]
            val fresh = i == 0 || !word(text[i - 1])
            var kind: TokenKind? = null
            var end = i + 1
            if (markup && text.startsWith("<!--", i)) {
                kind = TokenKind.COMMENT
                end = until("-->", i + 4, 3)
            } else if (!markup && !hash && text.startsWith("//", i) || hash && c == '#' || dash && text.startsWith("--", i)) {
                kind = TokenKind.COMMENT
                end = until("\n", i, 0)
            } else if (!markup && !hash && text.startsWith("/*", i)) {
                kind = TokenKind.COMMENT
                end = until("*/", i + 2, 2)
            } else if (c == '"' || c == '\'' || c == '`') {
                kind = TokenKind.STRING
                var j = i + 1
                while (j < n && text[j] != c && text[j] != '\n') j += if (text[j] == '\\') 2 else 1
                end = minOf(n, j + 1)
            } else if (digit(c) && fresh) {
                kind = TokenKind.NUMBER
                while (end < n && (word(text[end]) && text[end] != '$' || text[end] == '.' && end + 1 < n && digit(text[end + 1]))) end++
            } else if (starts(c) && fresh) {
                while (end < n && word(text[end])) end++
                if (text.substring(i, end) in KEYWORDS) kind = TokenKind.KEYWORD
            }
            if (kind != null) out += Token(kind, i, end)
            i = end
        }
        return out
    }
}

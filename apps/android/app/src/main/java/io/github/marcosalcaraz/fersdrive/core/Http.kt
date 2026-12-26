package io.github.marcosalcaraz.fersdrive.core

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/** GET pequeño de JSON por HTTPS, sin seguir redirecciones y con tope de tamaño. */
object Http {
    class Status(val code: Int) : IOException("http_$code")

    @Throws(IOException::class)
    fun getText(url: String, userAgent: String, maxBytes: Int = 256 * 1024, accept: String = "application/json"): String {
        require(url.startsWith("https://"))
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 10_000
            conn.readTimeout = 10_000
            conn.useCaches = false
            conn.setRequestProperty("Accept", accept)
            conn.setRequestProperty("User-Agent", userAgent)
            val code = conn.responseCode
            if (code != 200) throw Status(code)
            conn.inputStream.use { input ->
                val buf = java.io.ByteArrayOutputStream()
                val chunk = ByteArray(8192)
                while (true) {
                    val n = input.read(chunk)
                    if (n < 0) break
                    buf.write(chunk, 0, n)
                    if (buf.size() > maxBytes) throw IOException("too_large")
                }
                return buf.toString("UTF-8")
            }
        } finally {
            conn.disconnect()
        }
    }
}

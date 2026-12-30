package io.github.marcosalcaraz.fersdrive.core

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SecretsTest {
    private class Phone : Clip {
        var text: String? = null
        var mine = false
        var focused = true
        override fun put(text: String, ours: Boolean) {
            this.text = text
            mine = ours
        }
        fun other(value: String) {
            text = value
            mine = false
        }
        override fun ours() = if (focused) mine else null
        override fun clear() {
            text = null
            mine = false
        }
    }

    @Test
    fun `lo copiado se borra al minuto, y la cuenta empieza con cada copia`() = runTest {
        val phone = Phone()
        val clip = SecretClipboard(phone, backgroundScope)
        clip.copy("uno")
        advanceTimeBy(40_000)
        clip.copy("dos")
        advanceTimeBy(40_000)
        assertEquals("dos", phone.text)
        advanceTimeBy(20_001)
        assertEquals(null, phone.text)
    }

    @Test
    fun `se borra al salir de la pantalla, y nunca lo que el usuario copió después`() = runTest {
        val phone = Phone()
        val clip = SecretClipboard(phone, backgroundScope)
        clip.copy("clave")
        clip.expire()
        assertEquals(null, phone.text)
        clip.copy("clave")
        phone.other("de otra app")
        clip.expire()
        advanceTimeBy(120_000)
        assertEquals("de otra app", phone.text)
    }

    @Test
    fun `sin la app delante no se puede mirar, y se borra al volver`() = runTest {
        val phone = Phone()
        val clip = SecretClipboard(phone, backgroundScope)
        clip.copy("clave")
        phone.focused = false
        advanceTimeBy(60_001)
        clip.onFocus()
        assertEquals("clave", phone.text)
        phone.focused = true
        clip.onFocus()
        assertEquals(null, phone.text)
        // Lo que dejó un proceso anterior.
        phone.put("vieja", ours = true)
        SecretClipboard(phone, backgroundScope).onFocus()
        assertEquals(null, phone.text)
    }

    @Test
    fun `un enlace copiado se queda, tambien tras un secreto`() = runTest {
        val phone = Phone()
        val clip = SecretClipboard(phone, backgroundScope)
        clip.copy("clave")
        clip.copyLink("https://drive.test/s/1#x")
        advanceTimeBy(60_001)
        clip.expire()
        assertEquals("https://drive.test/s/1#x", phone.text)
    }

    @Test
    fun `la ventana ya está protegida al entrar en una pantalla con claves`() {
        val log = ArrayList<String>()
        lateinit var screens: SecretScreens
        screens = SecretScreens { log += "protegida ${screens.shown.value}" }
        screens.enter()
        log += "se dibuja"
        assertEquals(listOf("protegida 1", "se dibuja"), log)
        // Al pasar de una a otra no deja de estarlo.
        screens.enter()
        screens.leave()
        assertEquals(1, screens.shown.value)
        screens.leave()
        assertEquals(0, screens.shown.value)
    }
}

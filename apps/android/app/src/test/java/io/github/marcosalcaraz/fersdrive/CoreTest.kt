package io.github.marcosalcaraz.fersdrive

import io.github.marcosalcaraz.fersdrive.account.Account
import io.github.marcosalcaraz.fersdrive.core.FileNames
import io.github.marcosalcaraz.fersdrive.core.NavigationPolicy
import io.github.marcosalcaraz.fersdrive.core.NavigationPolicy.TopLevel
import io.github.marcosalcaraz.fersdrive.core.SemVer
import io.github.marcosalcaraz.fersdrive.core.ServerProbe
import io.github.marcosalcaraz.fersdrive.lock.AppLock
import io.github.marcosalcaraz.fersdrive.settings.Settings
import io.github.marcosalcaraz.fersdrive.update.UpdateChecker
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CoreTest {
    @Test fun semver() {
        assertTrue(SemVer.parse("1.2.10")!! > SemVer.parse("1.2.9")!!)
        assertTrue(SemVer.parse("1.0.0")!! > SemVer.parse("1.0.0-rc.1")!!)
        assertTrue(SemVer.parse("1.0.0-rc.10")!! > SemVer.parse("1.0.0-rc.2")!!)
        assertEquals(SemVer(0, 2, 0), SemVer.fromAndroidTag("android-v0.2.0"))
        assertNull(SemVer.fromAndroidTag("v0.2.0"))
        assertNull(SemVer.parse("1.2"))
        assertNull(SemVer.parse("latest"))
    }

    @Test fun navigationPolicy() {
        val p = NavigationPolicy("https://drive.example.com")
        p.turnstileOrigin = "https://turnstile.example.com"
        assertEquals(TopLevel.ALLOW, p.topLevel("https://drive.example.com/folders/1"))
        assertEquals(TopLevel.EXTERNAL, p.topLevel("https://github.com/x"))
        assertEquals(TopLevel.EXTERNAL, p.topLevel("http://drive.example.com/"))
        assertEquals(TopLevel.EXTERNAL, p.topLevel("https://turnstile.example.com/turnstile.html"))
        assertEquals(TopLevel.BLOCK, p.topLevel("file:///sdcard/x"))
        assertEquals(TopLevel.BLOCK, p.topLevel("content://x/y"))
        assertEquals(TopLevel.BLOCK, p.topLevel("intent://x#Intent;end"))
        assertEquals(TopLevel.BLOCK, p.topLevel("javascript:alert(1)"))
        assertTrue(p.allowRequest("https://drive.example.com/api/x", false))
        assertTrue(p.allowRequest("https://turnstile.example.com/turnstile.html", false))
        assertTrue(p.allowRequest("https://challenges.cloudflare.com/turnstile/v0/api.js", false))
        assertFalse(p.allowRequest("https://challenges.cloudflare.com/", true))
        assertFalse(p.allowRequest("https://evil.example.com/x.js", false))
        assertFalse(p.allowRequest("http://drive.example.com/x", false))
        assertFalse(p.allowRequest("file:///android_asset/x", false))
        p.turnstileOrigin = null
        assertFalse(p.allowRequest("https://turnstile.example.com/turnstile.html", false))
    }

    @Test fun fileNames() {
        assertEquals("a_b_c.txt", FileNames.sanitize("a/b\\c.txt"))
        assertEquals("archivo", FileNames.sanitize("..."))
        assertEquals("archivo", FileNames.sanitize("  "))
        assertEquals("_etc_passwd", FileNames.sanitize("/etc/passwd"))
        assertEquals("_CON", FileNames.sanitize("CON"))
        assertEquals("x_y", FileNames.sanitize("x\u0000y"))
        val long = FileNames.sanitize("é".repeat(300) + ".jpeg")
        assertTrue(long.toByteArray().size <= 200)
        assertTrue(long.endsWith(".jpeg"))
    }

    @Test fun health() {
        assertEquals("0.1.0", ServerProbe.parseHealth("""{"status":"ok","version":"0.1.0"}"""))
        assertNull(ServerProbe.parseHealth("""{"status":"down","version":"0.1.0"}"""))
        assertNull(ServerProbe.parseHealth("<html>"))
        assertNull(ServerProbe.parseHealth("""{"status":"ok"}"""))
        assertTrue(ServerProbe.isTooOld("0.0.9", "0.1.0"))
        assertFalse(ServerProbe.isTooOld("0.1.0", "0.1.0"))
        assertEquals("https://t.example.com", ServerProbe.parseTurnstileOrigin("""{"turnstileOrigin":"https://t.example.com"}"""))
        assertNull(ServerProbe.parseTurnstileOrigin("""{"turnstileOrigin":"http://t.example.com"}"""))
        assertNull(ServerProbe.parseTurnstileOrigin("""{"turnstileOrigin":null}"""))
    }

    @Test fun updates() {
        val repo = "MarcosAlcaraz/fers-drive"
        val json = """[
          {"tag_name":"v0.9.0","html_url":"https://github.com/$repo/releases/tag/v0.9.0"},
          {"tag_name":"android-v0.3.0","prerelease":true,"html_url":"https://github.com/$repo/releases/tag/android-v0.3.0"},
          {"tag_name":"android-v0.2.0","html_url":"https://github.com/$repo/releases/tag/android-v0.2.0","assets":[{"name":"SHA256.txt"},{"name":"fers-drive.APK"}]},
          {"tag_name":"android-v0.2.3","html_url":"https://github.com/$repo/releases/tag/android-v0.2.3","assets":[{"name":"fers-drive.apk.sha256"}]},
          {"tag_name":"android-v0.2.4","html_url":"https://github.com/$repo/releases/tag/android-v0.2.4"},
          {"tag_name":"android-v0.2.5","html_url":"https://evil.example.com/","assets":[{"name":"a.apk"}]}
        ]"""
        val u = UpdateChecker.pickNewest(json, repo, SemVer(0, 1, 0))!!
        assertEquals("android-v0.2.0", u.tag)
        assertNull(UpdateChecker.pickNewest(json, repo, SemVer(0, 2, 0)))
        assertNull(UpdateChecker.pickNewest("{}", repo, SemVer(0, 1, 0)))
    }

    @Test fun updateCheckEvery15Minutes() {
        val t = 1_800_000_000_000L
        assertTrue(UpdateChecker.shouldCheck(0, t))
        assertFalse(UpdateChecker.shouldCheck(t, t + UpdateChecker.CHECK_EVERY_MS - 1))
        assertTrue(UpdateChecker.shouldCheck(t, t + UpdateChecker.CHECK_EVERY_MS))
        assertTrue(UpdateChecker.shouldCheck(t, t - 1))
    }

    @Test fun updateEvent() {
        assertEquals("0.3.0", UpdateChecker.eventPayload("android-v0.3.0").get("version"))
        assertTrue(UpdateChecker.eventPayload(null).isNull("version"))
        assertTrue(UpdateChecker.eventPayload(null).has("version"))
    }

    @Test fun accountsJsonRoundTrip() {
        val a = Account(
            id = "0123456789abcdef0123456789abcdef", origin = "https://drive.example.com", label = "Casa",
            signedIn = true, username = "ana", createdAt = 1, lastUsedAt = 2,
        )
        val back = Account.listFromJson(Account.listToJson(listOf(a, a)))
        assertEquals(listOf(a), back)
        assertFalse(a.toString().contains("ana"))
        assertEquals("acct-0123456789abcdef0123456789abcdef", a.profileName)
        assertTrue(Account.listFromJson("""[{"id":"../x","origin":"https://a"}]""").isEmpty())
        assertTrue(Account.listFromJson("""[{"id":"0123456789abcdef","origin":"http://a"}]""").isEmpty())
        assertTrue(Account.listFromJson("garbage").isEmpty())
    }

    @Test fun lockTimeout() {
        assertTrue(AppLock.shouldLockAfter(5 * 60_000L, 5))
        assertFalse(AppLock.shouldLockAfter(4 * 60_000L, 5))
        assertFalse(AppLock.shouldLockAfter(Long.MAX_VALUE / 2, Settings.NEVER))
    }
}

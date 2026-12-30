package io.github.marcosalcaraz.fersdrive.web

import io.github.marcosalcaraz.fersdrive.crypto.Id
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Lo que la web guarda en el perfil, borrado desde la app con código propio. Los nombres son los de
 * `localVault.ts`, `epochMarks.ts`, `keyring.ts` y `device-store.ts`: los comprueba `WebStoresTest`.
 */
internal object WebStores {
    private const val RESULT = "window.fdAppTask"

    /** `clearLocalData(userId)`: solo lo de ese usuario, porque sin perfiles varias cuentas comparten origen. */
    fun clearCopies(user: Id) = script(
        "fd-local", "records", "s.delete(IDBKeyRange.bound('$user:','$user:\\uffff'))",
        "localStorage.removeItem('fd.local.keep.$user');",
    )

    /** `forgetRollbackReferences`, para una cuenta: las épocas van con el id de su raíz. */
    fun forgetMarks(user: Id, root: Id) = "(function(){try{localStorage.removeItem('fd.epochs.$root');" +
        "localStorage.removeItem('fd.prefsCounter.$user');$RESULT='ok'}catch(e){$RESULT='error'}})()"

    /**
     * Las claves envueltas de la sesión (`DeviceStore`). La web guarda un solo registro por origen, con el
     * usuario dentro: si otra cuenta comparte el almacén ([shared]), solo se borra el de [user]. null: no se
     * sabe de quién es esta cuenta y no se toca nada.
     */
    fun clearKeys(user: Id?, shared: Boolean): String? = when {
        !shared -> script("fd-device", "session", "s.clear()")
        user == null -> null
        else -> script(
            "fd-device", "session",
            "var g=s.get('current');g.onsuccess=function(){if(g.result&&g.result.userId==='$user')s.delete('current')}",
        )
    }

    private fun script(db: String, store: String, action: String, before: String = "") =
        "(function(){$RESULT='busy';function bad(){$RESULT='error'}try{$before" +
            "var r=indexedDB.open('$db',1);r.onupgradeneeded=function(){r.result.createObjectStore('$store')};" +
            "r.onerror=bad;r.onsuccess=function(){var d=r.result;try{var t=d.transaction('$store','readwrite');" +
            "t.oncomplete=function(){d.close();$RESULT='ok'};t.onabort=t.onerror=function(){d.close();bad()};" +
            "var s=t.objectStore('$store');$action}catch(e){d.close();bad()}}}catch(e){bad()}})()"

    /** Página vacía desde la que borrar, y la espera a que sea ella la que está cargada. */
    const val BLANK = "<!DOCTYPE html><title>fd-blank</title>"

    suspend fun awaitBlank(evaluate: suspend (String) -> String?): Boolean = withTimeoutOrNull(LIMIT_MS) {
        while (evaluate("document.title") != "\"fd-blank\"") delay(50)
        true
    } ?: false

    /** Ejecuta [script] y espera a que IndexedDB confirme. false: falló, se fue la página o no respondió. */
    suspend fun run(script: String, evaluate: suspend (String) -> String?): Boolean = withTimeoutOrNull(LIMIT_MS) {
        evaluate(script)
        while (true) {
            when (evaluate(RESULT)) {
                "\"busy\"" -> delay(50)
                "\"ok\"" -> return@withTimeoutOrNull true
                else -> return@withTimeoutOrNull false
            }
        }
        @Suppress("UNREACHABLE_CODE")
        false
    } ?: false

    const val LIMIT_MS = 5_000L
}

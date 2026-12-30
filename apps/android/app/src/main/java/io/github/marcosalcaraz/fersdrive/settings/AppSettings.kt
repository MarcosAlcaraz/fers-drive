package io.github.marcosalcaraz.fersdrive.settings

import android.content.Context
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import io.github.marcosalcaraz.fersdrive.account.Account
import io.github.marcosalcaraz.fersdrive.explorer.Sort
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

private val Context.store by preferencesDataStore(name = "fersdrive")

/** Tema de la app. La web de cada servidor tiene su propio selector. */
enum class Theme {
    SYSTEM, LIGHT, DARK;

    fun dark(system: Boolean) = this == DARK || this == SYSTEM && system

    companion object {
        fun parse(name: String?): Theme = entries.firstOrNull { it.name == name } ?: SYSTEM
    }
}

/** Ajustes y lista de cuentas (DataStore). Sin secretos: las sesiones viven en cada perfil de WebView. */
data class Settings(
    /** null: aún no elegido (por defecto, activado si el dispositivo tiene bloqueo). */
    val lockEnabled: Boolean? = null,
    /** Minutos en segundo plano antes de bloquear; `NEVER` = solo al abrir la app. */
    val lockTimeoutMinutes: Int = 5,
    val flagSecure: Boolean = false,
    /** Buscar versiones nuevas de la app en GitHub. */
    val updateCheck: Boolean = true,
    /** Explorador nativo. Hasta leer los ajustes, apagado: quien lo apagó no debe verlo ni un momento. */
    val nativeExplorer: Boolean = false,
    val explorerGrid: Boolean = false,
    val explorerSort: Sort = Sort(),
    val theme: Theme = Theme.SYSTEM,
) {
    /** El ajuste manda; con él, cada cuenta puede quedarse en la web. */
    fun explores(account: Account) = nativeExplorer && !account.web

    companion object {
        const val NEVER = -1
        val TIMEOUTS = listOf(1, 5, 15, NEVER)

        /** Encendido salvo para quien lo apagó expresamente; [stored] es null si nunca se tocó. */
        fun nativeExplorer(stored: Boolean?): Boolean = stored ?: true
    }
}

class AppSettings(private val context: Context) {
    private object K {
        val accounts = stringPreferencesKey("accounts")
        val active = stringPreferencesKey("active_account")
        val lockEnabled = booleanPreferencesKey("lock_enabled")
        val lockTimeout = intPreferencesKey("lock_timeout_min")
        val flagSecure = booleanPreferencesKey("flag_secure")
        val updateCheck = booleanPreferencesKey("update_check")
        val lastUpdateCheck = longPreferencesKey("last_update_check")
        val updateTag = stringPreferencesKey("update_tag")
        val updateUrl = stringPreferencesKey("update_url")
        val nativeExplorer = booleanPreferencesKey("native_explorer")
        val explorerGrid = booleanPreferencesKey("explorer_grid")
        val explorerSort = stringPreferencesKey("explorer_sort")
        val theme = stringPreferencesKey("theme")
    }

    val settings: Flow<Settings> = context.store.data.map(::toSettings)
    val accounts: Flow<List<Account>> = context.store.data.map { Account.listFromJson(it[K.accounts]) }

    private fun toSettings(p: Preferences) = Settings(
        lockEnabled = p[K.lockEnabled],
        lockTimeoutMinutes = p[K.lockTimeout]?.takeIf { it in Settings.TIMEOUTS } ?: 5,
        flagSecure = p[K.flagSecure] ?: false,
        updateCheck = p[K.updateCheck] ?: true,
        nativeExplorer = Settings.nativeExplorer(p[K.nativeExplorer]),
        explorerGrid = p[K.explorerGrid] ?: false,
        explorerSort = Sort.parse(p[K.explorerSort]),
        theme = Theme.parse(p[K.theme]),
    )

    suspend fun snapshot(): Settings = settings.first()
    suspend fun accountsNow(): List<Account> = accounts.first()
    suspend fun activeAccountId(): String? = context.store.data.first()[K.active]

    suspend fun setActive(id: String?) = context.store.edit {
        if (id == null) it.remove(K.active) else it[K.active] = id
    }

    /** Cambia la lista de cuentas de forma atómica. */
    suspend fun updateAccounts(transform: (List<Account>) -> List<Account>) = context.store.edit {
        it[K.accounts] = Account.listToJson(transform(Account.listFromJson(it[K.accounts])))
    }

    suspend fun setLockEnabled(v: Boolean) = context.store.edit { it[K.lockEnabled] = v }
    suspend fun setLockTimeout(v: Int) = context.store.edit { it[K.lockTimeout] = v }
    suspend fun setFlagSecure(v: Boolean) = context.store.edit { it[K.flagSecure] = v }

    suspend fun setUpdateCheck(v: Boolean) = context.store.edit { it[K.updateCheck] = v }

    suspend fun setNativeExplorer(v: Boolean) = context.store.edit { it[K.nativeExplorer] = v }
    suspend fun setExplorerGrid(v: Boolean) = context.store.edit { it[K.explorerGrid] = v }
    suspend fun setExplorerSort(v: Sort) = context.store.edit { it[K.explorerSort] = v.toString() }

    suspend fun setTheme(v: Theme) = context.store.edit { it[K.theme] = v.name }

    suspend fun lastUpdateCheck(): Long = context.store.data.first()[K.lastUpdateCheck] ?: 0L
    suspend fun setLastUpdateCheck(at: Long) = context.store.edit { it[K.lastUpdateCheck] = at }
    suspend fun setUpdateResult(at: Long, tag: String?, url: String?) = context.store.edit {
        it[K.lastUpdateCheck] = at
        if (tag != null && url != null) {
            it[K.updateTag] = tag
            it[K.updateUrl] = url
        } else {
            it.remove(K.updateTag)
            it.remove(K.updateUrl)
        }
    }

    suspend fun cachedUpdate(): Pair<String, String>? {
        val p = context.store.data.first()
        val tag = p[K.updateTag] ?: return null
        val url = p[K.updateUrl] ?: return null
        return tag to url
    }
}

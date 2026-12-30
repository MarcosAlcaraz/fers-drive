package io.github.marcosalcaraz.fersdrive.ui

import android.icu.text.DateFormat
import java.text.NumberFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

/** Fechas y tamaños como en la web (`formatDate` y `formatBytes` de `fileTypes.ts`). */
class FileDates(private val locale: Locale) {
    private val time = DateFormat.getInstanceForSkeleton("jjmm", locale)
    private val day = DateFormat.getInstanceForSkeleton("dMMM", locale)
    private val full = DateFormat.getInstanceForSkeleton("dMMMy", locale)
    private val exact = DateFormat.getInstanceForSkeleton("dMMMyjjmm", locale)

    /** Hora si es de hoy, día y mes si es de este año y, si no, la fecha completa. */
    fun format(at: Long): String {
        if (at <= 0) return "—"
        val now = Calendar.getInstance()
        val then = Calendar.getInstance().apply { timeInMillis = at }
        val sameYear = now.get(Calendar.YEAR) == then.get(Calendar.YEAR)
        val format = when {
            sameYear && now.get(Calendar.DAY_OF_YEAR) == then.get(Calendar.DAY_OF_YEAR) -> time
            sameYear -> day
            else -> full
        }
        return format.format(Date(at))
    }

    /** `formatDateLong`: siempre con día y hora. */
    fun long(at: Long): String = if (at <= 0) "—" else exact.format(Date(at))

    fun bytes(n: Long): String = formatBytes(n, locale)
}

/** Unidades decimales: 1 GB = 10⁹ bytes. */
internal fun formatBytes(n: Long, locale: Locale): String {
    if (n < 1000) return "$n B"
    val units = listOf("KB", "MB", "GB", "TB", "PB")
    var v = n / 1000.0
    var i = 0
    while (v >= 1000 && i < units.size - 1) {
        v /= 1000
        i++
    }
    val format = NumberFormat.getNumberInstance(locale).apply {
        maximumFractionDigits = if (v < 10) 1 else 0
        roundingMode = java.math.RoundingMode.HALF_UP
    }
    return "${format.format(v)} ${units[i]}"
}

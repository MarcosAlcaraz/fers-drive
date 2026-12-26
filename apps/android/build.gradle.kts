// Proyecto Android de Fer's Drive (apps/android). No forma parte del workspace de pnpm.
buildscript {
    dependencies {
        // AGP 9 compila Kotlin por sí mismo; esto fija la versión de Kotlin del catálogo.
        classpath(libs.kotlin.gradle.plugin)
    }
}

plugins {
    alias(libs.plugins.android.application) apply false
    alias(libs.plugins.kotlin.compose) apply false
}

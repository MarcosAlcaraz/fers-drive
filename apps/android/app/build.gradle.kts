import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}

// Versión de la app: semver (la web la lee del user agent, ` FersDriveAndroid/<semver>`).
// El flujo de publicación la fija desde la etiqueta `android-v<semver>`.
val fdVersionName = (findProperty("fdVersionName") as String?) ?: "0.2.0"
val fdVersionCode = ((findProperty("fdVersionCode") as String?) ?: "1").toInt()
require(Regex("""^\d+\.\d+\.\d+$""").matches(fdVersionName)) { "fdVersionName must be x.y.z" }

// Firma de release: solo si se indica un keystore.properties (fuera del repositorio). Sin él, el
// release sale sin firmar (p. ej. en el repositorio público o en una CI sin secretos).
// La ruta llega de fuera (variable de entorno o propiedad de Gradle del usuario, p. ej. en
// ~/.gradle/gradle.properties); el repositorio no conoce ninguna ruta por defecto.
val keystorePropsPath = System.getenv("FD_ANDROID_KEYSTORE_PROPERTIES")
    ?: (findProperty("fdKeystoreProperties") as String?)
val keystoreProps = Properties().apply {
    val f = keystorePropsPath?.takeIf { it.isNotBlank() }?.let(::file)
    if (f != null && f.isFile) f.inputStream().use { load(it) }
}
val hasReleaseKey = listOf("storeFile", "storePassword", "keyAlias", "keyPassword")
    .all { !keystoreProps.getProperty(it).isNullOrEmpty() }

android {
    namespace = "io.github.marcosalcaraz.fersdrive"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    defaultConfig {
        applicationId = "io.github.marcosalcaraz.fersdrive"
        minSdk = 26
        targetSdk = 37
        versionCode = fdVersionCode
        versionName = fdVersionName
        // Versión mínima del servidor con la que la app funciona bien (puente nativo).
        buildConfigField("String", "MIN_SERVER_VERSION", "\"0.2.0\"")
        // Repositorio donde se buscan versiones nuevas (vacío lo desactiva).
        buildConfigField("String", "UPDATE_REPO", "\"MarcosAlcaraz/fers-drive\"")
        // libsodium y JNA: teléfonos (arm) y emuladores o Chromebooks (x86_64).
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a", "x86_64") }
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        if (hasReleaseKey) {
            create("release") {
                storeFile = file(keystoreProps.getProperty("storeFile"))
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias")
                keyPassword = keystoreProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (hasReleaseKey) signingConfig = signingConfigs.getByName("release")
        }
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "+debug"
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
        // Los vectores se leen del paquete TypeScript, sin copias: si cambian, estas pruebas se repiten.
        unitTests.all {
            val vectors = rootDir.resolve("../../packages/crypto/test-vectors")
            it.inputs.dir(vectors).withPropertyName("cryptoVectors").withPathSensitivity(PathSensitivity.RELATIVE)
            it.systemProperty("fd.cryptoVectors", vectors.canonicalPath)
        }
    }

    lint {
        warningsAsErrors = false
        abortOnError = true
        checkReleaseBuilds = true
        lintConfig = file("lint.xml")
    }

    packaging {
        resources.excludes += setOf("META-INF/{AL2.0,LGPL2.1}", "DebugProbesKt.bin")
    }

    dependenciesInfo {
        // Sin bloque de dependencias cifrado para Google Play (APK distribuida fuera de la tienda).
        includeInApk = false
        includeInBundle = false
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.appcompat)
    implementation(libs.androidx.activity.compose)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.process)
    implementation(libs.androidx.webkit)
    implementation(libs.androidx.biometric)
    implementation(libs.androidx.datastore.preferences)
    implementation(libs.kotlinx.coroutines.android)
    // Medidor de contraseñas de la web en un proceso aislado; QR del alta de TOTP.
    implementation(libs.androidx.javascriptengine)
    implementation(libs.zxing.core)
    // Vídeo y audio del visor: solo el reproductor, sin interfaz, sesión, HLS ni red propia.
    implementation(libs.androidx.media3.exoplayer)
    // JNA para Android va en su AAR; el JAR que arrastra lazysodium es el de escritorio.
    implementation(libs.lazysodium.android) { exclude(group = "net.java.dev.jna") }
    implementation(variantOf(libs.jna) { artifactType("aar") })

    testImplementation(libs.junit)
    // org.json real en las pruebas JVM (el android.jar de pruebas solo trae stubs).
    testImplementation(libs.org.json)
    testImplementation(libs.kotlinx.coroutines.test)
    // Misma libsodium para la JVM de escritorio (vectores de packages/crypto).
    testImplementation(libs.lazysodium.java)
    testImplementation(libs.jna)
}

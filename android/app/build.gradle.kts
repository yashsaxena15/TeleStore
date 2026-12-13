plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

// Release signing comes from CI secrets (see .github/workflows/android.yml). Without them the
// release build is signed with the debug key, which installs fine but can't update a signed one.
val keystorePath: String? = System.getenv("ANDROID_KEYSTORE_PATH")

android {
    namespace = "com.backendforge.telestore"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.backendforge.telestore"
        minSdk = 26
        targetSdk = 35
        versionCode = (System.getenv("VERSION_CODE") ?: "1").toInt()
        versionName = System.getenv("VERSION_NAME") ?: "0.1.0"
        // Telegram's library is built for 64-bit ARM only, so the map's is packed for it alone
        ndk { abiFilters += "arm64-v8a" }
    }

    // Three apps from the same code: TeleStore (files), TeleStore - Photos and TeleStore - Music.
    // Each has its own icon, name and screens (AppKind), and installs and updates on its own.
    flavorDimensions += "app"
    productFlavors {
        create("files") {
            dimension = "app"
            buildConfigField("String", "APP_KIND", "\"FILES\"")
        }
        create("photos") {
            dimension = "app"
            applicationIdSuffix = ".photos"
            buildConfigField("String", "APP_KIND", "\"PHOTOS\"")
        }
        create("music") {
            dimension = "app"
            applicationIdSuffix = ".music"
            buildConfigField("String", "APP_KIND", "\"MUSIC\"")
        }
    }

    signingConfigs {
        create("release") {
            if (keystorePath != null) {
                storeFile = file(keystorePath)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName(if (keystorePath != null) "release" else "debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        resources.excludes += "/META-INF/{AL2.0,LGPL2.1}"
        // TDLib's native library stays compressed-free and aligned for 16 KB memory pages (Android 15)
        jniLibs.useLegacyPackaging = false
    }

    // TDLib (Telegram's official library), built by android/tdlib/build.sh; arm64 phones only.
    // On other phones the library isn't there and everything goes through TeleStore, as before.
    sourceSets["main"].jniLibs.srcDir("../tdlib/out/jniLibs")
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    implementation(project(":core"))
    // TDLib's Java side (Client, TdApi), compiled by android/tdlib/build.sh
    implementation(files("../tdlib/out/tdlib.jar"))
    implementation(libs.kotlinx.coroutines.android)

    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.material.icons)
    debugImplementation(libs.androidx.compose.ui.tooling)

    implementation(libs.androidx.work.runtime)
    implementation(libs.androidx.palette)
    // Photo details (camera, exposure, location) read from photos on the phone
    implementation(libs.androidx.exifinterface)
    implementation(libs.androidx.print)
    // App lock: fingerprint, face or the phone's PIN (BiometricPrompt needs a FragmentActivity)
    implementation(libs.androidx.biometric)
    implementation(libs.androidx.fragment)

    implementation(libs.media3.exoplayer)
    implementation(libs.media3.ui)
    implementation(libs.media3.session)
    implementation(libs.media3.datasource.okhttp)
    implementation(libs.media3.transformer)

    implementation(libs.androidx.security.crypto)

    implementation(libs.androidx.navigation.compose)
    implementation(libs.coil.compose)
    implementation(libs.zxing.core)
    implementation(libs.maplibre.android)
    implementation(libs.coil.network.okhttp)
    implementation(libs.coil.video)
    implementation(libs.telephoto.coil)
    implementation(libs.telephoto.zoomable)
}

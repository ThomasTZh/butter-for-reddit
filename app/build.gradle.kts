plugins {
    alias(libs.plugins.android.application)
}

android {
    namespace = "io.github.thomastzh.butter"
    compileSdk = 37

    defaultConfig {
        applicationId = "io.github.thomastzh.butter"
        minSdk = 26
        // Android 15 phone (ASUS Zenfone 10). compileSdk stays ahead of this.
        targetSdk = 35
        // v0.3.1 milestone (PLAN-V0.3.1.md): version 0.3.1, build 6. The skin
        // reports its own 0.3.1 (content_skin.js VERSION and skin/manifest.json);
        // task v0.3.1g keeps the two in step.
        versionCode = 6
        versionName = "0.3.1"

        // Only the test phone is targeted. GeckoView also ships armeabi-v7a;
        // filtering keeps the debug APK to roughly one ABI's worth of engine.
        ndk {
            abiFilters += "arm64-v8a"
        }
    }

    signingConfigs {
        // The development sandbox mounts $HOME read-only, so AGP cannot create
        // its usual ~/.android/debug.keystore. A project-local debug key with
        // the conventional password keeps `adb install -r` upgrades working
        // across rebuilds. Regenerate with:
        //   keytool -genkeypair -keystore keystore/debug.keystore \
        //     -storepass android -alias androiddebugkey -keypass android \
        //     -keyalg RSA -keysize 2048 -validity 10000 \
        //     -dname "CN=Android Debug,O=Android,C=US"
        getByName("debug") {
            storeFile = rootProject.file("keystore/debug.keystore")
            storePassword = "android"
            keyAlias = "androiddebugkey"
            keyPassword = "android"
        }
    }

    buildTypes {
        debug {
            // Debug builds use the debug signing config, override included.
            isMinifyEnabled = false
        }
        release {
            // No signing config or shrinking yet; v1 ships debug APKs.
            isMinifyEnabled = false
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    packaging {
        // GeckoView loads its engine libraries from the extracted native
        // library directory, so the APK must extract them on install.
        jniLibs {
            useLegacyPackaging = true
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

dependencies {
    implementation(libs.geckoview)
    // ComponentActivity + OnBackPressedDispatcher, so back follows session
    // history and works with predictive back.
    implementation(libs.androidx.activity)
    // M5: pull-to-refresh container for the NestedGeckoView.
    implementation(libs.swiperefreshlayout)
    // M4: mux the separate v.redd.it DASH video and audio tracks into one file.
    implementation(libs.media3.transformer)
    implementation(libs.media3.common)
    // M6d native video player: ExoPlayer + DASH/HLS, and the surface/UI view.
    // HLS is v0.2b: comment videos hand the player an explicit v.redd.it HLS
    // playlist, so the player needs the HLS module next to DASH.
    implementation(libs.media3.exoplayer)
    implementation(libs.media3.exoplayer.dash)
    implementation(libs.media3.exoplayer.hls)
    implementation(libs.media3.ui)
    // M6b native gallery viewer: pager + image loading.
    implementation(libs.viewpager2)
    implementation(libs.coil)

    testImplementation(libs.junit)
}

// --- Skin packaging -----------------------------------------------------------
// The skin is a WebExtension that lives in the repository root at //skin. It is
// copied into the app's assets before assets are merged so later skin work is
// pure asset editing: no Gradle change is needed when skin files change.
val skinSourceDir = rootProject.layout.projectDirectory.dir("skin")
val skinAssetsDir = layout.projectDirectory.dir("src/main/assets/skin")

val syncSkinAssets = tasks.register<Copy>("syncSkinAssets") {
    group = "build"
    description = "Copies //skin into app/src/main/assets/skin before assets are merged."
    from(skinSourceDir)
    into(skinAssetsDir)
    includeEmptyDirs = false
}

tasks.configureEach {
    if (name.startsWith("merge") && name.endsWith("Assets")) {
        dependsOn(syncSkinAssets)
    }
}

tasks.named("preBuild") {
    dependsOn(syncSkinAssets)
}

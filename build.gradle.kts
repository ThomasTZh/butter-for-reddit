// Root build file. Plugin versions live in gradle/libs.versions.toml.
buildscript {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
    dependencies {
        // AGP 9 ships built-in Kotlin support and pins Kotlin Gradle plugin
        // (KGP) 2.2.10 at runtime. Declaring a newer KGP on the buildscript
        // classpath is the supported way to compile Butter with it; see
        // https://developer.android.com/build/migrate-to-built-in-kotlin
        // Keep this in sync with `kotlin` in gradle/libs.versions.toml (the
        // version catalog is not readable from a buildscript block).
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.5.0")
    }
}

plugins {
    alias(libs.plugins.android.application) apply false
}

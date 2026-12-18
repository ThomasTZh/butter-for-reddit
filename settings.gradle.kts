pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        // GeckoView is published by Mozilla, not on Maven Central.
        maven("https://maven.mozilla.org/maven2/") {
            name = "Mozilla"
        }
    }
}

rootProject.name = "butter"
include(":app")

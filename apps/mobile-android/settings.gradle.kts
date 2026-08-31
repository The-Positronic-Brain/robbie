pluginManagement {
    repositories {
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "robbie-android"

// :core holds everything that is not a screen — the wire client, the outbox and sync. It is
// a separate module so the Wear OS app (ADR 0017) can depend on the parts it needs without
// pulling in a phone UI, and so the outbox can be tested on the JVM without a device.
include(":core")
include(":phone")

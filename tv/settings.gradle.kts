// ViSUBLY TV: the Android TV app (Gradle project inside the ViSUBLY repo, see docs/HANDOFF.md).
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
    }
}
rootProject.name = "ViSUBLY-TV"
include(":app")

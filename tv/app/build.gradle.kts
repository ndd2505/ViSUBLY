plugins {
    id("com.android.application")
}

android {
    namespace = "xyz.duytheegg.visubly.tv"
    compileSdk = 36

    defaultConfig {
        applicationId = "xyz.duytheegg.visubly.tv"
        // Android 8+ TVs; the target TV (Xiaomi MiTV-MZTU0) runs Android 14 with 32-bit apps only.
        minSdk = 26
        targetSdk = 35
        versionCode = 3
        versionName = "0.3.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
        // Release code (not debuggable, R8) signed with the debug key: installs over a debug build on the test TV,
        // pairing kept, to measure real speed. node scripts/tv.js install --bench
        create("bench") {
            initWith(getByName("release"))
            signingConfig = signingConfigs.getByName("debug")
            matchingFallbacks += "release"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("androidx.recyclerview:recyclerview:1.4.0")
    implementation("androidx.media3:media3-exoplayer:1.11.1")
    implementation("androidx.media3:media3-ui:1.11.1")
    implementation("androidx.media3:media3-datasource-okhttp:1.11.1")

    testImplementation("junit:junit:4.13.2")
}

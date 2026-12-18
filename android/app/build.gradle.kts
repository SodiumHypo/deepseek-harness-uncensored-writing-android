plugins {
    alias(libs.plugins.android.application)
}

val engineOut: java.io.File = providers.gradleProperty("dsh.engineOut")
    .map { file(it) }
    .getOrElse(file("${rootProject.projectDir}/engine/out"))
val nativeOut: java.io.File = providers.gradleProperty("dsh.nativeOut")
    .map { file(it) }
    .getOrElse(file("${rootProject.projectDir}/native/out/jniLibs"))

android {
    namespace = "dev.dshuport.app"
    compileSdk {
        version = release(37) {
            minorApiLevel = 2
        }
    }

    defaultConfig {
        applicationId = "dev.dshuport.app"
        minSdk = 29
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
        ndk { abiFilters += "arm64-v8a" }
    }

    // Release signing comes from Gradle properties (never from the repo):
    // dsh.signing.storeFile, dsh.signing.storePassword, dsh.signing.keyAlias, dsh.signing.keyPassword.
    val signingProp = { k: String -> providers.gradleProperty("dsh.signing.$k").orNull }
    signingConfigs {
        if (signingProp("storeFile") != null) create("release") {
            storeFile = file(signingProp("storeFile")!!)
            storePassword = signingProp("storePassword")
            keyAlias = signingProp("keyAlias")
            keyPassword = signingProp("keyPassword")
            // minSdk 29 makes AGP drop v1 (JAR) signing, but some vendor installers only look for
            // META-INF signature files. Ship v1+v2+v3.
            enableV1Signing = true
            enableV2Signing = true
            enableV3Signing = true
        }
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
        }
        release {
            // R8 stays off until a minified build has been verified on a device.
            isMinifyEnabled = false
            isShrinkResources = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        buildConfig = true
    }

    packaging {
        jniLibs {
            // The native runtime is loaded from the APK's nativeLibraryDir by dlopen/exec;
            // legacy packaging extracts lib*.so there on install.
            useLegacyPackaging = true
        }
    }

    sourceSets["main"].jniLibs.directories += nativeOut.absolutePath
    sourceSets["main"].assets.directories += engineOut.absolutePath
}

kotlin {
    jvmToolchain(21)
}

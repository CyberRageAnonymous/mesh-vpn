plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
}

android {
    namespace = "com.cyberrage.meshvpn"
    compileSdk = 37

    defaultConfig {
        applicationId = "com.cyberrage.meshvpn"
        minSdk = 26
        targetSdk = 37
        versionCode = 1
        versionName = "0.1.0"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    // Keep all ABIs so the AAR native libs are there for sideloading.
    splits {
        abi {
            isEnable = false
        }
    }

    signingConfigs {
        create("release") {
            val ks = rootProject.file("release.keystore")
            val ksPath = System.getenv("MESH_KEYSTORE") ?: (project.findProperty("MESH_KEYSTORE") as String?)
            val ksFile = when {
                !ksPath.isNullOrBlank() -> rootProject.file(ksPath)
                ks.exists() -> ks
                else -> null
            }
            if (ksFile != null && ksFile.exists()) {
                storeFile = ksFile
                storePassword = System.getenv("MESH_KEYSTORE_PASSWORD") ?: (project.findProperty("MESH_KEYSTORE_PASSWORD") as String?) ?: ""
                keyAlias = System.getenv("MESH_KEY_ALIAS") ?: (project.findProperty("MESH_KEY_ALIAS") as String?) ?: "meshvpn"
                keyPassword = System.getenv("MESH_KEY_PASSWORD") ?: (project.findProperty("MESH_KEY_PASSWORD") as String?) ?: storePassword
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            isShrinkResources = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            // Fall back to debug signing so assembleRelease is always installable.
            val releaseSigning = signingConfigs.getByName("release")
            signingConfig = if (releaseSigning.storeFile != null) releaseSigning else signingConfigs.getByName("debug")
        }
        debug {
            // debug key is fine for sideloading
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlin {
        compilerOptions {
            jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
        }
    }

    buildFeatures {
        buildConfig = true
    }

    packaging {
        jniLibs {
            useLegacyPackaging = true
        }
    }
}

dependencies {
    implementation(fileTree(mapOf("dir" to "libs", "include" to listOf("*.aar", "*.jar"))))
    implementation(libs.kotlin.stdlib)

    testImplementation(libs.junit)
}

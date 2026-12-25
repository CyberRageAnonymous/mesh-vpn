package com.cyberrage.meshvpn

import android.app.Application

// One controller per app process. The service and the WebView bridge both
// reach the same instance through here.
class MeshApp : Application() {
    lateinit var controller: MeshController
        private set

    override fun onCreate() {
        super.onCreate()
        controller = MeshController(this)
    }
}

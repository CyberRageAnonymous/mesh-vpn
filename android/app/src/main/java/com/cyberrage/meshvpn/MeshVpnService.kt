package com.cyberrage.meshvpn

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.VpnService
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.provider.Settings
import android.util.Base64
import android.util.Log
import go.Seq
import hev.htproxy.TProxyService
import libv2ray.CoreCallbackHandler
import libv2ray.CoreController
import libv2ray.Libv2ray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

// Callbacks from the tunnel service back to the controller. Everything is
// fire-and-forget and exceptions are swallowed so a tearing-down service
// can never crash the app.
object EngineBus {
    interface Listener {
        fun onEngineStarted(nodeId: String)
        fun onEngineFailed(nodeId: String, message: String)
        fun onEngineStopped(nodeId: String?)
        fun onEngineDropped(nodeId: String, message: String)
    }

    @Volatile
    var listener: Listener? = null

    fun started(nodeId: String) {
        try {
            listener?.onEngineStarted(nodeId)
        } catch (_: Throwable) {
        }
    }

    fun failed(nodeId: String, message: String) {
        try {
            listener?.onEngineFailed(nodeId, message)
        } catch (_: Throwable) {
        }
    }

    fun stopped(nodeId: String?) {
        try {
            listener?.onEngineStopped(nodeId)
        } catch (_: Throwable) {
        }
    }

    fun dropped(nodeId: String, message: String) {
        try {
            listener?.onEngineDropped(nodeId, message)
        } catch (_: Throwable) {
        }
    }
}

// Foreground VpnService that owns the TUN interface, hev-socks5-tunnel and
// the Xray-core loop. The controller talks to it through intents and
// EngineBus callbacks.
class MeshVpnService : VpnService() {
    companion object {
        const val ACTION_START = "com.cyberrage.meshvpn.action.START"
        const val ACTION_STOP = "com.cyberrage.meshvpn.action.STOP"
        const val ACTION_BLOCK = "com.cyberrage.meshvpn.action.BLOCK"
        const val EXTRA_NODE = "node"
        const val EXTRA_DNS = "dns"
        const val CHANNEL_ID = "mesh_vpn"
        const val NOTIF_ID = 1001

        // I keep these readable so the controller can poll traffic and health
        // without binding to the service instance.
        @Volatile
        var activeCore: CoreController? = null

        @Volatile
        var engineAlive: Boolean = false

        @Volatile
        var activeNodeId: String? = null

        // I let the controller restart or block a live service in-process so a
        // background failover never hits the foreground-service start limits.
        @Volatile
        private var instance: MeshVpnService? = null

        fun requestLiveStart(nodeJson: String, dns: String): Boolean {
            val service = instance ?: return false
            return service.submitLiveStart(nodeJson, dns)
        }

        fun requestBlock(): Boolean {
            val service = instance ?: return false
            return service.submitBlock()
        }

        fun requestStop(): Boolean {
            val service = instance ?: return false
            return service.submitStop()
        }
    }

    private val executor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "mesh-engine").apply { isDaemon = true }
    }
    private val mainHandler = Handler(Looper.getMainLooper())

    private var tun: ParcelFileDescriptor? = null
    private var core: CoreController? = null
    private var runningNodeId: String? = null
    private var hevStarted = false
    private var foregroundStarted = false
    private var stoppedNotified = true

    @Volatile
    private var shuttingDown = false

    private val initLock = Any()
    private var coreEnvReady = false

    private val callbackHandler = object : CoreCallbackHandler {
        override fun startup(): Long = 0L

        override fun shutdown(): Long = 0L

        override fun onEmitStatus(code: Long, msg: String?): Long {
            if (BuildConfig.DEBUG) {
                Log.d("MeshCore", redact(msg ?: ""))
            }
            return 0L
        }
    }

    override fun onCreate() {
        super.onCreate()
        instance = this
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        if (action == ACTION_START) {
            // Android wants startForeground inside the window even if the payload is bad.
            ensureForeground(getString(R.string.notif_text_connecting))
            val nodeJson = intent.getStringExtra(EXTRA_NODE)
            val dns = intent.getStringExtra(EXTRA_DNS) ?: "cloudflare"
            val node = try {
                nodeJson?.let { nodeFromJson(JSONObject(it)) }
            } catch (_: Exception) {
                null
            }
            if (node == null) {
                stoppedNotified = false
                EngineBus.failed("", "Could not read the relay configuration.")
                finishService(null)
                return START_NOT_STICKY
            }
            executor.execute { startEngine(node, dns) }
        } else if (action == ACTION_BLOCK) {
            submitBlock()
        } else if (action == ACTION_STOP) {
            submitStop()
        } else {
            // A null intent after a process restart has nothing to resume.
            stopSelf()
        }
        return START_NOT_STICKY
    }

    override fun onRevoke() {
        executor.execute {
            val stoppedId = runningNodeId ?: activeNodeId
            stopEngineInternal(closeTun = true)
            if (stoppedId != null) {
                EngineBus.dropped(stoppedId, "VPN permission was revoked.")
            }
            finishService(stoppedId)
        }
        super.onRevoke()
    }

    override fun onDestroy() {
        try {
            val done = CompletableFuture<Unit>()
            executor.execute {
                val stoppedId = runningNodeId ?: activeNodeId
                stopEngineInternal(closeTun = true)
                notifyStoppedOnce(stoppedId)
                done.complete(Unit)
            }
            try {
                done.get(4, TimeUnit.SECONDS)
            } catch (_: Exception) {
            }
        } catch (_: Throwable) {
        }
        executor.shutdownNow()
        instance = null
        super.onDestroy()
    }

    private fun submitLiveStart(nodeJson: String, dns: String): Boolean {
        if (shuttingDown) return false
        return try {
            mainHandler.post {
                if (foregroundStarted) {
                    updateNotification(getString(R.string.notif_text_connecting))
                } else {
                    ensureForeground(getString(R.string.notif_text_connecting))
                }
            }
            executor.execute {
                val node = try {
                    nodeFromJson(JSONObject(nodeJson))
                } catch (_: Exception) {
                    null
                }
                if (node == null) {
                    stoppedNotified = false
                    EngineBus.failed("", "Could not read the relay configuration.")
                    finishService(null)
                    return@execute
                }
                startEngine(node, dns)
            }
            true
        } catch (_: Throwable) {
            false
        }
    }

    private fun submitBlock(): Boolean {
        return try {
            executor.execute {
                stopCoreAndHev()
                runningNodeId = null
                activeNodeId = null
                engineAlive = false
                updateNotification("Tunnel blocked - kill switch is on")
            }
            true
        } catch (_: Throwable) {
            false
        }
    }

    private fun submitStop(): Boolean {
        shuttingDown = true
        return try {
            executor.execute {
                val stoppedId = runningNodeId ?: activeNodeId
                stopEngineInternal(closeTun = true)
                stoppedNotified = false
                finishService(stoppedId)
            }
            true
        } catch (_: Throwable) {
            false
        }
    }

    // ---- engine lifecycle --------------------------------------------------

    private fun startEngine(node: MeshNode, dnsSetting: String) {
        shuttingDown = false
        stoppedNotified = false
        stopEngineInternal(closeTun = true)
        runningNodeId = node.id

        val engineDir = File(filesDir, "engine").apply { mkdirs() }
        val hevFile = File(engineDir, "hev-socks5-tunnel.yaml")
        val xrayFile = File(engineDir, "xray.json")

        try {
            ensureCoreEnv()
            val socksPort = findFreeLoopbackPort()
            val xrayJson = buildXrayConfig(node, socksPort, dnsSetting)
            val hevYaml = buildHevConfig(socksPort)
            xrayFile.writeText(xrayJson)
            hevFile.writeText(hevYaml)
        } catch (err: Throwable) {
            failStart(node.id, "Could not prepare the tunnel: ${redact(err.message ?: "unknown error")}")
            return
        }

        val pfd = try {
            val builder = Builder()
                .setSession("Mesh VPN")
                .setMtu(TUN_MTU)
                .addAddress(TUN_IPV4_ADDRESS, TUN_IPV4_PREFIX)
                .addAddress(TUN_IPV6_ADDRESS, TUN_IPV6_PREFIX)
                .addRoute("0.0.0.0", 0)
                .addRoute("::", 0)
                .addDnsServer(dnsServerFor(dnsSetting))
            try {
                builder.addDisallowedApplication(packageName)
            } catch (_: Exception) {
                // The package name should always resolve; ignore if it does not.
            }
            builder.establish()
        } catch (err: Throwable) {
            failStart(node.id, "Android did not allow the VPN interface: ${redact(err.message ?: "permission denied")}")
            return
        }
        if (pfd == null) {
            failStart(node.id, "Android did not allow the VPN interface. Check VPN permission and try again.")
            return
        }
        tun = pfd

        val xray = Libv2ray.newCoreController(callbackHandler)
        try {
            xray.startLoop(xrayFile.readText(), 0)
        } catch (err: Throwable) {
            try {
                xray.stopLoop()
            } catch (_: Throwable) {
            }
            failStart(node.id, "Could not start the tunnel core: ${redact(err.message ?: "unknown error")}")
            return
        }
        core = xray
        activeCore = xray

        val hevOk = try {
            TProxyService.TProxyStartService(hevFile.absolutePath, pfd.fd)
        } catch (err: Throwable) {
            if (BuildConfig.DEBUG) Log.w("MeshCore", "hev start failed: ${redact(err.message ?: "")}")
            false
        }
        if (!hevOk) {
            failStart(node.id, "Could not start the VPN tunnel.")
            return
        }
        hevStarted = true
        // TProxyStartService only means the thread was created; give hev a
        // moment to parse the YAML and confirm it is actually running.
        var hevAlive = false
        try {
            Thread.sleep(180)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        for (attempt in 0 until 8) {
            val running = try {
                TProxyService.TProxyIsRunning()
            } catch (_: Throwable) {
                false
            }
            if (running) {
                hevAlive = true
                break
            }
            try {
                Thread.sleep(80)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                break
            }
        }
        if (!hevAlive) {
            failStart(node.id, "Could not start the VPN tunnel.")
            return
        }
        engineAlive = true
        activeNodeId = node.id
        updateNotification(getString(R.string.notif_text_connected))
        if (BuildConfig.DEBUG) {
            val version = try {
                Libv2ray.checkVersionX()
            } catch (_: Throwable) {
                ""
            }
            if (version.isNotEmpty()) Log.d("MeshCore", version)
        }
        EngineBus.started(node.id)
    }

    private fun failStart(nodeId: String, message: String) {
        stopEngineInternal(closeTun = true)
        runningNodeId = null
        EngineBus.failed(nodeId, message)
        finishService(null)
    }

    private fun stopEngineInternal(closeTun: Boolean) {
        stopCoreAndHev()
        if (closeTun) {
            try {
                tun?.close()
            } catch (_: Throwable) {
            }
            tun = null
        }
        runningNodeId = null
        engineAlive = false
        activeNodeId = null
    }

    private fun stopCoreAndHev() {
        if (hevStarted) {
            try {
                TProxyService.TProxyStopService()
            } catch (err: Throwable) {
                if (BuildConfig.DEBUG) Log.w("MeshCore", "hev stop failed: ${redact(err.message ?: "")}")
            }
            hevStarted = false
        }
        val current = core
        core = null
        activeCore = null
        if (current != null) {
            try {
                if (current.isRunning) current.stopLoop()
            } catch (err: Throwable) {
                if (BuildConfig.DEBUG) Log.w("MeshCore", "core stop failed: ${redact(err.message ?: "")}")
            }
        }
        engineAlive = false
        activeNodeId = null
    }

    private fun finishService(stoppedId: String?) {
        notifyStoppedOnce(stoppedId)
        try {
            if (foregroundStarted) stopForeground(STOP_FOREGROUND_REMOVE)
        } catch (_: Throwable) {
        }
        foregroundStarted = false
        stopSelf()
    }

    private fun notifyStoppedOnce(nodeId: String?) {
        if (stoppedNotified) return
        stoppedNotified = true
        EngineBus.stopped(nodeId)
    }

    // ---- foreground notification ------------------------------------------

    private fun ensureForeground(text: String) {
        createChannel()
        val notification = buildNotification(text)
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            } else {
                startForeground(NOTIF_ID, notification)
            }
            foregroundStarted = true
        } catch (err: Throwable) {
            if (BuildConfig.DEBUG) Log.w("MeshCore", "startForeground failed: ${redact(err.message ?: "")}")
            try {
                startForeground(NOTIF_ID, notification)
                foregroundStarted = true
            } catch (_: Throwable) {
            }
        }
    }

    private fun updateNotification(text: String) {
        try {
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.notify(NOTIF_ID, buildNotification(text))
        } catch (_: Throwable) {
        }
    }

    private fun createChannel() {
        try {
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (manager.getNotificationChannel(CHANNEL_ID) != null) return
            val channel = NotificationChannel(
                CHANNEL_ID,
                getString(R.string.notif_channel_name),
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = getString(R.string.notif_channel_desc)
                setShowBadge(false)
            }
            manager.createNotificationChannel(channel)
        } catch (_: Throwable) {
        }
    }

    private fun buildNotification(text: String): Notification {
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val contentIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            flags,
        )
        return Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_mesh)
            .setContentTitle(getString(R.string.notif_title))
            .setContentText(text)
            .setContentIntent(contentIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_SERVICE)
            .build()
    }

    // ---- core environment --------------------------------------------------

    private fun ensureCoreEnv() {
        synchronized(initLock) {
            if (coreEnvReady) return
            Seq.setContext(applicationContext)
            val assetDir = getDir("assets", Context.MODE_PRIVATE).absolutePath
            Libv2ray.initCoreEnv(assetDir, xudpBaseKey())
            coreEnvReady = true
        }
    }

    private fun xudpBaseKey(): String {
        return try {
            val androidId = Settings.Secure.getString(contentResolver, Settings.Secure.ANDROID_ID) ?: ""
            val bytes = androidId.toByteArray(Charsets.UTF_8).copyOf(32)
            Base64.encodeToString(bytes, Base64.NO_PADDING or Base64.URL_SAFE)
        } catch (_: Exception) {
            ""
        }
    }

    private fun nodeFromJson(obj: JSONObject): MeshNode {
        val id = obj.optString("id", "")
        val address = obj.optString("address", "")
        if (id.isEmpty() || address.isEmpty()) throw IllegalArgumentException("bad node")
        return MeshNode(
            id = id,
            name = obj.optString("name", address),
            address = address,
            port = obj.optInt("port", 443),
            uuid = obj.optString("uuid", ""),
            path = obj.optString("path", "/mesh"),
            host = obj.optString("host", address),
            sni = obj.optString("sni", address),
            fingerprint = obj.optString("fingerprint", "chrome"),
            source = obj.optString("source", "manual"),
            subscriptionId = if (obj.has("subscriptionId") && !obj.isNull("subscriptionId")) obj.optString("subscriptionId") else null,
            createdAt = obj.optLong("createdAt", 0L),
        )
    }
}

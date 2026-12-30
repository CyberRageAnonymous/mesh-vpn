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
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

// Tunnel service callbacks. Fire-and-forget; exceptions are swallowed so a
// dying service can't crash the app.
object EngineBus {
    interface Listener {
        fun onEngineStarted(nodeId: String, startToken: Long)
        fun onEngineFailed(nodeId: String, message: String, startToken: Long)
        fun onEngineStopped(nodeId: String?, startToken: Long)
        fun onEngineDropped(nodeId: String, message: String)
        fun onEngineColo(nodeId: String, colo: String, country: String?) {
        }
    }

    @Volatile
    var listener: Listener? = null

    fun started(nodeId: String, startToken: Long) {
        try {
            listener?.onEngineStarted(nodeId, startToken)
        } catch (_: Throwable) {
        }
    }

    fun failed(nodeId: String, message: String, startToken: Long) {
        try {
            listener?.onEngineFailed(nodeId, message, startToken)
        } catch (_: Throwable) {
        }
    }

    fun stopped(nodeId: String?, startToken: Long) {
        try {
            listener?.onEngineStopped(nodeId, startToken)
        } catch (_: Throwable) {
        }
    }

    fun dropped(nodeId: String, message: String) {
        try {
            listener?.onEngineDropped(nodeId, message)
        } catch (_: Throwable) {
        }
    }

    fun colo(nodeId: String, colo: String, country: String? = null) {
        try {
            listener?.onEngineColo(nodeId, colo, country)
        } catch (_: Throwable) {
        }
    }
}

// Foreground VpnService: TUN interface, hev-socks5-tunnel and the Xray loop.
// The controller reaches it with intents + EngineBus callbacks.
class MeshVpnService : VpnService() {
    companion object {
        const val ACTION_START = "com.cyberrage.meshvpn.action.START"
        const val ACTION_STOP = "com.cyberrage.meshvpn.action.STOP"
        const val ACTION_BLOCK = "com.cyberrage.meshvpn.action.BLOCK"
        const val EXTRA_NODE = "node"
        const val EXTRA_DNS = "dns"
        const val EXTRA_WARP_COUNTRY = "warpCountry"
        const val EXTRA_START_EPOCH = "startEpoch"
        const val EXTRA_START_TOKEN = "startToken"
        const val CHANNEL_ID = "mesh_vpn"
        const val NOTIF_ID = 1001
        private val lifecycleLock = Any()
        private var stopEpoch = 0L
        private val AETHER_COLO_RE = Regex("""\bvia\s+([A-Z]{3})\b""")
        private val AETHER_EXIT_RE = Regex("""(?:gool|masque)\s+exit:\s*[^,\r\n]+,\s*([A-Z]{2})\s+via\s+([A-Z]{3})\b""")
        private const val AETHER_READY_TIMEOUT_MS = 90_000L
        private const val PINNED_PEER_READY_TIMEOUT_MS = 12_000L

        // Kept readable so the controller can poll traffic and health without
        // binding to the service instance.
        @Volatile
        var activeCore: CoreController? = null

        // Xray's local SOCKS port. The controller probes WARP through it.
        @Volatile
        var activeSocksPort: Int = 0

        @Volatile
        var engineAlive: Boolean = false

        @Volatile
        var activeNodeId: String? = null

        // Lets the controller restart or block a live service in-process, so a
        // background failover never hits foreground-service start limits.
        @Volatile
        private var instance: MeshVpnService? = null

        fun currentStopEpoch(): Long = synchronized(lifecycleLock) { stopEpoch }

        fun requestLiveStart(
            nodeJson: String,
            dns: String,
            warpCountry: String,
            startToken: Long,
            startEpoch: Long,
        ): Boolean {
            val service = instance ?: return false
            return service.submitLiveStart(nodeJson, dns, warpCountry, startToken, startEpoch)
        }

        fun requestBlock(): Boolean {
            val service = instance ?: return false
            return service.submitBlock()
        }

        fun requestStop(): Boolean {
            val service = instance
            if (service != null) return service.submitStop()
            // No service yet: still invalidate any start intent already on its
            // way to Android so it can't bring a tunnel up behind a cancel.
            synchronized(lifecycleLock) { stopEpoch += 1 }
            return false
        }
    }

    private val executor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "mesh-engine").apply { isDaemon = true }
    }
    private val mainHandler = Handler(Looper.getMainLooper())

    private var tun: ParcelFileDescriptor? = null
    private var core: CoreController? = null
    @Volatile
    private var runningNodeId: String? = null
    private var hevStarted = false
    private var foregroundStarted = false
    private var stoppedNotified = true
    @Volatile
    private var engineStartToken = 0L

    @Volatile
    private var shuttingDown = false

    // Aether (WARP) child process. I only touch this on the engine thread,
    // apart from the identity check in the reader thread below.
    @Volatile
    private var aetherProcess: Process? = null
    private var aetherReader: Thread? = null

    @Volatile
    private var aetherNodeId: String? = null

    @Volatile
    private var aetherStopping = false

    @Volatile
    private var aetherListening = false

    private class AetherReadyState {
        val latch = CountDownLatch(1)

        @Volatile
        var ready = false
    }

    @Volatile
    private var aetherReadyState: AetherReadyState? = null

    @Volatile
    private var aetherPinnedPeer = false

    @Volatile
    private var aetherExpectedCountry: String? = null

    @Volatile
    private var aetherDropSent = false

    @Volatile
    private var lastAetherColo: String? = null

    @Volatile
    private var lastAetherCountry: String? = null
    private val aetherLogLock = Any()
    private val aetherLines = mutableListOf<String>()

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
            val warpCountry = intent.getStringExtra(EXTRA_WARP_COUNTRY) ?: DEFAULT_WARP_COUNTRY
            val startEpoch = intent.getLongExtra(EXTRA_START_EPOCH, currentStopEpoch())
            val startToken = intent.getLongExtra(EXTRA_START_TOKEN, 0L)
            val node = try {
                nodeJson?.let { nodeFromJson(JSONObject(it)) }
            } catch (_: Exception) {
                null
            }
            if (node == null) {
                engineStartToken = startToken
                stoppedNotified = false
                EngineBus.failed("", "Could not read the relay configuration.", startToken)
                finishService(null)
                return START_NOT_STICKY
            }
            executor.execute {
                engineStartToken = startToken
                startEngine(node, dns, warpCountry, startEpoch, startToken)
            }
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
        aetherStopping = true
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
        activeSocksPort = 0
        executor.shutdownNow()
        instance = null
        super.onDestroy()
    }

    private fun submitLiveStart(
        nodeJson: String,
        dns: String,
        warpCountry: String,
        startToken: Long,
        startEpoch: Long,
    ): Boolean {
        synchronized(lifecycleLock) {
            if (shuttingDown || stopEpoch != startEpoch) return false
        }
        return try {
            mainHandler.post {
                if (foregroundStarted) {
                    updateNotification(getString(R.string.notif_text_connecting))
                } else {
                    ensureForeground(getString(R.string.notif_text_connecting))
                }
            }
            executor.execute {
                engineStartToken = startToken
                val node = try {
                    nodeFromJson(JSONObject(nodeJson))
                } catch (_: Exception) {
                    null
                }
                if (node == null) {
                    stoppedNotified = false
                    EngineBus.failed("", "Could not read the relay configuration.", startToken)
                    finishService(null)
                    return@execute
                }
                startEngine(node, dns, warpCountry, startEpoch, startToken)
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
        synchronized(lifecycleLock) {
            shuttingDown = true
            stopEpoch += 1
        }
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

    private fun startEngine(
        node: MeshNode,
        dnsSetting: String,
        warpCountry: String,
        startEpoch: Long,
        startToken: Long,
    ) {
        engineStartToken = startToken
        fun startAborted(): Boolean = synchronized(lifecycleLock) {
            shuttingDown || stopEpoch != startEpoch
        }
        // A stop queued before this task runs wins, even if the start intent
        // was already delivered. Otherwise a quick cancel can spawn a tunnel
        // behind the controller's back.
        val aborted = synchronized(lifecycleLock) {
            if (stopEpoch != startEpoch) {
                true
            } else {
                shuttingDown = false
                false
            }
        }
        if (aborted) {
            // Stop tasks may have run before this start task and already
            // emitted a tokenless stop. Force one for this start token so the
            // controller can unblock its cancel path.
            stoppedNotified = false
            finishService(null, startToken)
            return
        }
        stoppedNotified = false
        stopEngineInternal(closeTun = true)
        aetherStopping = false
        aetherListening = false
        aetherReadyState = null
        aetherPinnedPeer = false
        aetherExpectedCountry = null
        aetherDropSent = false
        lastAetherColo = null
        lastAetherCountry = null
        activeSocksPort = 0
        runningNodeId = node.id

        val engineDir = File(filesDir, "engine").apply { mkdirs() }
        val hevFile = File(engineDir, "hev-socks5-tunnel.yaml")
        val xrayFile = File(engineDir, "xray.json")

        // I spawn Aether first so its scan overlaps with the core setup below.
        var aetherPort: Int? = null
        if (node.kind == "warp") {
            val binary = File(applicationInfo.nativeLibraryDir, "libaether.so")
            if (!binary.exists()) {
                failStart(node.id, AETHER_MISSING_ERROR)
                return
            }
            try {
                aetherPort = spawnAether(node, binary, warpCountry)
            } catch (err: Throwable) {
                failStart(node.id, aetherSpawnFailure(err))
                return
            }
        }

        try {
            ensureCoreEnv()
            var socksPort = findFreeLoopbackPort()
            var tries = 0
            while (aetherPort != null && socksPort == aetherPort && tries < 10) {
                socksPort = findFreeLoopbackPort()
                tries += 1
            }
            val xrayJson = buildXrayConfig(node, socksPort, dnsSetting, upstreamSocksPort = aetherPort)
            val hevYaml = buildHevConfig(socksPort)
            xrayFile.writeText(xrayJson)
            hevFile.writeText(hevYaml)
            activeSocksPort = socksPort
        } catch (err: Throwable) {
            Log.w("MeshCore", "prepare tunnel failed: ${redact(err.message ?: "unknown error")}")
            failStart(node.id, START_FAILED_ERROR)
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
                // Relays resolve through Google DoH 8.8.8.8 because Workers
                // cannot dial Cloudflare IPs; WARP keeps the user's pick.
                .addDnsServer(if (node.kind == "warp") dnsServerFor(dnsSetting) else "8.8.8.8")
            builder.setBlocking(true)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                builder.setMetered(false)
            }
            try {
                builder.addDisallowedApplication(packageName)
            } catch (_: Exception) {
                // The package name should always resolve; ignore if it does not.
            }
            builder.establish()
        } catch (err: Throwable) {
            Log.w("MeshCore", "VPN interface failed: ${redact(err.message ?: "permission denied")}")
            failStart(node.id, START_FAILED_ERROR)
            return
        }
        if (pfd == null) {
            failStart(node.id, START_FAILED_ERROR)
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
            Log.w("MeshCore", "tunnel core failed: ${redact(err.message ?: "unknown error")}")
            failStart(node.id, START_FAILED_ERROR)
            return
        }
        core = xray
        activeCore = xray

        // Start hev right away so it is ready while Aether is still connecting.
        val hevOk = try {
            TProxyService.TProxyStartService(hevFile.absolutePath, pfd.fd)
        } catch (err: Throwable) {
            if (BuildConfig.DEBUG) Log.w("MeshCore", "hev start failed: ${redact(err.message ?: "")}")
            false
        }
        if (!hevOk) {
            failStart(node.id, START_FAILED_ERROR)
            return
        }
        hevStarted = true
        // TProxyStartService only means the thread started; poll until it
        // confirms it parsed the YAML and is running.
        var hevAlive = false
        for (attempt in 0 until 22) {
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
                Thread.sleep(20)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                break
            }
        }
        if (!hevAlive) {
            failStart(node.id, START_FAILED_ERROR)
            return
        }
        if (node.kind == "warp") {
            var proc = aetherProcess
            var port = aetherPort
            var readyState = aetherReadyState
            val pinned = aetherPinnedPeer
            var ready = proc != null && port != null && readyState != null &&
                waitForAetherListening(
                    proc,
                    readyState,
                    if (pinned) PINNED_PEER_READY_TIMEOUT_MS else AETHER_READY_TIMEOUT_MS,
                )
            if (startAborted()) {
                stopEngineInternal(closeTun = true)
                return
            }
            if (!ready && pinned) {
                // Saved gateway is stale or rejected us. Drop the pin and scan
                // fresh on the same loopback port the core already points at.
                stopAether()
                val binary = File(applicationInfo.nativeLibraryDir, "libaether.so")
                val freshPort = try {
                    spawnAether(node, binary, warpCountry, allowPeer = false, preferredPort = aetherPort)
                } catch (err: Throwable) {
                    failStart(node.id, aetherSpawnFailure(err))
                    return
                }
                proc = aetherProcess
                port = freshPort
                readyState = aetherReadyState
                ready = proc != null && readyState != null &&
                    waitForAetherListening(proc, readyState, AETHER_READY_TIMEOUT_MS)
                if (startAborted()) {
                    stopEngineInternal(closeTun = true)
                    return
                }
            }
            if (!ready || proc == null || port == null) {
                failStart(node.id, aetherStartFailure(proc))
                return
            }
            aetherListening = true
            if (!proc.isAlive || aetherStopping) {
                failStart(node.id, aetherStartFailure(proc))
                return
            }
            val pinnedCountry = if (isWarpCountry(warpCountry)) warpCountry else DEFAULT_WARP_COUNTRY
            if (!usesPsiphon(pinnedCountry)) {
                rememberAetherPinnedPeer(File(filesDir, "aether"), pinnedCountry)
            }
        }
        if (startAborted()) {
            stopEngineInternal(closeTun = true)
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
        EngineBus.started(node.id, startToken)
        // Aether may have logged its exit before the controller was ready.
        if (node.kind == "warp") {
            val colo = lastAetherColo
            val country = lastAetherCountry
            if (!colo.isNullOrEmpty() || !country.isNullOrEmpty()) {
                EngineBus.colo(node.id, colo.orEmpty(), country)
            }
        }
    }

    private fun failStart(nodeId: String, message: String) {
        aetherStopping = true
        stopEngineInternal(closeTun = true)
        runningNodeId = null
        EngineBus.failed(nodeId, message, engineStartToken)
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
        activeSocksPort = 0
        aetherStopping = true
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
        stopAether()
    }

    // ---- aether warp --------------------------------------------------------

    private fun spawnAether(
        node: MeshNode,
        binary: File,
        country: String?,
        allowPeer: Boolean = true,
        preferredPort: Int? = null,
    ): Int {
        // Aether checks --exit-loc before serving SOCKS and every 60s, so pin
        // the exit to the selected country. IR uses plain MASQUE (exits in
        // Iran). NL/GB/FI/US use a matching NAT64; the rest handshake through
        // Psiphon there.
        val exitCountry = if (isWarpCountry(country)) country!! else DEFAULT_WARP_COUNTRY
        val plain = usesPlainMasque(exitCountry)
        val psiphon = usesPsiphon(exitCountry)
        if (
            psiphon &&
            (!File(applicationInfo.nativeLibraryDir, "libpsiphon.so").exists() ||
                !File(applicationInfo.nativeLibraryDir, "liblyrebird.so").exists())
        ) {
            throw IllegalStateException(AETHER_PSIPHON_MISSING_ERROR)
        }
        val aetherDir = File(filesDir, "aether").apply { mkdirs() }
        // Warm connects reuse the last good MASQUE gateway for the same
        // country. Psiphon exits spend most of their time in the helper, so
        // skip the pin there.
        val peer = if (!psiphon && allowPeer) readAetherPinnedPeer(aetherDir, exitCountry) else null
        val port = preferredPort ?: findFreeLoopbackPort()
        aetherStopping = false
        aetherListening = false
        val readyState = AetherReadyState()
        aetherReadyState = readyState
        aetherPinnedPeer = peer != null
        aetherExpectedCountry = exitCountry
        aetherDropSent = false
        lastAetherColo = null
        lastAetherCountry = null
        synchronized(aetherLogLock) { aetherLines.clear() }
        val config = File(aetherDir, "warp-masque.toml")
        // --no-data-check drops Aether's own end-to-end data-plane probes on
        // both the MASQUE and the inner WireGuard side (about 755ms plus 410ms
        // on a warm connect). They ask the tunnel what --exit-loc already
        // asks: the exit check is an HTTP request through the finished tunnel
        // and runs before the socks5 line, so a gateway that cannot carry
        // traffic never serves. The controller's trace probe still verifies
        // real traffic and the exact exit country before status becomes
        // connected.
        val args = mutableListOf(
            binary.absolutePath,
            // gool = WireGuard inside MASQUE.
            if (plain) "--masque" else "--gool",
            "--turbo",
            "-4",
            "--quick-reconnect",
            "--no-data-check",
            "--exit-loc",
            exitCountry,
        )
        if (psiphon) {
            args += listOf("--handshake-via", exitCountry)
        } else if (!plain) {
            args += listOf("--nat64", exitCountry)
        }
        if (peer != null) {
            args += listOf("--peer", peer, "--startup-secs", PINNED_PEER_STARTUP_SECS.toString())
        }
        args += listOf(
            "--native-lib-dir",
            applicationInfo.nativeLibraryDir,
            "--bind",
            "127.0.0.1:$port",
            "--masque-config",
            config.absolutePath,
            "--log-level",
            "info",
        )
        val proc = ProcessBuilder(args).directory(aetherDir).redirectErrorStream(true).start()
        aetherProcess = proc
        aetherNodeId = node.id
        val reader = Thread(Runnable { readAetherOutput(proc, node.id, readyState) }, "mesh-aether").apply { isDaemon = true }
        aetherReader = reader
        reader.start()
        return port
    }

    private fun readAetherOutput(proc: Process, nodeId: String, readyState: AetherReadyState) {
        try {
            val reader = proc.inputStream.bufferedReader(Charsets.UTF_8)
            while (true) {
                val line = reader.readLine() ?: break
                rememberAetherLine(line)
                if (line.contains("socks5 server listening", ignoreCase = true) &&
                    aetherProcess === proc && !aetherStopping
                ) {
                    readyState.ready = true
                    readyState.latch.countDown()
                }
                val exit = AETHER_EXIT_RE.find(line)
                val exitCountry = exit?.groupValues?.get(1)?.takeIf { it != "XX" && Regex("^[A-Z]{2}$").matches(it) }
                val expectedCountry = aetherExpectedCountry
                if (exitCountry != null && expectedCountry != null && exitCountry != expectedCountry) {
                    // Aether logs a rejected exit before retrying.
                    continue
                }
                val exitColo = exit?.groupValues?.get(2)?.takeIf { Regex("^[A-Z]{3}$").matches(it) }
                val colo = exitColo ?: AETHER_COLO_RE.find(line)?.groupValues?.get(1)?.takeIf { Regex("^[A-Z]{3}$").matches(it) }
                val coloChanged = !colo.isNullOrEmpty() && colo != lastAetherColo
                val countryChanged = !exitCountry.isNullOrEmpty() && exitCountry != lastAetherCountry
                if (coloChanged) lastAetherColo = colo
                if (countryChanged) lastAetherCountry = exitCountry
                if (coloChanged || countryChanged) {
                    EngineBus.colo(nodeId, lastAetherColo.orEmpty(), lastAetherCountry)
                }
            }
        } catch (_: Throwable) {
            // Stream ends when the process is stopped; waitFor below gives the real exit.
        }
        if (aetherProcess === proc) readyState.latch.countDown()
        val exitCode = try {
            proc.waitFor()
        } catch (_: Throwable) {
            -1
        }
        if (aetherStopping || shuttingDown) return
        if (aetherProcess !== proc || aetherNodeId != nodeId || runningNodeId != nodeId) return
        if (!aetherListening || !engineAlive || aetherDropSent) return
        aetherDropSent = true
        Log.w("MeshCore", "Aether WARP exited with code $exitCode")
        EngineBus.dropped(nodeId, WARP_STOPPED_ERROR)
    }

    private fun rememberAetherLine(line: String) {
        val clean = redact(line.trim()).take(500)
        if (clean.isEmpty()) return
        synchronized(aetherLogLock) {
            while (aetherLines.size >= 100) aetherLines.removeAt(0)
            aetherLines.add(clean)
        }
    }

    private fun aetherTail(): String {
        val joined = synchronized(aetherLogLock) {
            aetherLines.takeLast(5).joinToString(" ")
        }
        return redactTail(joined, 600)
    }

    private fun aetherSpawnFailure(err: Throwable): String {
        // I surface the missing-helper error exactly; other spawn failures get
        // a short public line and the raw detail goes to logcat.
        return if (err.message == AETHER_PSIPHON_MISSING_ERROR) {
            AETHER_PSIPHON_MISSING_ERROR
        } else {
            Log.w("MeshCore", "Aether spawn failed: ${redact(err.message ?: "unknown error")}")
            WARP_UNREACHABLE_ERROR
        }
    }

    private fun aetherStartFailure(proc: Process?): String {
        val tail = aetherTail()
        if (tail.isNotEmpty()) Log.w("MeshCore", "Aether tail: ${redactTail(tail, 400)}")
        return if (proc != null && !proc.isAlive) {
            val code = try {
                proc.exitValue()
            } catch (_: Throwable) {
                -1
            }
            Log.w("MeshCore", "Aether WARP exited with code $code before listening")
            WARP_STOPPED_ERROR
        } else {
            WARP_UNREACHABLE_ERROR
        }
    }

    private fun waitForAetherListening(proc: Process, readyState: AetherReadyState, timeoutMs: Long): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (aetherStopping || shuttingDown) return false
            if (!proc.isAlive) return false
            // Aether confirms its own SOCKS listener only after the exit is
            // accepted; a TCP connect could win before that check.
            if (readyState.ready) return true
            try {
                val remaining = deadline - System.currentTimeMillis()
                if (remaining <= 0) break
                readyState.latch.await(minOf(remaining, 1000L), TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return false
            }
        }
        return readyState.ready && proc.isAlive
    }

    private fun stopAether() {
        aetherStopping = true
        val proc = aetherProcess
        val reader = aetherReader
        aetherProcess = null
        aetherNodeId = null
        aetherListening = false
        aetherPinnedPeer = false
        aetherExpectedCountry = null
        aetherReadyState?.latch?.countDown()
        aetherReadyState = null
        if (proc != null) {
            try {
                proc.destroy()
            } catch (_: Throwable) {
            }
            var exited = false
            try {
                exited = proc.waitFor(1500, TimeUnit.MILLISECONDS)
            } catch (_: Throwable) {
                exited = !proc.isAlive
            }
            if (!exited && proc.isAlive) {
                try {
                    proc.destroyForcibly()
                } catch (_: Throwable) {
                }
                try {
                    proc.waitFor(500, TimeUnit.MILLISECONDS)
                } catch (_: Throwable) {
                }
            }
            try {
                proc.inputStream.close()
            } catch (_: Throwable) {
            }
            try {
                proc.errorStream.close()
            } catch (_: Throwable) {
            }
            try {
                proc.outputStream.close()
            } catch (_: Throwable) {
            }
        }
        // Don't join the reader from itself. Identity files stay.
        if (reader != null && reader !== Thread.currentThread()) {
            try {
                reader.join(500)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }
        if (aetherReader === reader) {
            aetherReader = null
        }
    }

    private fun finishService(stoppedId: String?, token: Long = engineStartToken) {
        notifyStoppedOnce(stoppedId, token)
        try {
            if (foregroundStarted) stopForeground(STOP_FOREGROUND_REMOVE)
        } catch (_: Throwable) {
        }
        foregroundStarted = false
        stopSelf()
    }

    private fun notifyStoppedOnce(nodeId: String?, token: Long = engineStartToken) {
        if (stoppedNotified) return
        stoppedNotified = true
        EngineBus.stopped(nodeId, token)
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
        val kind = if (obj.optString("kind", "vless").trim().lowercase() == "warp") "warp" else "vless"
        val warp = kind == "warp"
        return MeshNode(
            id = id,
            kind = kind,
            name = obj.optString("name", address),
            address = address,
            port = obj.optInt("port", 443),
            uuid = obj.optString("uuid", ""),
            path = if (warp) obj.optString("path", "") else obj.optString("path", "/mesh"),
            host = if (warp) obj.optString("host", "") else obj.optString("host", address),
            sni = if (warp) obj.optString("sni", "") else obj.optString("sni", address),
            fingerprint = if (warp) obj.optString("fingerprint", "") else obj.optString("fingerprint", "chrome"),
            source = obj.optString("source", "manual"),
            subscriptionId = if (obj.has("subscriptionId") && !obj.isNull("subscriptionId")) obj.optString("subscriptionId") else null,
            createdAt = obj.optLong("createdAt", 0L),
        )
    }
}

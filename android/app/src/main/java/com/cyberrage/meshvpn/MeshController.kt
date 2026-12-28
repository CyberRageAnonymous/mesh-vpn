package com.cyberrage.meshvpn

import android.app.Application
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.net.VpnService
import android.os.Handler
import android.os.Looper
import hev.htproxy.TProxyService
import org.json.JSONObject
import java.net.URI
import java.net.URL
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

// MainActivity implements this so the controller can ask Android for VPN consent.
interface VpnConsentHost {
    fun requestVpnConsent(): CompletableFuture<Boolean>
}

// All Android state lives here, mutated on one worker thread, so no locks
// needed. Keeps Android close to the desktop controller.
class MeshController(private val app: Application) : EngineBus.Listener {
    private data class EngineStartResult(val ok: Boolean, val message: String?)

    private val worker = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "mesh-controller").apply { isDaemon = true }
    }
    private val scheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "mesh-timer").apply { isDaemon = true }
    }
    private val mainHandler = Handler(Looper.getMainLooper())
    private val store = MeshStore(app)
    private val state: MeshState = store.load()

    @Volatile
    private var stateJsonCache: String = "{}"

    @Volatile
    private var eventSink: ((String) -> Unit)? = null

    @Volatile
    private var consentHost: VpnConsentHost? = null

    private var engineReady = false
    private val engineLock = Any()
    private var serviceActive = false
    private var pendingStart: CompletableFuture<EngineStartResult>? = null
    private var pendingStop: CompletableFuture<Boolean>? = null

    private val monitorMs = 30_000L
    private val failoverWindowMs = 60_000L
    private val failoverMax = 3
    private var monitorFuture: ScheduledFuture<*>? = null
    private val monitorQueued = AtomicBoolean(false)
    private var failoverTimes: MutableList<Long> = ArrayList()
    private var tunnelProbeFailures = 0
    private val tunnelProbeFailureLimit = 3
    private var pendingColo: String? = null
    private var pendingCountry: String? = null
    private var warpCountryMismatchSeen = false
    private var lastWarpProbeCountry: String? = null

    private var dirty = false
    private var saveScheduled = false
    private var trafficPollQueued = AtomicBoolean(false)
    private var lastTrafficPollMs = 0L

    init {
        stateJsonCache = state.toJson().toString()
        EngineBus.listener = this
        try {
            scheduler.scheduleAtFixedRate({
                if (trafficPollQueued.compareAndSet(false, true)) {
                    worker.execute {
                        try {
                            pollTraffic()
                        } finally {
                            trafficPollQueued.set(false)
                        }
                    }
                }
            }, 1000, 1000, TimeUnit.MILLISECONDS)
        } catch (_: Throwable) {
            // Timer failed to start; the tunnel still works without live graphs.
        }
    }

    // ---- bridge ------------------------------------------------------------

    fun submitRaw(requestJson: String, respond: (id: String, responseJson: String) -> Unit) {
        val request = try {
            JSONObject(requestJson)
        } catch (_: Exception) {
            null
        }
        if (request == null) {
            respond("", errorJson("Could not read that request."))
            return
        }
        val id = request.opt("id")?.toString() ?: ""
        val method = request.optString("method", "")
        val params = request.optJSONObject("params") ?: JSONObject()
        worker.execute {
            val response = try {
                val result = handle(method, params)
                JSONObject().put("ok", true).put("result", result).toString()
            } catch (err: Throwable) {
                errorJson(errorMessage(err))
            }
            try {
                respond(id, response)
            } catch (_: Throwable) {
                // The WebView may already be gone.
            }
        }
    }

    fun setEventSink(sink: ((String) -> Unit)?) {
        eventSink = sink
    }

    fun setConsentHost(host: VpnConsentHost?) {
        consentHost = host
    }

    fun stateEventJson(): String = "{\"type\":\"state\",\"state\":$stateJsonCache}"

    fun autoConnect() {
        worker.execute {
            if (!state.settings.autoConnect || state.nodes.isEmpty()) return@execute
            if (state.status != "disconnected") return@execute
            try {
                doConnect(JSONObject(), interactive = true)
            } catch (err: Throwable) {
                addLog("warn", "Auto connect failed: ${redact(err.message ?: "no live relays")}")
                commit()
            }
        }
    }

    private fun errorJson(message: String): String =
        JSONObject().put("ok", false).put("error", message).toString()

    private fun errorMessage(err: Throwable): String {
        if (err is MeshException) return err.message ?: "Something went wrong."
        val text = redact(err.message ?: "Something went wrong.")
        return if (text.length > 300) text.take(300) else text
    }

    private fun handle(method: String, params: JSONObject): Any = when (method) {
        "getState" -> snapshot()
        "connect" -> {
            doConnect(params, interactive = true)
            snapshot()
        }
        "disconnect" -> doDisconnect()
        "selectNode" -> selectNode(params)
        "updateSettings" -> updateSettings(params)
        "addNodes" -> addNodes(params)
        "removeNode" -> removeNode(params)
        "testNodes" -> testNodesRpc()
        "refreshSubscriptions" -> refreshSubscriptions()
        "resetTraffic" -> resetTraffic()
        "clearLogs" -> clearLogs()
        "copyText" -> copyText(params)
        "openExternal" -> openExternal(params)
        else -> throw MeshException("Unknown method: $method")
    }

    // ---- state helpers -----------------------------------------------------

    private fun snapshot(): JSONObject {
        state.status = state.traffic.status
        state.engine = state.engine.copy(ready = engineReady)
        val json = state.toJson()
        stateJsonCache = json.toString()
        return json
    }

    private fun emitState() {
        val sink = eventSink ?: return
        val event = "{\"type\":\"state\",\"state\":$stateJsonCache}"
        try {
            sink(event)
        } catch (_: Throwable) {
        }
    }

    private fun commit(saveDelayMs: Long = 400) {
        snapshot()
        dirty = true
        scheduleSave(saveDelayMs)
        emitState()
    }

    private fun scheduleSave(delayMs: Long = 400) {
        if (saveScheduled) return
        saveScheduled = true
        try {
            scheduler.schedule({
                worker.execute {
                    saveScheduled = false
                    persistIfDirty()
                }
            }, delayMs, TimeUnit.MILLISECONDS)
        } catch (_: Throwable) {
            saveScheduled = false
        }
    }

    private fun persistIfDirty() {
        if (!dirty) return
        dirty = false
        try {
            store.save(state)
        } catch (_: Throwable) {
            dirty = true
        }
    }

    private fun persistNow() {
        dirty = false
        try {
            store.save(state)
        } catch (_: Throwable) {
            dirty = true
        }
    }

    private fun addLog(level: String, message: String) {
        addLogTo(state, store.makeLog(level, message))
    }

    private fun findNode(nodeId: String?): MeshNode? {
        if (nodeId == null) return null
        return state.nodes.firstOrNull { it.id == nodeId }
    }

    private fun ensureHealth(nodeId: String) {
        if (findNode(nodeId)?.kind == "warp") return
        if (!state.health.containsKey(nodeId)) {
            state.health[nodeId] = NodeHealth.unknown(nodeId)
        }
    }

    private fun warpNode(): MeshNode? = state.nodes.firstOrNull { it.kind == "warp" }

    private fun fastestOnline(excludeId: String? = null): MeshNode? {
        return state.nodes
            .asSequence()
            .filter { it.kind != "warp" }
            .filter { it.id != excludeId }
            .mapNotNull { node ->
                val health = state.health[node.id]
                if (health != null && health.status == "online" && health.latencyMs != null) {
                    node to health.latencyMs
                } else {
                    null
                }
            }
            .sortedWith(compareBy({ it.second }, { it.first.createdAt }))
            .map { it.first }
            .firstOrNull()
    }

    // ---- RPC methods -------------------------------------------------------

    private fun updateSettings(params: JSONObject): JSONObject {
        val patch = params.optJSONObject("patch") ?: JSONObject()
        val previous = state.settings
        var next = previous

        if (patch.has("theme")) {
            val theme = patch.opt("theme")
            if (theme !is String || theme !in setOf("system", "dark", "light")) {
                throw MeshException("Theme must be system, dark or light.")
            }
            next = next.copy(theme = theme)
        }
        if (patch.has("style")) {
            val style = patch.opt("style")
            if (style !is String || style !in MeshStore.STYLES) {
                throw MeshException("Style must be lite or glass.")
            }
            next = next.copy(style = style)
        }
        if (patch.has("dns")) {
            val dns = patch.opt("dns")
            if (dns !is String || dns !in setOf("cloudflare", "google")) {
                throw MeshException("DNS must be cloudflare or google.")
            }
            next = next.copy(dns = dns)
        }
        if (patch.has("autoConnect")) {
            val value = patch.opt("autoConnect")
            if (value !is Boolean) throw MeshException("autoConnect must be true or false.")
            next = next.copy(autoConnect = value)
        }
        if (patch.has("smartRoute")) {
            val value = patch.opt("smartRoute")
            if (value !is Boolean) throw MeshException("smartRoute must be true or false.")
            next = next.copy(smartRoute = value)
        }
        if (patch.has("autoFailover")) {
            val value = patch.opt("autoFailover")
            if (value !is Boolean) throw MeshException("autoFailover must be true or false.")
            next = next.copy(autoFailover = value)
        }
        if (patch.has("killSwitch")) {
            val value = patch.opt("killSwitch")
            if (value !is Boolean) throw MeshException("killSwitch must be true or false.")
            next = next.copy(killSwitch = value)
        }
        if (patch.has("warpCountry")) {
            val value = patch.opt("warpCountry")
            if (value !is String || !isWarpCountry(value)) {
                throw MeshException(WARP_COUNTRY_ERROR)
            }
            next = next.copy(warpCountry = value)
        }

        state.settings = next
        if (next.killSwitch != previous.killSwitch && state.status == "connected") {
            addLog("info", "Kill switch changes take effect the next time you connect.")
        }
        val warpCountryChanged = next.warpCountry != previous.warpCountry
        commit()
        if (warpCountryChanged) {
            addLog("info", "Aether WARP exit country set to ${next.warpCountry}.")
            val live = findNode(state.traffic.activeNodeId)
            if (state.status == "connected" && engineReady && live?.kind == "warp") {
                val warp = warpNode()
                if (warp != null) {
                    // Reconnect so Aether switches exit country.
                    startEngineFor(warp, resetFailover = true, interactive = false)
                    return snapshot()
                }
            }
            commit()
        }
        return snapshot()
    }

    private fun addNodes(params: JSONObject): JSONObject {
        var kind = params.optString("kind", "")
        val value = params.optString("value", "").trim()
        if (kind == "auto") {
            kind = when {
                value.startsWith("vless://", ignoreCase = true) -> "link"
                value.startsWith("http://", ignoreCase = true) || value.startsWith("https://", ignoreCase = true) -> "subscription"
                else -> throw MeshException("Expected a vless:// link or an http(s) subscription URL.")
            }
        }
        return when (kind) {
            "link" -> {
                val node = parseVlessLink(value, source = "manual")
                insertNode(node)
            }
            "manual" -> {
                val node = manualToNode(params.optJSONObject("manual"))
                insertNode(node)
            }
            "subscription" -> addSubscription(value, params.stringOrNull("name"))
            else -> throw MeshException("Unknown relay import kind.")
        }
    }

    private fun insertNode(node: MeshNode): JSONObject {
        if (state.nodes.any { it.id == node.id }) {
            throw MeshException("That relay is already in your Mesh.")
        }
        state.nodes.add(node)
        ensureHealth(node.id)
        if (state.activeNodeId == null || findNode(state.activeNodeId) == null) {
            state.activeNodeId = node.id
        }
        addLog("info", "Added relay ${node.name}.")
        commit()
        return snapshot()
    }

    private fun addSubscription(url: String, name: String?): JSONObject {
        val parsed = try {
            URL(url)
        } catch (_: Exception) {
            throw MeshException("Enter a valid subscription URL, starting with https://.")
        }
        if (parsed.protocol != "https" && parsed.protocol != "http") {
            throw MeshException("Subscriptions need an http:// or https:// URL.")
        }
        if (parsed.host.isNullOrEmpty()) {
            throw MeshException("Enter a valid subscription URL, starting with https://.")
        }
        val trimmedName = name?.trim()?.ifEmpty { null }
        val subId = subscriptionIdFor(url)
        val existing = state.subscriptions.firstOrNull { it.id == subId }
        try {
            val decoded = fetchSubscription(url)
            val (sub, fresh) = mergeSubscription(url, decoded.nodes, trimmedName)
            for (node in fresh) ensureHealth(node.id)
            val skippedNote = if (decoded.skipped > 0) {
                " Skipped ${decoded.skipped} unsupported line${if (decoded.skipped == 1) "" else "s"}."
            } else {
                ""
            }
            addLog(
                "info",
                "Imported ${fresh.size} relay${if (fresh.size == 1) "" else "s"} from ${sub.name}.$skippedNote",
            )
            commit()
            return snapshot()
        } catch (err: Throwable) {
            val message = redact(err.message ?: "Subscription failed.")
            if (existing == null) {
                val sub = Subscription(
                    id = subId,
                    name = trimmedName ?: subscriptionTitle(url),
                    url = url,
                    lastUpdated = null,
                    error = message,
                )
                state.subscriptions.add(sub)
                addLog("warn", "Subscription ${sub.name} failed: $message")
            } else {
                val updated = existing.copy(
                    name = trimmedName ?: existing.name,
                    error = message,
                )
                state.subscriptions = state.subscriptions
                    .map { if (it.id == subId) updated else it }
                    .toMutableList()
                addLog("warn", "Subscription ${updated.name} failed: $message")
            }
            persistNow()
            commit()
            throw MeshException(message)
        }
    }

    private fun mergeSubscription(
        url: String,
        decodedNodes: List<MeshNode>,
        name: String?,
    ): Pair<Subscription, List<MeshNode>> {
        val subId = subscriptionIdFor(url)
        val subName = name?.trim()?.ifEmpty { null } ?: run {
            val host = try {
                URL(url).host.removePrefix("www.")
            } catch (_: Exception) {
                "subscription"
            }
            "$host subscription"
        }
        val now = System.currentTimeMillis()
        val sub = Subscription(subId, subName, url, now, null)
        val existing = state.subscriptions.firstOrNull { it.id == subId }
        if (existing == null) {
            state.subscriptions.add(sub)
        } else {
            state.subscriptions = state.subscriptions
                .map { if (it.id == subId) sub else it }
                .toMutableList()
        }

        val fresh = decodedNodes.map { node ->
            val seed = "${node.uuid}@${node.address}:${node.port}${node.path}"
            node.copy(
                id = stableNodeId(seed, "subscription", subId),
                source = "subscription",
                subscriptionId = subId,
            )
        }
        val removed = state.nodes.filter { it.subscriptionId == subId }.map { it.id }.toSet()
        state.nodes = (state.nodes.filter { it.subscriptionId != subId } + fresh).toMutableList()
        for (id in removed) state.health.remove(id)
        for (node in fresh) ensureHealth(node.id)
        if (state.activeNodeId == null || findNode(state.activeNodeId) == null) {
            state.activeNodeId = state.nodes.firstOrNull()?.id
        }
        return sub to fresh
    }

    private fun refreshSubscriptions(): JSONObject {
        if (state.subscriptions.isEmpty()) return snapshot()
        for (sub in state.subscriptions.toList()) {
            try {
                val decoded = fetchSubscription(sub.url)
                val (updatedSub, fresh) = mergeSubscription(sub.url, decoded.nodes, sub.name)
                for (node in fresh) ensureHealth(node.id)
                addLog(
                    "info",
                    "Refreshed ${updatedSub.name} (${fresh.size} relay${if (fresh.size == 1) "" else "s"}).",
                )
            } catch (err: Throwable) {
                val message = redact(err.message ?: "Subscription failed.")
                state.subscriptions = state.subscriptions
                    .map { if (it.id == sub.id) it.copy(error = message) else it }
                    .toMutableList()
                addLog("warn", "Subscription ${sub.name} failed: $message")
            }
        }
        persistNow()
        commit()
        return snapshot()
    }

    private fun removeNode(params: JSONObject): JSONObject {
        val nodeId = params.optString("nodeId", "")
        val node = findNode(nodeId) ?: throw MeshException("Relay not found.")
        if (node.kind == "warp") {
            throw MeshException("Aether WARP is built in and cannot be removed.")
        }
        val removingLive = state.traffic.activeNodeId == nodeId ||
            (state.activeNodeId == nodeId && state.status in setOf("connected", "connecting", "error"))
        if (removingLive && (state.status == "connected" || state.status == "connecting" || engineReady)) {
            doDisconnect()
        }
        state.nodes = state.nodes.filter { it.id != nodeId }.toMutableList()
        state.health.remove(nodeId)
        if (state.activeNodeId == nodeId) {
            state.activeNodeId = state.nodes.firstOrNull()?.id
        }
        if (state.traffic.activeNodeId == nodeId) {
            state.traffic = state.traffic.copy(
                activeNodeId = null,
                colo = null,
                pingMs = null,
                country = null,
            )
            if (state.status == "connected") {
                state.status = "disconnected"
                state.traffic = state.traffic.copy(status = "disconnected")
            }
        }
        addLog("info", "Removed relay ${node.name}.")
        commit()
        return snapshot()
    }

    private fun selectNode(params: JSONObject): JSONObject {
        val nodeId = params.optString("nodeId", "")
        val node = findNode(nodeId) ?: throw MeshException("Relay not found.")
        val wasSmart = state.settings.smartRoute
        state.settings = state.settings.copy(smartRoute = false)
        val alreadySelected = state.activeNodeId == nodeId
        if (alreadySelected) {
            if (wasSmart) commit()
            return snapshot()
        }
        state.activeNodeId = nodeId
        if (state.status == "connected" && engineReady && state.traffic.activeNodeId != nodeId) {
            addLog("info", "Switching to ${node.name}.")
            startEngineFor(node, resetFailover = true, interactive = true)
            return snapshot()
        }
        commit()
        return snapshot()
    }

    private fun testNodesRpc(): JSONObject {
        val relays = state.nodes.filter { it.kind != "warp" }
        if (relays.isEmpty()) return snapshot()
        testAll()
        val online = relays.count { state.health[it.id]?.status == "online" }
        addLog("info", "Tested ${relays.size} relay${if (relays.size == 1) "" else "s"}: $online online.")
        commit()
        return snapshot()
    }

    private fun resetTraffic(): JSONObject {
        state.traffic = state.traffic.copy(totalUp = 0, totalDown = 0)
        addLog("info", "Traffic counters reset.")
        persistNow()
        commit()
        return snapshot()
    }

    private fun clearLogs(): JSONObject {
        state.logs = mutableListOf()
        persistNow()
        commit()
        return snapshot()
    }

    private fun copyText(params: JSONObject): JSONObject {
        val text = params.optString("text", "")
        if (text.length > 200_000) throw MeshException("That text is too large to copy.")
        val clipboard = app.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            ?: throw MeshException("Clipboard is not available.")
        try {
            clipboard.setPrimaryClip(ClipData.newPlainText("Mesh VPN", text))
        } catch (_: Throwable) {
            throw MeshException("Clipboard is not available.")
        }
        return JSONObject().put("copied", true)
    }

    private fun openExternal(params: JSONObject): JSONObject {
        val parsed = try {
            URI(params.optString("url", ""))
        } catch (_: Exception) {
            throw MeshException("That link is not valid.")
        }
        val scheme = parsed.scheme?.lowercase()
        if (scheme != "http" && scheme != "https") {
            throw MeshException("Only http and https links can be opened.")
        }
        if (parsed.host.isNullOrEmpty()) throw MeshException("That link is not valid.")
        try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(parsed.toString()))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            app.startActivity(intent)
        } catch (_: Throwable) {
            throw MeshException("No browser is available to open that link.")
        }
        return JSONObject().put("opened", true)
    }

    // ---- health checks -----------------------------------------------------

    private fun applyHealthResult(health: NodeHealth) {
        if (health.nodeId.isEmpty()) return
        state.health[health.nodeId] = health
        if (health.status == "online") {
            val current = state.traffic.activeNodeId
            if (current != null && current == health.nodeId) {
                state.traffic = state.traffic.copy(
                    colo = health.colo ?: state.traffic.colo,
                    pingMs = health.latencyMs ?: state.traffic.pingMs,
                )
            }
        }
    }

    private fun testAll(): Map<String, NodeHealth> {
        for (node in state.nodes) {
            if (node.kind == "warp") state.health.remove(node.id)
        }
        val nodes = state.nodes.filter { it.kind != "warp" }
        if (nodes.isEmpty()) return emptyMap()
        for (node in nodes) {
            val prev = state.health[node.id]
            state.health[node.id] = NodeHealth(node.id, "checking", null, null, prev?.lastChecked, null)
        }
        commit()
        val results = probeNodesIncrementally(nodes) { health ->
            applyHealthResult(health)
            commit()
        }
        for (node in nodes) {
            val health = state.health[node.id]
            if (health == null || health.status == "checking") {
                state.health[node.id] = NodeHealth(
                    node.id,
                    "offline",
                    null,
                    null,
                    System.currentTimeMillis(),
                    "No result from health check.",
                )
            }
        }
        return results
    }

    private fun probeAlternates(liveId: String) {
        val others = state.nodes.filter { it.id != liveId && it.kind != "warp" }
        if (others.isEmpty()) return
        for (node in others) {
            val prev = state.health[node.id]
            state.health[node.id] = NodeHealth(node.id, "checking", null, null, prev?.lastChecked, null)
        }
        commit()
        probeNodesIncrementally(others) { health ->
            if (health.nodeId.isNotEmpty()) {
                state.health[health.nodeId] = health
                commit()
            }
        }
        for (node in others) {
            if (state.health[node.id]?.status == "checking") {
                state.health[node.id] = NodeHealth(
                    node.id,
                    "offline",
                    null,
                    null,
                    System.currentTimeMillis(),
                    "Health check failed.",
                )
            }
        }
        commit()
    }

    // ---- connect / disconnect / failover -----------------------------------

    private fun doConnect(params: JSONObject, interactive: Boolean) {
        if (state.nodes.isEmpty()) throw MeshException("Add a relay first.")

        val requestedId = params.optString("nodeId", "").trim().ifEmpty { null }
        var target: MeshNode?
        if (requestedId != null) {
            target = findNode(requestedId) ?: throw MeshException("That relay is not in your Mesh.")
            state.activeNodeId = target.id
            state.settings = state.settings.copy(smartRoute = false)
        } else {
            val current = if (state.settings.smartRoute) null else findNode(state.activeNodeId)
            if (state.settings.smartRoute || current == null) {
                val relays = state.nodes.filter { it.kind != "warp" }
                if (relays.isEmpty()) {
                    target = warpNode() ?: throw MeshException("No live relays. Try testing again.")
                } else {
                    testAll()
                    target = fastestOnline() ?: warpNode() ?: throw MeshException("No live relays. Try testing again.")
                }
                state.activeNodeId = target.id
            } else {
                target = current
            }
        }

        if (state.status == "connected" && engineReady && state.traffic.activeNodeId == target.id) {
            return
        }
        failoverTimes.clear()
        startEngineFor(target, resetFailover = true, interactive = interactive)
    }

    private fun startEngineFor(node: MeshNode, resetFailover: Boolean, interactive: Boolean): Boolean {
        stopMonitor()
        tunnelProbeFailures = 0
        pendingColo = null
        pendingCountry = null
        state.activeNodeId = node.id
        state.status = "connecting"
        state.traffic = state.traffic.copy(
            status = "connecting",
            activeNodeId = null,
            connectedAt = null,
            upBps = 0,
            downBps = 0,
            sessionUp = 0,
            sessionDown = 0,
            error = null,
            colo = null,
            pingMs = null,
            country = null,
        )
        engineReady = false
        state.engine = EngineInfo("tun", false, null)
        addLog("info", "Connecting to ${node.name}...")
        commit()

        val result = startEngineBlocking(node, interactive)
        if (!result.ok) {
            safeStopEngine()
            val message = redact(result.message ?: "Could not start the tunnel.")
            state.status = "error"
            state.traffic = state.traffic.copy(
                status = "error",
                activeNodeId = null,
                connectedAt = null,
                upBps = 0,
                downBps = 0,
                error = message,
                colo = null,
                pingMs = null,
                country = null,
            )
            engineReady = false
            state.engine = EngineInfo("tun", false, null)
            addLog("error", "Could not connect to ${node.name}: $message")
            commit()
            persistNow()
            return false
        }

        // Core being up isn't enough; send a real trace request through the
        // tunnel before saying connected.
        val expectedCountry = if (node.kind == "warp") state.settings.warpCountry else null
        val probe = verifyTunnel(expectedCountry)
        if (probe == null) {
            safeStopEngine()
            tunnelProbeFailures = 0
            pendingColo = null
            pendingCountry = null
            val message = if (warpCountryMismatchSeen && expectedCountry != null) {
                val actual = lastWarpProbeCountry ?: "an unknown country"
                "Aether WARP exited in $actual instead of $expectedCountry."
            } else {
                "The tunnel started but no traffic passed through it."
            }
            state.status = "error"
            state.traffic = state.traffic.copy(
                status = "error",
                activeNodeId = null,
                connectedAt = null,
                upBps = 0,
                downBps = 0,
                error = message,
                colo = null,
                pingMs = null,
                country = null,
            )
            engineReady = false
            state.engine = EngineInfo("tun", false, null)
            addLog("error", "Could not connect to ${node.name}: $message")
            commit()
            persistNow()
            return false
        }

        tunnelProbeFailures = 0
        val isWarp = node.kind == "warp"
        engineReady = true
        state.engine = if (isWarp) {
            EngineInfo("tun", true, "Aether WARP (free WARP)")
        } else {
            EngineInfo("tun", true, null)
        }
        val exitColo = if (isWarp) {
            probe.colo ?: pendingColo
        } else {
            state.health[node.id]?.colo ?: probe.colo
        }
        val exitCountry = probe.country ?: if (isWarp) pendingCountry else null
        pendingColo = null
        pendingCountry = null
        state.status = "connected"
        state.traffic = state.traffic.copy(
            status = "connected",
            activeNodeId = node.id,
            connectedAt = System.currentTimeMillis(),
            upBps = 0,
            downBps = 0,
            sessionUp = 0,
            sessionDown = 0,
            error = null,
            colo = exitColo,
            pingMs = probe.pingMs,
            country = exitCountry,
        )
        if (resetFailover) failoverTimes.clear()
        lastTrafficPollMs = 0L
        addLog("info", "Connected to ${node.name}.")
        commit()
        startMonitor()
        return true
    }

    private fun verifyTunnel(expectedCountry: String?): TunnelProbe? {
        val attempts = 3
        warpCountryMismatchSeen = false
        lastWarpProbeCountry = null
        for (attempt in 0 until attempts) {
            val port = MeshVpnService.activeSocksPort
            if (port in 1..65535) {
                val probe = try {
                    probeTunnel(port)
                } catch (_: Throwable) {
                    // Tunnel may still be warming up. Try again.
                    null
                }
                if (probe != null) {
                    if (expectedCountry == null || probe.country == expectedCountry) return probe
                    warpCountryMismatchSeen = true
                    lastWarpProbeCountry = probe.country
                }
            }
            if (attempt < attempts - 1) {
                try {
                    // Short pause: the engine is already up, so a miss is
                    // usually a reset or a wrong exit, not a cold start.
                    Thread.sleep(200)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    return null
                }
            }
        }
        return null
    }

    private fun startEngineBlocking(node: MeshNode, interactive: Boolean): EngineStartResult {
        if (interactive) {
            if (!ensureVpnConsent()) return EngineStartResult(false, "VPN permission was denied.")
        } else {
            val prepare = try {
                VpnService.prepare(app)
            } catch (_: Throwable) {
                null
            }
            if (prepare != null) return EngineStartResult(false, "VPN permission was revoked.")
        }

        val future = CompletableFuture<EngineStartResult>()
        synchronized(engineLock) {
            serviceActive = true
            pendingStart = future
        }
        val nodeJson = node.toJson().toString()
        val warpCountry = state.settings.warpCountry
        try {
            val live = try {
                MeshVpnService.requestLiveStart(nodeJson, state.settings.dns, warpCountry)
            } catch (_: Throwable) {
                false
            }
            if (!live) {
                val intent = Intent(app, MeshVpnService::class.java)
                    .setAction(MeshVpnService.ACTION_START)
                    .putExtra(MeshVpnService.EXTRA_NODE, nodeJson)
                    .putExtra(MeshVpnService.EXTRA_DNS, state.settings.dns)
                    .putExtra(MeshVpnService.EXTRA_WARP_COUNTRY, warpCountry)
                try {
                    app.startForegroundService(intent)
                } catch (err: Throwable) {
                    synchronized(engineLock) {
                        if (pendingStart === future) pendingStart = null
                        serviceActive = false
                    }
                    future.complete(EngineStartResult(false, "Could not start the VPN service: ${redact(err.message ?: "background start blocked")}"))
                    return future.get()
                }
            }
            return try {
                future.get(120, TimeUnit.SECONDS)
            } catch (_: Exception) {
                EngineStartResult(false, "The tunnel did not start in time.")
            }
        } finally {
            synchronized(engineLock) {
                if (pendingStart === future) pendingStart = null
            }
        }
    }

    private fun ensureVpnConsent(): Boolean {
        val prepare = try {
            VpnService.prepare(app)
        } catch (_: Throwable) {
            null
        }
        if (prepare == null) return true
        val host = consentHost ?: return false
        val future = CompletableFuture<Boolean>()
        mainHandler.post {
            try {
                val inner = host.requestVpnConsent()
                inner.whenComplete { ok, _ -> future.complete(ok == true) }
            } catch (_: Throwable) {
                future.complete(false)
            }
        }
        return try {
            future.get(90, TimeUnit.SECONDS)
        } catch (_: Exception) {
            false
        }
    }

    private fun safeStopEngine() {
        stopMonitor()
        val future: CompletableFuture<Boolean>
        synchronized(engineLock) {
            if (!serviceActive) {
                pendingStop = null
                engineReady = false
                state.engine = state.engine.copy(ready = false)
                return
            }
            future = CompletableFuture()
            pendingStop = future
        }
        try {
            val live = try {
                MeshVpnService.requestStop()
            } catch (_: Throwable) {
                false
            }
            if (!live) {
                val intent = Intent(app, MeshVpnService::class.java).setAction(MeshVpnService.ACTION_STOP)
                app.startService(intent)
            }
        } catch (_: Throwable) {
            synchronized(engineLock) {
                serviceActive = false
                if (pendingStop === future) pendingStop = null
            }
            future.complete(true)
        }
        try {
            future.get(6, TimeUnit.SECONDS)
        } catch (_: Exception) {
            // Don't wait forever; the system cleans up the service.
        }
        synchronized(engineLock) {
            if (pendingStop === future) pendingStop = null
            serviceActive = false
        }
        engineReady = false
        state.engine = state.engine.copy(ready = false)
    }

    private fun blockServiceInPlace() {
        try {
            val live = try {
                MeshVpnService.requestBlock()
            } catch (_: Throwable) {
                false
            }
            if (!live) {
                app.startService(Intent(app, MeshVpnService::class.java).setAction(MeshVpnService.ACTION_BLOCK))
            }
        } catch (_: Throwable) {
            synchronized(engineLock) { serviceActive = false }
        }
    }

    private fun doDisconnect(): JSONObject {
        val serviceRunning = synchronized(engineLock) { serviceActive }
        val running = engineReady || MeshVpnService.engineAlive || serviceRunning
        tunnelProbeFailures = 0
        pendingColo = null
        pendingCountry = null
        if (state.status == "disconnected" && !running) {
            state.status = "disconnected"
            state.traffic = state.traffic.copy(
                status = "disconnected",
                colo = null,
                pingMs = null,
                country = null,
            )
            commit()
            return snapshot()
        }

        state.status = "disconnecting"
        state.traffic = state.traffic.copy(status = "disconnecting", upBps = 0, downBps = 0, error = null)
        commit()

        safeStopEngine()
        state.status = "disconnected"
        state.traffic = state.traffic.copy(
            status = "disconnected",
            activeNodeId = null,
            connectedAt = null,
            upBps = 0,
            downBps = 0,
            sessionUp = 0,
            sessionDown = 0,
            error = null,
            colo = null,
            pingMs = null,
            country = null,
        )
        engineReady = false
        state.engine = EngineInfo("tun", false, null)
        addLog("info", "Disconnected.")
        persistNow()
        commit()
        return snapshot()
    }

    private fun failToError(message: String) {
        stopMonitor()
        tunnelProbeFailures = 0
        pendingColo = null
        pendingCountry = null
        if (state.settings.killSwitch && synchronized(engineLock) { serviceActive }) {
            blockServiceInPlace()
        } else {
            safeStopEngine()
        }
        state.status = "error"
        state.traffic = state.traffic.copy(
            status = "error",
            activeNodeId = null,
            connectedAt = null,
            upBps = 0,
            downBps = 0,
            error = message,
            colo = null,
            pingMs = null,
            country = null,
        )
        engineReady = false
        state.engine = EngineInfo("tun", false, null)
        persistNow()
        commit()
    }

    private fun handleEngineExit(rawMessage: String) {
        // While connecting, verifyTunnel decides the result. Reacting to a
        // drop here too would start a failover that the connect path overwrites.
        if (state.status != "connected") return
        if (isPendingStart()) return
        stopMonitor()
        tunnelProbeFailures = 0
        pendingColo = null
        pendingCountry = null
        engineReady = false
        state.engine = EngineInfo("tun", false, null)

        val failedId = state.traffic.activeNodeId ?: state.activeNodeId
        val failedNode = findNode(failedId)
        val message = redact(rawMessage.ifBlank { "Tunnel stopped unexpectedly." })
        if (failedId != null && failedNode?.kind != "warp") {
            state.health[failedId] = NodeHealth(
                failedId,
                "offline",
                null,
                null,
                System.currentTimeMillis(),
                "Tunnel dropped.",
            )
        }
        state.traffic = state.traffic.copy(
            colo = null,
            pingMs = null,
            country = null,
            upBps = 0,
            downBps = 0,
        )
        if (failedNode?.kind == "warp") {
            addLog("warn", "Aether WARP dropped: $message")
        } else {
            addLog("warn", "Relay dropped: $message")
        }

        val now = System.currentTimeMillis()
        failoverTimes = failoverTimes.filter { now - it < failoverWindowMs }.toMutableList()
        val canFailover = state.settings.autoFailover && failedId != null && state.nodes.isNotEmpty()
        val tooMany = failoverTimes.size >= failoverMax
        if (canFailover && !tooMany) {
            failoverTimes.add(now)
            doFailover(failedId, engineDead = true)
            return
        }
        if (canFailover && tooMany) {
            addLog("error", "Relay keeps dropping. Pick another relay manually.")
        }
        failToError(message)
    }

    private fun doFailover(failedId: String, engineDead: Boolean) {
        val failedNode = findNode(failedId)
        val previousConnectedAt = state.traffic.connectedAt
        val previousLiveId = state.traffic.activeNodeId
        val previousColo = state.traffic.colo
        val previousPingMs = state.traffic.pingMs
        val previousCountry = state.traffic.country
        tunnelProbeFailures = 0
        pendingColo = null
        pendingCountry = null
        state.status = "connecting"
        state.traffic = state.traffic.copy(
            status = "connecting",
            activeNodeId = null,
            connectedAt = null,
            upBps = 0,
            downBps = 0,
            colo = null,
            pingMs = null,
            country = null,
            error = null,
        )
        engineReady = false
        state.engine = EngineInfo("tun", false, null)
        stopMonitor()
        addLog("info", "Looking for a backup relay after ${failedNode?.name ?: "the live relay"} dropped.")
        commit()

        try {
            testAll()
        } catch (_: Throwable) {
            // Health results already reflect failures; pick from what I have.
        }

        var next = fastestOnline(failedId)
        if (next == null && engineDead) next = fastestOnline(null)

        if (failedNode?.kind == "warp") {
            if (next != null) {
                state.activeNodeId = next.id
                addLog("info", "Switching to ${next.name}.")
                startEngineFor(next, resetFailover = false, interactive = false)
                return
            }
            val error = "Aether WARP dropped and no backup relay is online."
            addLog("error", error)
            failToError(error)
            return
        }

        if (next == null) {
            if (!engineDead) {
                // The tunnel is still running; a failed probe is not a reason to kill it.
                val current = findNode(previousLiveId)
                if (current != null) {
                    state.status = "connected"
                    state.traffic = state.traffic.copy(
                        status = "connected",
                        activeNodeId = current.id,
                        connectedAt = previousConnectedAt,
                        colo = previousColo,
                        pingMs = previousPingMs,
                        country = previousCountry,
                        error = null,
                    )
                    engineReady = true
                    state.engine = if (current.kind == "warp") {
                        EngineInfo("tun", true, "Aether WARP (free WARP)")
                    } else {
                        EngineInfo("tun", true, null)
                    }
                    addLog("warn", "No backup relay answered. Staying on ${current.name}.")
                    commit()
                    startMonitor()
                    return
                }
            }
            if (engineDead) {
                val warp = warpNode()
                if (warp != null) {
                    state.activeNodeId = warp.id
                    addLog("info", "Switching to Aether WARP.")
                    startEngineFor(warp, resetFailover = false, interactive = false)
                    return
                }
            }
            if (state.settings.killSwitch && synchronized(engineLock) { serviceActive }) {
                blockServiceInPlace()
            } else {
                safeStopEngine()
            }
            val error = "Relay dropped and no backup relay is online."
            state.status = "error"
            state.traffic = state.traffic.copy(
                status = "error",
                activeNodeId = null,
                connectedAt = null,
                error = error,
                colo = null,
                pingMs = null,
                country = null,
            )
            engineReady = false
            state.engine = EngineInfo("tun", false, null)
            addLog("error", error)
            persistNow()
            commit()
            return
        }

        state.activeNodeId = next.id
        addLog("info", "Switching to ${next.name}.")
        startEngineFor(next, resetFailover = false, interactive = false)
    }

    // ---- monitor and traffic -----------------------------------------------

    private fun startMonitor() {
        stopMonitor()
        monitorFuture = try {
            scheduler.scheduleAtFixedRate({
                if (monitorQueued.compareAndSet(false, true)) {
                    worker.execute {
                        try {
                            if (state.status == "connected" && engineReady) monitorTick()
                        } finally {
                            monitorQueued.set(false)
                        }
                    }
                }
            }, monitorMs, monitorMs, TimeUnit.MILLISECONDS)
        } catch (_: Throwable) {
            null
        }
    }

    private fun stopMonitor() {
        val future = monitorFuture
        monitorFuture = null
        try {
            future?.cancel(false)
        } catch (_: Throwable) {
        }
    }

    private fun monitorTick() {
        if (state.status != "connected" || !engineReady) return
        val liveId = state.traffic.activeNodeId
        val live = findNode(liveId) ?: return
        if (live.kind == "warp") {
            // WARP has no HTTP health endpoint, so I fetch the Cloudflare trace
            // page through the live tunnel to check real traffic.
            val probe = try {
                probeTunnel(MeshVpnService.activeSocksPort)
            } catch (_: Throwable) {
                null
            }
            val expected = state.settings.warpCountry
            if (probe != null && probe.country == expected) {
                tunnelProbeFailures = 0
                state.traffic = state.traffic.copy(
                    pingMs = probe.pingMs,
                    country = probe.country ?: state.traffic.country,
                    colo = probe.colo ?: state.traffic.colo,
                )
                commit()
                return
            }
            if (probe != null) {
                addLog("warn", "WARP exited in ${probe.country ?: "an unknown country"}, expected $expected.")
            }
            tunnelProbeFailures += 1
            addLog(
                "warn",
                "WARP tunnel check failed ($tunnelProbeFailures/$tunnelProbeFailureLimit).",
            )
            if (tunnelProbeFailures < tunnelProbeFailureLimit) {
                commit()
                return
            }
            addLog("warn", "Aether WARP stopped passing traffic.")
            safeStopEngine()
            handleEngineExit("Aether WARP stopped passing traffic.")
            return
        }
        val health = try {
            probeNode(live)
        } catch (err: Throwable) {
            NodeHealth(
                live.id,
                "offline",
                null,
                null,
                System.currentTimeMillis(),
                redact(err.message ?: "Health check failed."),
            )
        }
        state.health[live.id] = health
        if (health.status == "online") {
            state.traffic = state.traffic.copy(
                colo = health.colo ?: state.traffic.colo,
                pingMs = health.latencyMs ?: state.traffic.pingMs,
            )
            commit()
            if (state.settings.smartRoute) probeAlternates(live.id)
            return
        }

        state.traffic = state.traffic.copy(upBps = 0, downBps = 0)
        commit()
        addLog("warn", "${live.name} stopped answering health checks.")
        if (state.settings.autoFailover) {
            doFailover(live.id, engineDead = false)
        } else {
            addLog("warn", "Auto failover is off. Staying on ${live.name}.")
            commit()
        }
    }

    private fun pollTraffic() {
        if (state.status != "connected" || !engineReady) {
            lastTrafficPollMs = 0L
            return
        }
        val hevAlive = try {
            TProxyService.TProxyIsRunning()
        } catch (_: Throwable) {
            false
        }
        val core = MeshVpnService.activeCore
        if (!MeshVpnService.engineAlive || !hevAlive || core == null || !core.getIsRunning()) {
            handleEngineExit("Tunnel stopped unexpectedly.")
            return
        }
        val raw = try {
            core.queryAllOutboundTrafficStats()
        } catch (_: Throwable) {
            ""
        }
        var up = 0L
        var down = 0L
        for (part in raw.split(';')) {
            if (part.isEmpty()) continue
            val fields = part.split(',')
            if (fields.size != 3) continue
            if (fields[0] != "proxy") continue
            val value = fields[2].toLongOrNull() ?: continue
            if (value <= 0) continue
            when (fields[1]) {
                "uplink" -> up += value
                "downlink" -> down += value
            }
        }
        val now = System.currentTimeMillis()
        val previous = lastTrafficPollMs
        lastTrafficPollMs = now
        val dt = if (previous == 0L) 1000L else (now - previous).coerceIn(200L, 10_000L)
        val upBps = Math.round(up * 1000.0 / dt)
        val downBps = Math.round(down * 1000.0 / dt)
        val traffic = state.traffic
        val hadActivity = up > 0 || down > 0 || traffic.upBps != 0L || traffic.downBps != 0L
        state.traffic = traffic.copy(
            upBps = upBps,
            downBps = downBps,
            sessionUp = traffic.sessionUp + up,
            sessionDown = traffic.sessionDown + down,
            totalUp = traffic.totalUp + up,
            totalDown = traffic.totalDown + down,
        )
        if (hadActivity) commit(saveDelayMs = 5000)
    }

    private fun isPendingStart(): Boolean = synchronized(engineLock) {
        val pending = pendingStart
        pending != null && !pending.isDone
    }

    // ---- EngineBus callbacks (any thread) ----------------------------------

    override fun onEngineStarted(nodeId: String) {
        val completion: CompletableFuture<EngineStartResult>
        synchronized(engineLock) {
            serviceActive = true
            completion = pendingStart ?: return
        }
        completion.complete(EngineStartResult(true, null))
    }

    override fun onEngineFailed(nodeId: String, message: String) {
        val completion = synchronized(engineLock) { pendingStart }
        completion?.complete(EngineStartResult(false, message))
    }

    override fun onEngineStopped(nodeId: String?) {
        val stop: CompletableFuture<Boolean>?
        val start: CompletableFuture<EngineStartResult>?
        synchronized(engineLock) {
            serviceActive = false
            stop = pendingStop
            start = pendingStart
        }
        stop?.complete(true)
        if (start != null && !start.isDone) {
            start.complete(EngineStartResult(false, "The tunnel stopped before it finished starting."))
        }
    }

    override fun onEngineDropped(nodeId: String, message: String) {
        val start = synchronized(engineLock) { pendingStart }
        if (start != null && !start.isDone) {
            start.complete(EngineStartResult(false, message))
            return
        }
        worker.execute {
            if (isPendingStart()) return@execute
            handleEngineExit(message)
        }
    }

    override fun onEngineColo(nodeId: String, colo: String, country: String?) {
        worker.execute {
            val cleanColo = colo.trim().takeIf { Regex("^[A-Z]{3}$").matches(it) }
            val cleanCountry = country?.trim()?.takeIf { it != "XX" && Regex("^[A-Z]{2}$").matches(it) }
            if (cleanColo == null && cleanCountry == null) return@execute
            if (state.status == "connecting" && state.activeNodeId == nodeId) {
                val target = findNode(nodeId) ?: return@execute
                if (target.kind != "warp") return@execute
                if (cleanCountry != null && cleanCountry != state.settings.warpCountry) return@execute
                if (cleanColo != null) pendingColo = cleanColo
                if (cleanCountry != null) pendingCountry = cleanCountry
                return@execute
            }
            if (state.status != "connected" || !engineReady) return@execute
            val live = findNode(state.traffic.activeNodeId) ?: return@execute
            if (live.kind != "warp" || live.id != nodeId) return@execute
            if (cleanCountry != null && cleanCountry != state.settings.warpCountry) return@execute
            val traffic = state.traffic
            val nextColo = cleanColo ?: traffic.colo
            val nextCountry = cleanCountry ?: traffic.country
            if (nextColo == traffic.colo && nextCountry == traffic.country) return@execute
            state.traffic = traffic.copy(colo = nextColo, country = nextCountry)
            commit()
        }
    }
}

package com.cyberrage.meshvpn

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream

// On-disk state, stored as one JSON file in the app's private files dir.
// Like the desktop store, anything transient comes back as disconnected.
class MeshStore(context: Context) {
    private val file = File(context.filesDir, "state.json")
    private var logSeq = 0

    companion object {
        const val LOG_CAP = 200
        val STYLES = setOf("lite", "glass")
        private val THEMES = setOf("system", "dark", "light")
        private val DNS_CHOICES = setOf("cloudflare", "google")
        private val LOG_LEVELS = setOf("info", "warn", "error")
        private val NODE_SOURCES = setOf("builtin", "subscription", "manual")

        // Read-only peek for the WebView boot URL. load() writes state and
        // spawns side effects, so MainActivity shouldn't call it before loadUrl.
        // Returns (style, theme).
        fun readAppearance(context: Context): Pair<String, String> {
            var style = "lite"
            var theme = "system"
            try {
                val file = File(context.filesDir, "state.json")
                if (file.exists()) {
                    val settings = JSONObject(file.readText(Charsets.UTF_8)).optJSONObject("settings")
                    if (settings != null) {
                        val rawStyle = settings.optString("style", "lite")
                        val rawTheme = settings.optString("theme", "system")
                        if (rawStyle in STYLES) style = rawStyle
                        if (rawTheme in THEMES) theme = rawTheme
                    }
                }
            } catch (_: Exception) {
                // Corrupt or missing state falls back to defaults; load() repairs it.
            }
            return style to theme
        }
    }

    fun makeLog(level: String, message: String): LogEntry {
        logSeq += 1
        val cleanLevel = if (level in LOG_LEVELS) level else "info"
        return LogEntry(
            id = "log-${System.currentTimeMillis()}-$logSeq",
            ts = System.currentTimeMillis(),
            level = cleanLevel,
            message = redact(message),
        )
    }

    fun load(): MeshState {
        val state = MeshState()
        state.version = "0.1.0"
        state.platform = "android"
        var firstRun = false
        var loaded: JSONObject? = null

        if (!file.exists()) {
            firstRun = true
        } else {
            try {
                loaded = JSONObject(file.readText(Charsets.UTF_8))
            } catch (_: Exception) {
                firstRun = true
                state.logs = mutableListOf(makeLog("warn", "Saved state was unreadable; starting fresh."))
            }
        }

        if (loaded != null) {
            applySettings(state, loaded.optJSONObject("settings"))
            applyTraffic(state, loaded.optJSONObject("traffic"))
            applyNodes(state, loaded.optJSONArray("nodes"))
            applySubscriptions(state, loaded.optJSONArray("subscriptions"))
            applyHealth(state, loaded.optJSONObject("health"))
            val active = if (loaded.has("activeNodeId") && !loaded.isNull("activeNodeId")) loaded.optString("activeNodeId") else null
            // Leave this null when the saved pick is gone; ensureBuiltinWarp
            // below then defaults the selection to WARP.
            state.activeNodeId = if (active != null && state.nodes.any { it.id == active }) active else null
            applyLogs(state, loaded.optJSONArray("logs"))
        }

        ensureBuiltinWarp(state)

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
        state.engine = EngineInfo("tun", false, null)
        if (state.activeNodeId != null && state.nodes.none { it.id == state.activeNodeId }) {
            state.activeNodeId = state.nodes.firstOrNull()?.id
        }

        if (firstRun) {
            addLogTo(state, makeLog("info", "Mesh VPN is ready."))
        }
        try {
            save(state)
        } catch (_: Exception) {
            // A read-only or full disk should not stop the app from opening.
        }
        return state
    }

    fun save(state: MeshState) {
        val dir = file.parentFile
        if (dir != null && !dir.exists()) dir.mkdirs()
        val tmp = File(dir, "state.json.tmp")
        val text = state.toJson().toString()
        FileOutputStream(tmp).use { out ->
            out.write(text.toByteArray(Charsets.UTF_8))
            out.fd.sync()
        }
        if (!tmp.renameTo(file)) {
            // Some filesystems won't rename over an existing file, so copy instead.
            file.writeText(text, Charsets.UTF_8)
            tmp.delete()
        }
    }

    private fun applySettings(state: MeshState, obj: JSONObject?) {
        if (obj == null) return
        val base = Settings()
        var theme = base.theme
        var style = base.style
        var autoConnect = base.autoConnect
        var smartRoute = base.smartRoute
        var autoFailover = base.autoFailover
        var killSwitch = base.killSwitch
        var dns = base.dns
        var warpCountry = base.warpCountry

        if (obj.opt("theme") is String) theme = obj.optString("theme")
        if (obj.opt("style") is String) style = obj.optString("style")
        if (obj.opt("autoConnect") is Boolean) autoConnect = obj.optBoolean("autoConnect")
        if (obj.opt("smartRoute") is Boolean) smartRoute = obj.optBoolean("smartRoute")
        if (obj.opt("autoFailover") is Boolean) autoFailover = obj.optBoolean("autoFailover")
        if (obj.opt("killSwitch") is Boolean) killSwitch = obj.optBoolean("killSwitch")
        if (obj.opt("dns") is String) dns = obj.optString("dns")
        if (obj.opt("warpCountry") is String) warpCountry = obj.optString("warpCountry")

        if (theme !in THEMES) theme = "system"
        if (style !in STYLES) style = "lite"
        if (dns !in DNS_CHOICES) dns = "cloudflare"
        if (!isWarpCountry(warpCountry)) warpCountry = DEFAULT_WARP_COUNTRY
        state.settings = Settings(
            theme = theme,
            style = style,
            autoConnect = autoConnect,
            smartRoute = smartRoute,
            autoFailover = autoFailover,
            killSwitch = killSwitch,
            dns = dns,
            warpCountry = warpCountry,
        )
    }

    private fun applyTraffic(state: MeshState, obj: JSONObject?) {
        if (obj == null) return
        var totalUp = 0L
        var totalDown = 0L
        val up = obj.opt("totalUp")
        val down = obj.opt("totalDown")
        if (up is Number && !up.toDouble().isNaN() && up.toDouble().isFinite() && up.toDouble() >= 0) totalUp = up.toDouble().toLong()
        if (down is Number && !down.toDouble().isNaN() && down.toDouble().isFinite() && down.toDouble() >= 0) totalDown = down.toDouble().toLong()
        state.traffic = state.traffic.copy(totalUp = totalUp, totalDown = totalDown)
    }

    // WARP is built in, so I put it back first on every load. A saved warp
    // entry is replaced by the canonical one instead of being duplicated.
    private fun ensureBuiltinWarp(state: MeshState) {
        val relays = state.nodes.filter { it.kind != "warp" && it.id != WARP_NODE_ID }
        state.nodes = (listOf(builtinWarpNode()) + relays).toMutableList()
        state.health.remove(WARP_NODE_ID)
        if (state.activeNodeId == null || state.nodes.none { it.id == state.activeNodeId }) {
            state.activeNodeId = WARP_NODE_ID
        }
    }

    private fun applyNodes(state: MeshState, array: JSONArray?) {
        if (array == null) return
        val nodes = ArrayList<MeshNode>()
        for (i in 0 until array.length()) {
            val obj = array.optJSONObject(i) ?: continue
            val id = obj.optString("id", "").trim()
            // Old saved nodes have no kind; they are relays.
            val kind = if (obj.optString("kind", "vless").trim().lowercase() == "warp") "warp" else "vless"
            val uuid = obj.optString("uuid", "").trim()
            if (id.isEmpty()) continue
            if (kind == "warp") {
                // Rebuilt canonically in ensureBuiltinWarp; warp has no uuid.
                if (nodes.none { it.id == WARP_NODE_ID }) nodes.add(builtinWarpNode())
                continue
            }
            if (uuid.isEmpty()) continue
            val address = obj.optString("address", "").trim()
            val port = obj.intOrNull("port")?.takeIf { it in 1..65535 } ?: 443
            var path = obj.optString("path", "/mesh").trim().ifEmpty { "/mesh" }
            if (!path.startsWith("/")) path = "/$path"
            val host = obj.optString("host", "").trim().ifEmpty { address }
            val sni = obj.optString("sni", "").trim().ifEmpty { address }
            val fingerprint = obj.optString("fingerprint", "chrome").trim().ifEmpty { "chrome" }
            val source = obj.optString("source", "manual").let { if (it in NODE_SOURCES) it else "manual" }
            val subId = if (obj.has("subscriptionId") && !obj.isNull("subscriptionId")) obj.optString("subscriptionId") else null
            val createdAt = obj.longOrNull("createdAt") ?: System.currentTimeMillis()
            val name = obj.optString("name", "").trim().ifEmpty { address }
            if (nodes.any { it.id == id }) continue
            nodes.add(
                MeshNode(
                    id = id,
                    kind = kind,
                    name = name,
                    address = address,
                    port = port,
                    uuid = uuid,
                    path = path,
                    host = host,
                    sni = sni,
                    fingerprint = fingerprint,
                    source = source,
                    subscriptionId = subId,
                    createdAt = createdAt,
                )
            )
        }
        state.nodes = nodes
    }

    private fun applySubscriptions(state: MeshState, array: JSONArray?) {
        if (array == null) return
        val subs = ArrayList<Subscription>()
        for (i in 0 until array.length()) {
            val obj = array.optJSONObject(i) ?: continue
            val id = obj.optString("id", "").trim()
            val url = obj.optString("url", "").trim()
            if (id.isEmpty() || url.isEmpty()) continue
            if (subs.any { it.id == id }) continue
            val name = obj.optString("name", "").trim().ifEmpty { subscriptionTitle(url) }
            val lastUpdated = obj.longOrNull("lastUpdated")
            val error = obj.stringOrNull("error")?.let { redact(it) }
            subs.add(Subscription(id, name, url, lastUpdated, error))
        }
        state.subscriptions = subs
    }

    private fun applyHealth(state: MeshState, obj: JSONObject?) {
        if (obj == null) return
        val health = linkedMapOf<String, NodeHealth>()
        val keys = obj.keys()
        while (keys.hasNext()) {
            val id = keys.next()
            if (id == WARP_NODE_ID) continue
            val entry = obj.optJSONObject(id) ?: continue
            val status = entry.optString("status", "unknown")
            if (status == "checking") continue
            val cleanStatus = if (status in setOf("unknown", "online", "offline")) status else "unknown"
            val latency = entry.longOrNull("latencyMs")?.takeIf { it >= 0 }
            val colo = entry.stringOrNull("colo")?.take(12)
            val lastChecked = entry.longOrNull("lastChecked")
            val error = entry.stringOrNull("error")?.let { redact(it) }
            health[id] = NodeHealth(id, cleanStatus, latency, colo, lastChecked, error)
        }
        state.health = health
    }

    private fun applyLogs(state: MeshState, array: JSONArray?) {
        if (array == null) return
        val logs = ArrayList<LogEntry>()
        for (i in 0 until array.length()) {
            if (logs.size >= LOG_CAP) break
            val obj = array.optJSONObject(i) ?: continue
            val message = obj.optString("message", "")
            if (message.isEmpty() && !obj.has("message")) continue
            val level = obj.optString("level", "info").let { if (it in LOG_LEVELS) it else "info" }
            val ts = obj.longOrNull("ts") ?: System.currentTimeMillis()
            val id = obj.optString("id", "").ifEmpty { makeLog(level, message).id }
            logs.add(LogEntry(id, ts, level, redact(message)))
        }
        state.logs = logs
    }
}

fun addLogTo(state: MeshState, entry: LogEntry) {
    val next = ArrayList<LogEntry>(state.logs.size + 1)
    next.add(entry)
    next.addAll(state.logs.take(MeshStore.LOG_CAP - 1))
    state.logs = next
}

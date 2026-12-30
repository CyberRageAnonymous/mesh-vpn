package com.cyberrage.meshvpn

import org.json.JSONArray
import org.json.JSONObject
import java.io.File

// User-facing failure: the message is safe to show as-is.
class MeshException(message: String) : Exception(message)

// State data classes live here so JSON serialization is all in one file.

data class MeshNode(
    val id: String,
    val kind: String = "vless",
    val name: String,
    val address: String,
    val port: Int,
    val uuid: String,
    val path: String,
    val host: String,
    val sni: String,
    val fingerprint: String,
    val source: String,
    val subscriptionId: String?,
    val createdAt: Long,
) {
    fun toJson(): JSONObject {
        val out = JSONObject()
        out.put("id", id)
        out.put("kind", kind)
        out.put("name", name)
        out.put("address", address)
        out.put("port", port)
        out.put("uuid", uuid)
        out.put("path", path)
        out.put("host", host)
        out.put("sni", sni)
        out.put("fingerprint", fingerprint)
        out.put("source", source)
        if (subscriptionId != null) out.put("subscriptionId", subscriptionId)
        out.put("createdAt", createdAt)
        return out
    }
}

// Built-in free WARP entry. Always first; never comes from a link, a
// subscription or the manual form.
const val WARP_NODE_ID = "aether-warp"

val NAT64_WARP_COUNTRIES = listOf("NL", "GB", "FI", "US")
// IR uses plain MASQUE like the first build, so it exits in Iran.
val PLAIN_WARP_COUNTRIES = listOf("IR")
// Tested from Iran with Aether's Psiphon handshake helper.
val PSIPHON_WARP_COUNTRIES = listOf(
    "DE", "FR", "SE", "PL", "ES", "IT", "AT", "CH", "BE", "CZ", "DK", "NO",
    "RO", "IE", "LT", "RS", "CA", "AU", "SG", "JP", "IN", "ID",
)
val WARP_COUNTRIES = NAT64_WARP_COUNTRIES + PLAIN_WARP_COUNTRIES + PSIPHON_WARP_COUNTRIES
const val DEFAULT_WARP_COUNTRY = "NL"
const val WARP_COUNTRY_ERROR = "Choose a supported WARP exit country."

fun isWarpCountry(value: String?): Boolean = value != null && value in WARP_COUNTRIES

// Short public errors. Raw engine output stays in logs.
const val AETHER_MISSING_ERROR = "WARP engine is missing. Reinstall Mesh VPN or add a relay."
const val AETHER_PSIPHON_MISSING_ERROR =
    "WARP helper is missing. Reinstall Mesh VPN or pick NL, GB, FI, US or IR."
const val WARP_UNREACHABLE_ERROR = "Could not reach WARP. Try again or pick another exit."
const val NO_TRAFFIC_ERROR = "The tunnel started but no traffic passed through it."
const val ENGINE_STOPPED_ERROR = "Engine stopped unexpectedly."
const val WARP_STOPPED_ERROR = "WARP engine stopped unexpectedly."
const val START_FAILED_ERROR = "Could not start the tunnel. Check the logs for details."
const val CONNECT_TIMEOUT_ERROR = "Connection timed out. Try again."
const val RELAY_UNREACHABLE_ERROR = "Relay unreachable. Try another relay."
const val ADMIN_ERROR = "Could not start the tunnel. Check the VPN permission and try again."

fun usesPsiphon(country: String): Boolean = country in PSIPHON_WARP_COUNTRIES

fun usesPlainMasque(country: String): Boolean = country in PLAIN_WARP_COUNTRIES

// Warm WARP connects reuse the last working gateway from Aether's lastconn
// file instead of paying for the cached-gateway probe. Non-Psiphon exits only.
const val AETHER_LASTCONN_FILE = "warp-masque-lastconn.toml"
const val AETHER_PEER_STATE_FILE = "mesh-peer.json"
const val PINNED_PEER_STARTUP_SECS = 8

private val PEER_ADDRESS_RE = Regex("""(?:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})|\[[0-9a-fA-F:]+\]):(\d{1,5})""")

fun isAetherPeerAddress(value: String): Boolean {
    if (value.length > 64) return false
    val match = PEER_ADDRESS_RE.matchEntire(value) ?: return false
    val port = match.groupValues[5].toIntOrNull() ?: return false
    if (port !in 1..65535) return false
    if (match.groupValues[1].isNotEmpty()) {
        for (i in 1..4) {
            val octet = match.groupValues[i].toIntOrNull() ?: return false
            if (octet !in 0..255) return false
        }
    }
    return true
}

fun parseAetherPeer(toml: String): String? {
    for (line in toml.lineSequence()) {
        val trimmed = line.trim()
        val eq = trimmed.indexOf('=')
        if (eq <= 0 || trimmed.substring(0, eq).trim() != "peer") continue
        val raw = trimmed.substring(eq + 1).trim()
        if (raw.length < 2 || !raw.startsWith("\"") || !raw.endsWith("\"")) continue
        val peer = raw.substring(1, raw.length - 1)
        if (isAetherPeerAddress(peer)) return peer
    }
    return null
}

fun readAetherLastPeer(aetherDir: File): String? {
    return try {
        val file = File(aetherDir, AETHER_LASTCONN_FILE)
        if (!file.isFile || file.length() > 4096) return null
        parseAetherPeer(file.readText())
    } catch (_: Throwable) {
        null
    }
}

// Aether's lastconn file has no country in it, so I keep a small sidecar with
// the peer and exit country. A gateway saved for NL must not be pinned after
// I pick IR.
fun readAetherPinnedPeer(aetherDir: File, country: String): String? {
    if (country.isEmpty()) return null
    val peer = readAetherLastPeer(aetherDir) ?: return null
    return try {
        val file = File(aetherDir, AETHER_PEER_STATE_FILE)
        if (!file.isFile || file.length() > 4096) return null
        val saved = JSONObject(file.readText())
        if (saved.optString("peer") == peer && saved.optString("country") == country) peer else null
    } catch (_: Throwable) {
        null
    }
}

fun rememberAetherPinnedPeer(aetherDir: File, country: String): String? {
    if (country.isEmpty()) return null
    val peer = readAetherLastPeer(aetherDir) ?: return null
    return try {
        aetherDir.mkdirs()
        File(aetherDir, AETHER_PEER_STATE_FILE).writeText(
            JSONObject().put("peer", peer).put("country", country).toString(),
        )
        peer
    } catch (_: Throwable) {
        null
    }
}

fun builtinWarpNode(): MeshNode = MeshNode(
    id = WARP_NODE_ID,
    kind = "warp",
    name = "Aether WARP",
    address = "warp.cloudflare.com",
    port = 443,
    uuid = "",
    path = "",
    host = "",
    sni = "",
    fingerprint = "",
    source = "builtin",
    subscriptionId = null,
    createdAt = 0L,
)

data class NodeHealth(
    val nodeId: String,
    val status: String,
    val latencyMs: Long?,
    val colo: String?,
    val lastChecked: Long?,
    val error: String?,
) {
    fun toJson(): JSONObject {
        val out = JSONObject()
        out.put("nodeId", nodeId)
        out.put("status", status)
        out.put("latencyMs", latencyMs ?: JSONObject.NULL)
        out.put("colo", colo ?: JSONObject.NULL)
        out.put("lastChecked", lastChecked ?: JSONObject.NULL)
        out.put("error", error ?: JSONObject.NULL)
        return out
    }

    companion object {
        fun unknown(nodeId: String) = NodeHealth(nodeId, "unknown", null, null, null, null)
    }
}

data class Settings(
    val theme: String = "system",
    val style: String = "lite",
    val autoConnect: Boolean = false,
    val smartRoute: Boolean = true,
    val autoFailover: Boolean = true,
    val killSwitch: Boolean = true,
    val dns: String = "cloudflare",
    val warpCountry: String = DEFAULT_WARP_COUNTRY,
) {
    fun toJson(): JSONObject {
        val out = JSONObject()
        out.put("theme", theme)
        out.put("style", style)
        out.put("autoConnect", autoConnect)
        out.put("smartRoute", smartRoute)
        out.put("autoFailover", autoFailover)
        out.put("killSwitch", killSwitch)
        out.put("dns", dns)
        out.put("warpCountry", warpCountry)
        return out
    }
}

data class TrafficStats(
    val status: String = "disconnected",
    val activeNodeId: String? = null,
    val connectedAt: Long? = null,
    val upBps: Long = 0,
    val downBps: Long = 0,
    val sessionUp: Long = 0,
    val sessionDown: Long = 0,
    val totalUp: Long = 0,
    val totalDown: Long = 0,
    val error: String? = null,
    val colo: String? = null,
    val pingMs: Long? = null,
    val country: String? = null,
) {
    fun toJson(): JSONObject {
        val out = JSONObject()
        out.put("status", status)
        out.put("activeNodeId", activeNodeId ?: JSONObject.NULL)
        out.put("connectedAt", connectedAt ?: JSONObject.NULL)
        out.put("upBps", upBps)
        out.put("downBps", downBps)
        out.put("sessionUp", sessionUp)
        out.put("sessionDown", sessionDown)
        out.put("totalUp", totalUp)
        out.put("totalDown", totalDown)
        out.put("error", error ?: JSONObject.NULL)
        out.put("colo", colo ?: JSONObject.NULL)
        out.put("pingMs", pingMs ?: JSONObject.NULL)
        out.put("country", country ?: JSONObject.NULL)
        return out
    }
}

data class LogEntry(
    val id: String,
    val ts: Long,
    val level: String,
    val message: String,
) {
    fun toJson(): JSONObject {
        val out = JSONObject()
        out.put("id", id)
        out.put("ts", ts)
        out.put("level", level)
        out.put("message", message)
        return out
    }
}

data class Subscription(
    val id: String,
    val name: String,
    val url: String,
    val lastUpdated: Long?,
    val error: String?,
) {
    fun toJson(): JSONObject {
        val out = JSONObject()
        out.put("id", id)
        out.put("name", name)
        out.put("url", url)
        out.put("lastUpdated", lastUpdated ?: JSONObject.NULL)
        out.put("error", error ?: JSONObject.NULL)
        return out
    }
}

data class EngineInfo(
    val mode: String = "tun",
    val ready: Boolean = false,
    val note: String? = null,
) {
    fun toJson(): JSONObject {
        val out = JSONObject()
        out.put("mode", mode)
        out.put("ready", ready)
        out.put("note", note ?: JSONObject.NULL)
        return out
    }
}

class MeshState {
    var version: String = "0.1.0"
    var platform: String = "android"
    var status: String = "disconnected"
    var nodes: MutableList<MeshNode> = mutableListOf()
    var health: MutableMap<String, NodeHealth> = linkedMapOf()
    var activeNodeId: String? = null
    var settings: Settings = Settings()
    var traffic: TrafficStats = TrafficStats()
    var subscriptions: MutableList<Subscription> = mutableListOf()
    var logs: MutableList<LogEntry> = mutableListOf()
    var engine: EngineInfo = EngineInfo()

    fun toJson(): JSONObject {
        val out = JSONObject()
        out.put("version", version)
        out.put("platform", platform)
        out.put("status", status)
        val nodeArray = JSONArray()
        for (node in nodes) nodeArray.put(node.toJson())
        out.put("nodes", nodeArray)
        val healthObj = JSONObject()
        for ((id, entry) in health) healthObj.put(id, entry.toJson())
        out.put("health", healthObj)
        out.put("activeNodeId", activeNodeId ?: JSONObject.NULL)
        out.put("settings", settings.toJson())
        out.put("traffic", traffic.toJson())
        val subArray = JSONArray()
        for (sub in subscriptions) subArray.put(sub.toJson())
        out.put("subscriptions", subArray)
        val logArray = JSONArray()
        for (entry in logs) logArray.put(entry.toJson())
        out.put("logs", logArray)
        out.put("engine", engine.toJson())
        return out
    }
}

// Keep nullable contract fields as explicit nulls in JSON instead of
// dropping them.

internal fun JSONObject.putNullable(key: String, value: Any?): JSONObject =
    put(key, value ?: JSONObject.NULL)

internal fun JSONObject.stringOrNull(key: String): String? {
    if (!has(key) || isNull(key)) return null
    return optString(key).takeIf { it.isNotEmpty() } ?: optString(key)
}

internal fun JSONObject.longOrNull(key: String): Long? {
    if (!has(key) || isNull(key)) return null
    val value = opt(key)
    return when (value) {
        is Number -> value.toLong()
        is String -> value.toLongOrNull()
        else -> null
    }
}

internal fun JSONObject.intOrNull(key: String): Int? {
    if (!has(key) || isNull(key)) return null
    val value = opt(key)
    return when (value) {
        is Number -> value.toInt()
        is String -> value.toIntOrNull()
        else -> null
    }
}

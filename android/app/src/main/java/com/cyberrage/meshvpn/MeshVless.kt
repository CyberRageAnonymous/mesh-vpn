package com.cyberrage.meshvpn

import android.net.Uri
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.util.Base64

// VLESS link parsing, manual entry and subscription import. I ported the
// desktop rules one-for-one so both hosts produce the same relay ids.

const val USER_AGENT = "MeshVPN/0.1.0"
private const val MAX_SUB_BYTES = 2 * 1024 * 1024
private const val SUB_TIMEOUT_MS = 15_000

private val UUID_RE = Regex(
    "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    RegexOption.IGNORE_CASE,
)
private val ADDRESS_RE = Regex("^[a-z0-9.-]+$", RegexOption.IGNORE_CASE)

fun hashString(seed: String): String {
    var h = 5381L
    for (ch in seed) {
        h = ((h shl 5) + h + ch.code) and 0xFFFFFFFFL
    }
    return java.lang.Long.toString(h, 36)
}

fun subscriptionIdFor(url: String): String = "sub-${hashString(url.trim())}"

fun stableNodeId(seed: String, source: String, subscriptionId: String?): String {
    val digest = hashString(seed)
    return when {
        subscriptionId != null -> "$subscriptionId-$digest"
        source == "builtin" -> "builtin-$digest"
        else -> "link-$digest"
    }
}

fun nodeSeed(node: MeshNode): String = "${node.uuid}@${node.address}:${node.port}${node.path}"

private fun queryParam(uri: Uri, key: String): String? = try {
    uri.getQueryParameter(key)
} catch (_: Exception) {
    null
}

fun parseVlessLink(
    raw: String,
    source: String = "manual",
    subscriptionId: String? = null,
    createdAt: Long = System.currentTimeMillis(),
): MeshNode {
    val text = raw.trim()
    if (!text.startsWith("vless://", ignoreCase = true)) {
        throw MeshException("That does not look like a VLESS link. It should start with vless://")
    }
    val uri = try {
        Uri.parse(text)
    } catch (_: Exception) {
        throw MeshException("Could not read that link. Check the address and port, then paste the full vless:// link again.")
    }
    if (uri.scheme?.lowercase() != "vless") {
        throw MeshException("Could not read that link. Check the address and port, then paste the full vless:// link again.")
    }
    val uuid = (uri.userInfo ?: "").lowercase()
    if (!UUID_RE.matches(uuid)) throw MeshException("The link is missing a valid UUID.")

    val address = (uri.host ?: "").trim().removeSurrounding("[", "]").lowercase()
    if (address.isEmpty()) throw MeshException("The link is missing a server address.")

    val port = if (uri.port == -1) 443 else uri.port
    if (port !in 1..65535) throw MeshException("The link has an invalid port.")

    val type = (queryParam(uri, "type") ?: "ws").lowercase()
    if (type != "ws") throw MeshException("Only WebSocket (type=ws) relays are supported.")
    val security = (queryParam(uri, "security") ?: "tls").lowercase()
    if (security != "tls") throw MeshException("Only TLS relays are supported.")

    var path = (queryParam(uri, "path") ?: "/mesh").trim()
    if (path.isEmpty()) path = "/mesh"
    if (!path.startsWith("/")) path = "/$path"

    val host = queryParam(uri, "host")?.trim().orEmpty().ifEmpty { address }
    val sni = queryParam(uri, "sni")?.trim().orEmpty().ifEmpty { address }
    val fingerprint = queryParam(uri, "fp")?.trim().orEmpty().ifEmpty { "chrome" }
    val rawName = (uri.fragment ?: "").trim()
    val baseName = rawName.ifEmpty { address.substringBefore(".").replace("-", " ") }
    val name = baseName.substring(0, 1).uppercase() + baseName.substring(1)

    return MeshNode(
        id = stableNodeId("$uuid@$address:$port$path", source, subscriptionId),
        kind = "vless",
        name = name,
        address = address,
        port = port,
        uuid = uuid,
        path = path,
        host = host,
        sni = sni,
        fingerprint = fingerprint,
        source = source,
        subscriptionId = subscriptionId,
        createdAt = createdAt,
    )
}

fun manualToNode(input: JSONObject?): MeshNode {
    if (input == null) throw MeshException("Manual relay details are incomplete.")
    val name = input.optString("name", "").trim()
    val address = input.optString("address", "").trim().lowercase().removeSurrounding("[", "]")
    val uuid = input.optString("uuid", "").trim().lowercase()
    if (name.isEmpty()) throw MeshException("Give the relay a name.")
    if (address.isEmpty() || !ADDRESS_RE.matches(address) || !address.contains(".")) {
        throw MeshException("Enter a valid server address, for example mesh.example.workers.dev.")
    }
    if (!UUID_RE.matches(uuid)) throw MeshException("Enter a valid UUID (8-4-4-4-12 hex digits).")

    val port: Int = if (!input.has("port") || input.isNull("port")) {
        443
    } else {
        val raw = input.opt("port")
        val number: Double? = when (raw) {
            is Number -> raw.toDouble()
            is String -> raw.trim().toDoubleOrNull()
            else -> null
        }
        if (number == null || number != Math.floor(number) || number < 1.0 || number > 65535.0) {
            throw MeshException("Port must be between 1 and 65535.")
        }
        number.toInt()
    }

    var path = input.optString("path", "").trim()
    if (path.isEmpty()) path = "/mesh"
    if (!path.startsWith("/")) path = "/$path"
    val host = input.optString("host", "").trim().ifEmpty { address }
    val sni = input.optString("sni", "").trim().ifEmpty { address }

    return MeshNode(
        id = stableNodeId("$uuid@$address:$port$path", "manual", null),
        kind = "vless",
        name = name,
        address = address,
        port = port,
        uuid = uuid,
        path = path,
        host = host,
        sni = sni,
        fingerprint = "chrome",
        source = "manual",
        subscriptionId = null,
        createdAt = System.currentTimeMillis(),
    )
}

fun subscriptionTitle(url: String): String = try {
    val host = URL(url.trim()).host.removePrefix("www.")
    "$host subscription"
} catch (_: Exception) {
    "Subscription"
}

class DecodedSubscription(
    val nodes: List<MeshNode>,
    val skipped: Int,
    val total: Int,
)

fun decodeSubscription(body: String?): DecodedSubscription {
    val raw = (body ?: "").trim()
    if (raw.isEmpty()) throw MeshException("That subscription is empty.")

    var decoded = raw
    val plainLines = raw.split(Regex("\\r?\\n")).map { it.trim() }.filter { it.isNotEmpty() }
    if (!plainLines.any { it.startsWith("vless://", ignoreCase = true) }) {
        val compact = raw.filterNot { it.isWhitespace() }
            .replace('-', '+')
            .replace('_', '/')
            .trimEnd('=')
        val padded = compact + "=".repeat((4 - (compact.length % 4)) % 4)
        val text = try {
            String(Base64.getDecoder().decode(padded), StandardCharsets.UTF_8)
        } catch (_: IllegalArgumentException) {
            throw MeshException("Could not decode that subscription. Expected base64 or VLESS links.")
        }
        if (text.contains("vless://", ignoreCase = true)) decoded = text
    }

    val lines = decoded.split(Regex("\\r?\\n")).map { it.trim() }.filter { it.isNotEmpty() }
    val nodes = ArrayList<MeshNode>()
    var skipped = 0
    for (line in lines) {
        if (!line.startsWith("vless://", ignoreCase = true)) {
            skipped += 1
            continue
        }
        try {
            nodes.add(parseVlessLink(line))
        } catch (_: Exception) {
            skipped += 1
        }
    }
    if (nodes.isEmpty()) throw MeshException("No valid VLESS relays in that subscription.")
    return DecodedSubscription(nodes, skipped, lines.size)
}

private fun readLimited(stream: InputStream, maxBytes: Int): String {
    val out = ByteArrayOutputStream()
    val buffer = ByteArray(16 * 1024)
    var total = 0
    stream.use { input ->
        while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            total += read
            if (total > maxBytes) throw MeshException("Subscription is too large (2 MB limit).")
            out.write(buffer, 0, read)
        }
    }
    return String(out.toByteArray(), StandardCharsets.UTF_8)
}

fun fetchSubscription(url: String): DecodedSubscription {
    val parsed = try {
        URL(url.trim())
    } catch (_: Exception) {
        throw MeshException("Enter a valid subscription URL, starting with https://.")
    }
    if (parsed.protocol != "http" && parsed.protocol != "https") {
        throw MeshException("Subscriptions need an http:// or https:// URL.")
    }
    if (parsed.host.isNullOrEmpty()) {
        throw MeshException("Enter a valid subscription URL, starting with https://.")
    }

    val connection = try {
        (parsed.openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = SUB_TIMEOUT_MS
            readTimeout = SUB_TIMEOUT_MS
            instanceFollowRedirects = true
            useCaches = false
            setRequestProperty("User-Agent", USER_AGENT)
            setRequestProperty("Accept", "text/plain, application/x-base64, */*")
        }
    } catch (err: Exception) {
        throw MeshException("Could not fetch subscription: ${redact(err.message ?: "request failed")}")
    }

    try {
        val code = try {
            connection.responseCode
        } catch (err: Exception) {
            throw MeshException("Could not fetch subscription: ${redact(err.message ?: "request failed")}")
        }
        if (code !in 200..299) throw MeshException("Subscription returned HTTP $code.")
        val text = try {
            connection.inputStream?.let { readLimited(it, MAX_SUB_BYTES) } ?: ""
        } catch (err: MeshException) {
            throw err
        } catch (err: Exception) {
            throw MeshException("Could not fetch subscription: ${redact(err.message ?: "request failed")}")
        }
        return decodeSubscription(text)
    } finally {
        connection.disconnect()
    }
}

package com.cyberrage.meshvpn

import org.json.JSONObject
import java.net.SocketTimeoutException
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection

// Relay health checks. I hit https://host:port/health?probe=1 with a 6s
// timeout and treat only a 2xx answer with {"ok":true} as online.

const val PROBE_TIMEOUT_MS = 6000L
const val PROBE_CONCURRENCY = 8

private val COLO_RE = Regex("^[A-Za-z0-9_-]{1,12}$")

fun probeUrl(node: MeshNode): String {
    val host = if (node.address.contains(":") && !node.address.startsWith("[")) {
        "[${node.address}]"
    } else {
        node.address
    }
    val port = if (node.port in 1..65535) node.port else 443
    return "https://$host:$port/health?probe=1"
}

private fun offline(nodeId: String, error: String): NodeHealth {
    val message = if (error.isBlank()) "No response" else error
    return NodeHealth(
        nodeId = nodeId,
        status = "offline",
        latencyMs = null,
        colo = null,
        lastChecked = System.currentTimeMillis(),
        error = if (message.length > 120) message.take(120) else message,
    )
}

private fun readBodyLimited(connection: HttpsURLConnection, maxChars: Int = 16 * 1024): String {
    val stream = try {
        if (connection.responseCode in 200..299) connection.inputStream else connection.errorStream
    } catch (_: Exception) {
        null
    } ?: return ""
    return try {
        stream.bufferedReader(Charsets.UTF_8).use { reader ->
            val buffer = CharArray(2048)
            val out = StringBuilder()
            while (out.length < maxChars) {
                val read = reader.read(buffer)
                if (read < 0) break
                out.append(buffer, 0, minOf(read, maxChars - out.length))
            }
            out.toString()
        }
    } catch (_: Exception) {
        ""
    }
}

fun probeNode(node: MeshNode, cancelled: () -> Boolean = { false }): NodeHealth {
    if (cancelled()) return NodeHealth.unknown(node.id)
    val start = System.nanoTime()
    var connection: HttpsURLConnection? = null
    try {
        val url = URL(probeUrl(node))
        val conn = url.openConnection() as HttpsURLConnection
        connection = conn
        conn.connectTimeout = PROBE_TIMEOUT_MS.toInt()
        conn.readTimeout = PROBE_TIMEOUT_MS.toInt()
        conn.instanceFollowRedirects = false
        conn.useCaches = false
        conn.requestMethod = "GET"
        conn.setRequestProperty("User-Agent", USER_AGENT)
        conn.setRequestProperty("Accept", "application/json")

        val code = conn.responseCode
        val elapsedMs = maxOf(1L, (System.nanoTime() - start) / 1_000_000)
        val body = readBodyLimited(conn)
        if (code !in 200..299) {
            return offline(node.id, "Health check returned HTTP $code.")
        }
        val data = try {
            JSONObject(body)
        } catch (_: Exception) {
            null
        }
        if (data == null || data.opt("ok") != true) {
            return offline(node.id, "Health check returned HTTP $code.")
        }
        val coloRaw = data.opt("colo") as? String
        val colo = if (coloRaw != null && COLO_RE.matches(coloRaw)) coloRaw.uppercase() else null
        return NodeHealth(
            nodeId = node.id,
            status = "online",
            latencyMs = elapsedMs,
            colo = colo,
            lastChecked = System.currentTimeMillis(),
            error = null,
        )
    } catch (_: SocketTimeoutException) {
        return offline(node.id, "Timed out")
    } catch (err: Exception) {
        return offline(node.id, redact(err.message ?: "No response"))
    } finally {
        try {
            connection?.disconnect()
        } catch (_: Exception) {
            // Ignore cleanup failures on a dead socket.
        }
    }
}

// Probes up to four relays at once. I call this from the controller thread
// and hand back each result as it lands, so the UI can update live.
fun probeNodesIncrementally(
    nodes: List<MeshNode>,
    onResult: (NodeHealth) -> Unit,
    cancelled: () -> Boolean = { false },
): Map<String, NodeHealth> {
    val results = ConcurrentHashMap<String, NodeHealth>()
    if (nodes.isEmpty()) return results
    val queue = LinkedBlockingQueue<NodeHealth>()
    val pool = Executors.newFixedThreadPool(minOf(PROBE_CONCURRENCY, nodes.size)) { runnable ->
        Thread(runnable, "mesh-probe").apply { isDaemon = true }
    }
    for (node in nodes) {
        pool.execute {
            if (cancelled()) return@execute
            val health = try {
                probeNode(node, cancelled)
            } catch (err: Throwable) {
                offline(node.id, redact(err.message ?: "Health check failed."))
            }
            if (cancelled() || health.status == "unknown") return@execute
            results[health.nodeId] = health
            queue.offer(health)
        }
    }
    try {
        var remaining = nodes.size
        while (remaining > 0) {
            if (cancelled()) break
            val health = try {
                queue.poll(500, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                null
            }
            if (health == null) {
                // Poll timed out. Stop if interrupted, otherwise keep waiting.
                if (Thread.currentThread().isInterrupted) break
                continue
            }
            remaining -= 1
            onResult(health)
        }
    } finally {
        pool.shutdownNow()
    }
    // Any node left without a result gets an offline entry (unless cancelled).
    if (!cancelled()) {
        for (node in nodes) {
            if (!results.containsKey(node.id)) {
                val health = offline(node.id, "Health check failed.")
                results[node.id] = health
                onResult(health)
            }
        }
    }
    return results
}

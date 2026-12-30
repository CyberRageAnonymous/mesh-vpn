package com.cyberrage.meshvpn

import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.InputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketTimeoutException
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket

// Real tunnel check: SOCKS5 CONNECT through Xray's loopback inbound, upgrade
// to TLS and fetch Cloudflare's trace page. Round trip is the ping; loc/colo
// tell where traffic exits. I dial the 1.1.1.1 IP literal on purpose so
// neither side needs to resolve a hostname before TLS starts. The socket
// still uses cloudflare-dns.com for SNI and cert checks, so they stay real.

const val TUNNEL_PROBE_TIMEOUT_MS = 6000L
const val TRACE_ADDR = "1.1.1.1"
const val TRACE_HOST = "cloudflare-dns.com"
private const val TRACE_PORT = 443
private const val TRACE_PATH = "/cdn-cgi/trace"
// Cloudflare Workers can't dial Cloudflare IPs, so relays verify against
// Google's 204 page instead of the Cloudflare trace endpoint.
private const val CONNECTIVITY_HOST = "www.google.com"
private const val CONNECTIVITY_PATH = "/generate_204"
private const val PROBE_AGENT = "MeshVPN/0.1.0"
private const val MAX_TRACE_BYTES = 64 * 1024

data class TunnelProbe(
    val pingMs: Long,
    val country: String?,
    val colo: String?,
)

private val CC_RE = Regex("^[A-Z]{2}$")
private val COLO_RE = Regex("^[A-Z]{3}$")

fun parseTrace(text: String): Pair<String?, String?>? {
    var loc: String? = null
    var colo: String? = null
    for (raw in text.split('\n')) {
        val line = raw.trim()
        val value = when {
            line.startsWith("loc=") -> line.substring(4).trim()
            line.startsWith("colo=") -> line.substring(5).trim()
            else -> null
        } ?: continue
        if (line.startsWith("loc=")) {
            if (CC_RE.matches(value) && value != "XX") loc = value
        } else if (COLO_RE.matches(value)) {
            colo = value
        }
    }
    return if (loc != null || colo != null) loc to colo else null
}

private fun readExact(input: InputStream, count: Int, beforeRead: () -> Unit = {}): ByteArray {
    val out = ByteArray(count)
    var offset = 0
    while (offset < count) {
        beforeRead()
        val read = input.read(out, offset, count - offset)
        if (read < 0) throw EOFException("Tunnel probe connection closed early.")
        offset += read
    }
    return out
}

private fun decodeChunked(body: String): String {
    val out = StringBuilder()
    var offset = 0
    while (offset < body.length) {
        val lineEnd = body.indexOf("\r\n", offset)
        if (lineEnd < 0) throw IllegalStateException("Bad chunked trace response.")
        val sizeText = body.substring(offset, lineEnd).substringBefore(';').trim()
        val size = sizeText.toIntOrNull(16) ?: throw IllegalStateException("Bad chunked trace response.")
        if (size == 0) return out.toString()
        val start = lineEnd + 2
        if (start + size > body.length) throw IllegalStateException("Truncated chunked trace response.")
        out.append(body, start, start + size)
        offset = start + size + 2
    }
    throw IllegalStateException("Truncated chunked trace response.")
}

private fun traceHead(response: String): String {
    val split = response.indexOf("\r\n\r\n")
    if (split < 0) throw IllegalStateException("Tunnel probe got a bad trace response.")
    return response.substring(0, split)
}

private fun traceBody(response: String): String {
    val split = response.indexOf("\r\n\r\n")
    if (split < 0) throw IllegalStateException("Tunnel probe got a bad trace response.")
    val head = response.substring(0, split)
    val statusLine = head.substringBefore("\r\n")
    if (!Regex("^HTTP/1\\.[01]\\s+200\\b").containsMatchIn(statusLine)) {
        throw IllegalStateException("Tunnel probe trace returned a non-200 response.")
    }
    val body = response.substring(split + 4)
    val chunked = Regex("(?im)^transfer-encoding:\\s*.*chunked").containsMatchIn(head)
    return if (chunked) decodeChunked(body) else body
}

private fun connectivityOk(response: String) {
    val statusLine = traceHead(response).substringBefore("\r\n")
    if (!Regex("^HTTP/1\\.[01]\\s+(200|204)\\b").containsMatchIn(statusLine)) {
        throw IllegalStateException("Tunnel probe connectivity check failed.")
    }
}

fun probeTunnel(
    socksPort: Int,
    timeoutMs: Long = TUNNEL_PROBE_TIMEOUT_MS,
    connectivity: Boolean = false,
    cancelled: () -> Boolean = { false },
): TunnelProbe {
    if (socksPort !in 1..65535) throw MeshException("No local tunnel port to probe.")
    val budget = if (timeoutMs > 0) timeoutMs else TUNNEL_PROBE_TIMEOUT_MS
    val started = System.nanoTime()
    fun remainingBudget(): Int {
        val left = budget - (System.nanoTime() - started) / 1_000_000
        if (left <= 0) throw SocketTimeoutException("Tunnel probe timed out.")
        return left.toInt().coerceAtLeast(1)
    }
    val raw = Socket()
    var tls: SSLSocket? = null
    val targetSni = if (connectivity) CONNECTIVITY_HOST else TRACE_HOST
    val targetPath = if (connectivity) CONNECTIVITY_PATH else TRACE_PATH
    try {
        if (cancelled()) throw MeshException("Connection cancelled.")
        raw.tcpNoDelay = true
        raw.connect(InetSocketAddress("127.0.0.1", socksPort), remainingBudget())
        raw.soTimeout = remainingBudget()
        if (cancelled()) throw MeshException("Connection cancelled.")
        val out = raw.getOutputStream()
        val input = raw.getInputStream()

        out.write(byteArrayOf(0x05, 0x01, 0x00))
        out.flush()
        val greeting = readExact(input, 2) { raw.soTimeout = remainingBudget() }
        if (greeting[0] != 0x05.toByte() || greeting[1] != 0x00.toByte()) {
            throw IllegalStateException("Tunnel SOCKS refused the greeting.")
        }

        // Trace dials the 1.1.1.1 IP literal so Xray never resolves anything.
        // Relays use a Google domain because the Worker resolves it remotely
        // and Cloudflare IPs are blocked on Workers.
        val portBytes = byteArrayOf((TRACE_PORT shr 8).toByte(), (TRACE_PORT and 0xFF).toByte())
        val request = if (connectivity) {
            val host = CONNECTIVITY_HOST.toByteArray(Charsets.US_ASCII)
            byteArrayOf(0x05, 0x01, 0x00, 0x03, host.size.toByte()) + host + portBytes
        } else {
            val octets = TRACE_ADDR.split('.').map { it.toInt() }
            byteArrayOf(
                0x05,
                0x01,
                0x00,
                0x01,
                octets[0].toByte(),
                octets[1].toByte(),
                octets[2].toByte(),
                octets[3].toByte(),
            ) + portBytes
        }
        out.write(request)
        out.flush()

        val head = readExact(input, 4) { raw.soTimeout = remainingBudget() }
        if (head[0] != 0x05.toByte() || head[1] != 0x00.toByte()) {
            throw IllegalStateException("Tunnel SOCKS CONNECT failed.")
        }
        val extra = when (head[3].toInt() and 0xFF) {
            0x01 -> 4
            0x03 -> readExact(input, 1) { raw.soTimeout = remainingBudget() }[0].toInt() and 0xFF
            0x04 -> 16
            else -> throw IllegalStateException("Tunnel SOCKS returned an unknown address type.")
        }
        readExact(input, extra + 2) { raw.soTimeout = remainingBudget() }
        if (cancelled()) throw MeshException("Connection cancelled.")

        // SNI and hostname verification match the target host; the 1.1.1.1
        // certificate covers cloudflare-dns.com, Google's covers www.google.com.
        val factory = SSLContext.getDefault().socketFactory
        val ssl = factory.createSocket(raw, targetSni, TRACE_PORT, true) as SSLSocket
        tls = ssl
        val params = ssl.sslParameters
        params.endpointIdentificationAlgorithm = "HTTPS"
        ssl.sslParameters = params
        ssl.soTimeout = remainingBudget()
        if (cancelled()) throw MeshException("Connection cancelled.")
        ssl.startHandshake()
        if (cancelled()) throw MeshException("Connection cancelled.")

        val sslOut = ssl.outputStream
        val http = "GET $targetPath HTTP/1.1\r\n" +
            "Host: $targetSni\r\n" +
            "User-Agent: $PROBE_AGENT\r\n" +
            "Connection: close\r\n\r\n"
        sslOut.write(http.toByteArray(Charsets.US_ASCII))
        sslOut.flush()

        val buffer = ByteArrayOutputStream()
        val sslIn = ssl.inputStream
        val chunk = ByteArray(4096)
        while (true) {
            if (cancelled()) throw MeshException("Connection cancelled.")
            val left = budget - (System.nanoTime() - started) / 1_000_000
            if (left <= 0) throw SocketTimeoutException("Tunnel probe timed out.")
            ssl.soTimeout = left.toInt().coerceAtLeast(1)
            val read = try {
                sslIn.read(chunk)
            } catch (err: SocketTimeoutException) {
                // Timeout after the response already arrived only means the
                // server kept the socket open. I use what I have.
                if (buffer.size() > 0) -1 else throw err
            }
            if (read < 0) break
            if (buffer.size() + read > MAX_TRACE_BYTES) break
            buffer.write(chunk, 0, read)
            if (connectivity && String(buffer.toByteArray(), Charsets.ISO_8859_1).contains("\r\n\r\n")) break
        }

        val response = buffer.toByteArray().toString(Charsets.ISO_8859_1)
        val elapsed = maxOf(1L, (System.nanoTime() - started) / 1_000_000)
        if (connectivity) {
            connectivityOk(response)
            return TunnelProbe(elapsed, null, null)
        }
        val parsed = parseTrace(traceBody(response))
            ?: throw IllegalStateException("Tunnel probe got no exit location.")
        return TunnelProbe(elapsed, parsed.first, parsed.second)
    } finally {
        try {
            tls?.close()
        } catch (_: Throwable) {
        }
        try {
            raw.close()
        } catch (_: Throwable) {
        }
    }
}

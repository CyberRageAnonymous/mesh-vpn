package com.cyberrage.meshvpn

// Log redaction copied from desktop. UUIDs, subscription URLs, share links and
// tokens never reach logs or toasts.

private val ANSI_RE = Regex("\\u001B\\[[0-9;?]*[ -/]*[@-~]")
private val UUID_RE = Regex(
    """\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b""",
    RegexOption.IGNORE_CASE,
)
private val VLESS_RE = Regex("""vless://[^\s"'<>]+""", RegexOption.IGNORE_CASE)
private val URL_RE = Regex("""https?://[^\s"'<>]+""", RegexOption.IGNORE_CASE)
private val SECRET_RE = Regex(
    """\b(token|sub_token|secret|password|authorization|bearer|api[_-]?key)\b(\s*[=:]\s*)(\S+)""",
    RegexOption.IGNORE_CASE,
)
private val LONG_OPAQUE_RE = Regex("""\b[A-Za-z0-9_-]{32,}\b""")

fun redact(value: String?): String {
    if (value == null) return ""
    var text = ANSI_RE.replace(value, "")
    text = VLESS_RE.replace(text, "vless://<redacted>")
    text = URL_RE.replace(text, "<url>")
    text = SECRET_RE.replace(text) { match ->
        val name = match.groupValues[1]
        val separator = match.groupValues[2]
        "$name$separator<redacted>"
    }
    text = UUID_RE.replace(text, "<uuid>")
    text = LONG_OPAQUE_RE.replace(text, "<redacted>")
    return text
}

fun redactTail(text: String?, max: Int = 600): String {
    val clean = redact(text).trim()
    return if (clean.length <= max) clean else clean.takeLast(max)
}

// One short single-line message for the UI; full detail stays in logs.
fun cleanOneLine(value: String?, max: Int = 140): String {
    val text = redact(value ?: "")
        .replace(Regex("[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]"), " ")
        .replace(Regex("\\s+"), " ")
        .trim()
    if (text.isEmpty()) return "Something went wrong. Try again."
    if (text.length <= max) return text
    return text.take(max - 3).trimEnd(',', ';', ':', ' ') + "..."
}

private val RAW_LOG_RE = Regex(
    """\b(?:FATAL|ERROR|WARN|INFO|DEBUG|TRACE|SIGTERM|SIGKILL|EPERM|TUNSETIFF|exit \d+|HTTP \d{3}|\[\d{4}-\d{2}-\d{2}|level=)""",
    RegexOption.IGNORE_CASE,
)
private val ADMIN_RE = Regex(
    """TUNSETIFF|cap_net_admin|operation not permitted|\bEPERM\b|access is denied|administrator|requires elevation|polkit|setcap|TUN permission|Could not get TUN|Tunnel needs admin rights""",
    RegexOption.IGNORE_CASE,
)
private val WRONG_COUNTRY_RE = Regex(
    """exited in (?:[A-Z]{2}|an unknown country) instead of ([A-Z]{2})""",
    RegexOption.IGNORE_CASE,
)
private val WRONG_COUNTRY_GOT_RE = Regex(
    """exited in ([A-Z]{2}) instead of""",
    RegexOption.IGNORE_CASE,
)

// Same mapping as desktop classifyError: raw engine text becomes one short
// public sentence, full detail stays in the logs.
fun publicError(raw: String?, warp: Boolean = false): String {
    val clean = cleanOneLine(raw, 600)
    if (clean == ADMIN_ERROR) return ADMIN_ERROR
    if (ADMIN_RE.containsMatchIn(clean)) return ADMIN_ERROR
    if (Regex("Aether WARP engine is missing|WARP engine is missing|Aether is missing").containsMatchIn(clean)) {
        return AETHER_MISSING_ERROR
    }
    if (Regex("Psiphon helper is missing|WARP helper is missing").containsMatchIn(clean)) {
        return AETHER_PSIPHON_MISSING_ERROR
    }
    WRONG_COUNTRY_RE.find(clean)?.let { match ->
        val got = WRONG_COUNTRY_GOT_RE.find(clean)?.groupValues?.get(1) ?: "an unknown country"
        return "WARP exited in $got instead of ${match.groupValues[1]}."
    }
    if (clean.contains("no traffic passed through", ignoreCase = true)) return NO_TRAFFIC_ERROR
    if (Regex("^Could not start (?:the )?tunnel", RegexOption.IGNORE_CASE).containsMatchIn(clean)) {
        return START_FAILED_ERROR
    }
    if (clean.contains("stopped responding", ignoreCase = true) ||
        clean.contains("stopped passing traffic", ignoreCase = true)
    ) {
        return if (warp) WARP_STOPPED_ERROR else ENGINE_STOPPED_ERROR
    }
    if (Regex("stopped unexpectedly|core exited|stopped before (?:the tunnel was )?ready", RegexOption.IGNORE_CASE).containsMatchIn(clean)) {
        return if (warp) WARP_STOPPED_ERROR else ENGINE_STOPPED_ERROR
    }
    if (clean.contains("did not start in time", ignoreCase = true)) {
        return if (warp) WARP_UNREACHABLE_ERROR else CONNECT_TIMEOUT_ERROR
    }
    if (clean.length <= 140 && !RAW_LOG_RE.containsMatchIn(clean)) return clean
    if (Regex("""\btimed?\s*out\b|timeout""", RegexOption.IGNORE_CASE).containsMatchIn(clean)) {
        return if (warp) WARP_UNREACHABLE_ERROR else CONNECT_TIMEOUT_ERROR
    }
    return if (warp) WARP_UNREACHABLE_ERROR else RELAY_UNREACHABLE_ERROR
}

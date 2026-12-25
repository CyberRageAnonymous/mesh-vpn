package com.cyberrage.meshvpn

// Log redaction mirrored from the desktop shell. UUIDs, subscription URLs,
// share links and tokens never reach the log pane or a toast.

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
    var text = value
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

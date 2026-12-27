// Strip UUIDs, subscription URLs, share links and tokens before logs leave the host.

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const VLESS_RE = /vless:\/\/[^\s"'<>]+/gi;
const URL_RE = /https?:\/\/[^\s"'<>]+/gi;
const SECRET_RE = /\b(token|sub_token|secret|password|authorization|bearer|api[_-]?key)\b(\s*[=:]\s*)(\S+)/gi;
const LONG_OPAQUE_RE = /\b[A-Za-z0-9_-]{32,}\b/g;

function redact(value) {
  if (value === null || value === undefined) return "";
  let text = typeof value === "string" ? value : String(value);
  text = text.replace(VLESS_RE, "vless://<redacted>");
  text = text.replace(URL_RE, "<url>");
  text = text.replace(SECRET_RE, "$1$2<redacted>");
  text = text.replace(UUID_RE, "<uuid>");
  text = text.replace(LONG_OPAQUE_RE, "<redacted>");
  return text;
}

function tail(text, max = 600) {
  const clean = redact(text).trim();
  return clean.length <= max ? clean : clean.slice(-max);
}

module.exports = { redact, tail };

// Strip UUIDs, subscription URLs, share links and tokens before logs leave the host.
// Also keep user-facing errors short and single-line; raw engine detail stays in logs.

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const VLESS_RE = /vless:\/\/[^\s"'<>]+/gi;
const URL_RE = /https?:\/\/[^\s"'<>]+/gi;
const SECRET_RE = /\b(token|sub_token|secret|password|authorization|bearer|api[_-]?key)\b(\s*[=:]\s*)(\S+)/gi;
const LONG_OPAQUE_RE = /\b[A-Za-z0-9_-]{32,}\b/g;
const RAW_LOG_RE = /\b(?:FATAL|ERROR|WARN|INFO|DEBUG|TRACE|SIGTERM|SIGKILL|EPERM|TUNSETIFF|exit \d+|HTTP \d{3}|\[\d{4}-\d{2}-\d{2}|level=)/i;

const ERRORS = Object.freeze({
  admin: "Tunnel needs admin rights once. Approve the prompt or use proxy-only mode.",
  warpMissing: "WARP engine is missing. Reinstall Mesh VPN or add a relay.",
  psiphonMissing: "WARP helper is missing. Reinstall Mesh VPN or pick NL, GB, FI, US or IR.",
  warpUnreachable: "Could not reach WARP. Try again or pick another exit.",
  noTraffic: "The tunnel started but no traffic passed through it.",
  engineStopped: "Engine stopped unexpectedly.",
  warpStopped: "WARP engine stopped unexpectedly.",
  relayUnreachable: "Relay unreachable. Try another relay.",
  timeout: "Connection timed out. Try again.",
  startFailed: "Could not start the tunnel. Check the logs for details.",
});

function redact(value) {
  if (value === null || value === undefined) return "";
  let text = typeof value === "string" ? value : String(value);
  text = text.replace(ANSI_RE, "");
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

// One clean line for state.traffic.error, toasts and thrown RPC errors.
function cleanError(value, max = 140) {
  const text = redact(value)
    .replace(CONTROL_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "Something went wrong.";
  if (text.length <= max) return text;
  return `${text.slice(0, max - 3).trimEnd().replace(/[,;:\s]+$/, "")}...`;
}

// Raw engine logs never reach the UI. Map them to a short English phrase and
// leave the full tail in the log tab.
function classifyError(value, options = {}) {
  const clean = cleanError(value, 600);
  const raw = redact(value);
  if (/TUNSETIFF|cap_net_admin|operation not permitted|\bEPERM\b|access is denied|administrator|requires elevation|polkit|setcap|TUN permission|Could not get TUN|Tunnel needs admin rights/i.test(`${clean} ${raw}`)) {
    return ERRORS.admin;
  }
  if (/Aether WARP engine is missing|WARP engine is missing|Aether is missing/i.test(clean)) return ERRORS.warpMissing;
  if (/Psiphon helper is missing|WARP helper is missing/i.test(clean)) return ERRORS.psiphonMissing;
  const wrongCountry = /exited in (?:[A-Z]{2}|an unknown country) instead of ([A-Z]{2})/i.exec(clean);
  if (wrongCountry) {
    const got = /exited in ([A-Z]{2}) instead of/i.exec(clean)?.[1] || "an unknown country";
    return cleanError(`WARP exited in ${got} instead of ${wrongCountry[1]}.`);
  }
  if (/no traffic passed through/i.test(clean)) return ERRORS.noTraffic;
  if (/^Could not start (?:the )?tunnel/i.test(clean)) return ERRORS.startFailed;
  if (/stopped responding/i.test(clean)) return options.warp ? ERRORS.warpStopped : ERRORS.engineStopped;
  if (/stopped unexpectedly|core exited|stopped before (?:the tunnel was )?ready/i.test(clean)) {
    return options.warp ? ERRORS.warpStopped : ERRORS.engineStopped;
  }
  if (/did not start in time/i.test(clean)) {
    return options.warp ? ERRORS.warpUnreachable : ERRORS.timeout;
  }
  // Already a short, human message from our own code.
  if (clean.length <= 140 && !RAW_LOG_RE.test(clean)) return clean;
  if (/\btimed?\s*out\b|timeout/i.test(clean)) return options.warp ? ERRORS.warpUnreachable : ERRORS.timeout;
  return options.warp ? ERRORS.warpUnreachable : ERRORS.relayUnreachable;
}

module.exports = { redact, tail, cleanError, classifyError, ERRORS };

// Small formatting helpers. Everything the UI shows goes through here so
// numbers stay tabular and readable in both themes.

const units = ["B", "KB", "MB", "GB", "TB"];

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) bytes = 0;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

export function formatSpeed(bps: number): string {
  return `${formatBytes(bps)}/s`;
}

export function formatPing(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  return `${Math.round(ms)} ms`;
}

export function pad2(n: number): string {
  return n.toString().padStart(2, "0");
}

/** Uptime from connectedAt. mm:ss under an hour, then h:mm:ss. */
export function formatUptime(connectedAt: number | null, now: number): string {
  if (!connectedAt) return "0:00";
  const totalSec = Math.max(0, Math.floor((now - connectedAt) / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}:${pad2(m)}:${pad2(s)}`;
  return `${m}:${pad2(s)}`;
}

export function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatDateTime(ts: number): string {
  const d = new Date(ts);
  return `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} · ${formatClock(ts)}`;
}

const countFmt = new Intl.NumberFormat("en-US");

export function formatCount(n: number): string {
  return countFmt.format(n);
}

/** "Checked 2m ago" style hints for health/subscription rows. */
export function timeAgo(ts: number | null, now: number): string {
  if (!ts) return "never";
  const sec = Math.max(0, Math.floor((now - ts) / 1000));
  if (sec < 10) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

/** Two-letter monogram + a stable hue so each relay gets its own tint. */
export function nodeInitials(name: string): string {
  const words = name.replace(/[^A-Za-z0-9 ]/g, " ").trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return "ME";
}

export function nodeHue(idOrName: string): number {
  let hash = 0;
  for (let i = 0; i < idOrName.length; i++) {
    hash = (hash * 31 + idOrName.charCodeAt(i)) >>> 0;
  }
  return hash % 360;
}

export function platformLabel(platform: string): string {
  switch (platform) {
    case "android": return "Android";
    case "linux": return "Linux";
    case "windows": return "Windows";
    case "macos": return "macOS";
    default: return "Web preview";
  }
}

/** Redact anything that looks like a credential for display purposes. */
export function redactSecrets(text: string): string {
  return text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<redacted>")
    .replace(/([?&](?:token|uuid|key)=)[^&\s]+/gi, "$1<redacted>");
}

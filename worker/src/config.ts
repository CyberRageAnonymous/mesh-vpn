export interface Env {
  UUID?: string;
  UUIDS?: string;
  SUB_TOKEN?: string;
  WS_PATH?: string;
  PUBLIC_HOST?: string;
}

export function normalizeWsPath(value: string | undefined): string {
  const raw = (value || "/mesh").trim();
  if (!raw) return "/mesh";
  return raw.startsWith("/") ? raw : `/${raw}`;
}

const PUBLIC_HOST_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/i;

export function getPublicHost(request: Request, env: Env): string {
  const fallback = new URL(request.url).hostname;
  let configured = (env.PUBLIC_HOST || "").trim();
  if (!configured) return fallback;
  configured = configured.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  // Drop a bad PUBLIC_HOST instead of handing clients an unusable link.
  if (!PUBLIC_HOST_RE.test(configured) || configured.length > 260) return fallback;
  if (configured.includes(":")) {
    const port = Number(configured.slice(configured.lastIndexOf(":") + 1));
    if (port < 1 || port > 65535) return fallback;
  }
  return configured;
}

export function corsHeaders(): HeadersInit {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, OPTIONS",
    "access-control-allow-headers": "Content-Type, Authorization",
    "access-control-max-age": "86400",
  };
}

export function jsonHeaders(): HeadersInit {
  return {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...corsHeaders(),
  };
}

// Constant-time-ish compare for secrets. Length mismatch still leaks length, but
// tokens are fixed-format in practice; this avoids the obvious early-return compare.
export function safeEqual(a: string, b: string): boolean {
  const aBytes = new TextEncoder().encode(a);
  const bBytes = new TextEncoder().encode(b);
  const max = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < max; i++) {
    const av = i < aBytes.length ? aBytes[i] : 0;
    const bv = i < bBytes.length ? bBytes[i] : 0;
    diff |= av ^ bv;
  }
  return diff === 0;
}

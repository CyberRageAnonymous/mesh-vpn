import { corsHeaders, getPublicHost, normalizeWsPath, safeEqual, type Env } from "./config";
import { parseUuidList } from "./vless";

function encodeBase64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function buildLink(uuid: string, host: string, wsPath: string, name: string): string {
  // Build the query by hand: workerd's URL parser rejects custom vless:// URLs.
  const query = new URLSearchParams();
  query.set("encryption", "none");
  query.set("security", "tls");
  query.set("sni", host);
  query.set("fp", "chrome");
  query.set("type", "ws");
  query.set("host", host);
  query.set("path", wsPath);
  return `vless://${uuid}@${host}:443?${query.toString()}#${encodeURIComponent(name)}`;
}

function collectUuids(env: Env): string[] {
  const merged = new Set<string>();
  for (const id of parseUuidList(env.UUIDS)) merged.add(id);
  for (const id of parseUuidList(env.UUID)) merged.add(id);
  return Array.from(merged);
}

export function handleSubscription(request: Request, env: Env): Response {
  const headers = {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    ...corsHeaders(),
  };

  const token = (env.SUB_TOKEN || "").trim();
  const url = new URL(request.url);
  const provided = (url.searchParams.get("token") || "").trim();

  // If no token is configured, don't leak anything.
  if (!token) {
    return new Response("unauthorized", { status: 401, headers });
  }
  if (!provided || !safeEqual(provided, token)) {
    return new Response("unauthorized", { status: 401, headers });
  }

  const uuids = collectUuids(env);
  if (uuids.length === 0) {
    return new Response("no users configured", { status: 404, headers });
  }

  const host = getPublicHost(request, env);
  const wsPath = normalizeWsPath(env.WS_PATH);
  const names = ["Mesh Edge", "Mesh Edge 2", "Mesh Edge 3", "Mesh Edge 4", "Mesh Edge 5"];
  const links = uuids.map((uuid, i) => buildLink(uuid, host, wsPath, names[i] || `Mesh Edge ${i + 1}`));
  const body = encodeBase64(links.join("\n"));

  return new Response(body, { status: 200, headers });
}

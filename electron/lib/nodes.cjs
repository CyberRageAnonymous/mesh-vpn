// VLESS link parsing and subscription import. No Electron imports here so
// the unit tests can run under plain node --test.

const { redact } = require("./redact.cjs");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SUB_BYTES = 2 * 1024 * 1024;
const SUB_TIMEOUT_MS = 15_000;
const USER_AGENT = "MeshVPN/0.1.0";

function hashString(seed) {
  let h = 5381;
  for (let i = 0; i < seed.length; i++) h = ((h << 5) + h + seed.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

function subscriptionIdFor(url) {
  return `sub-${hashString(String(url).trim())}`;
}

function stableNodeId(seed, source, subscriptionId) {
  const digest = hashString(seed);
  if (subscriptionId) return `${subscriptionId}-${digest}`;
  if (source === "builtin") return `builtin-${digest}`;
  return `link-${digest}`;
}

function nodeSeed(node) {
  return `${node.uuid}@${node.address}:${node.port}${node.path}`;
}

function parseVlessLink(raw, options = {}) {
  const text = String(raw ?? "").trim();
  if (!/^vless:\/\//i.test(text)) {
    throw new Error("That does not look like a VLESS link. It should start with vless://");
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error("Could not read that link. Check the address and port, then paste the full vless:// link again.");
  }
  const uuid = safeDecode(url.username).toLowerCase();
  if (!UUID_RE.test(uuid)) throw new Error("The link is missing a valid UUID.");
  let address = url.hostname.replace(/^\[|\]$/g, "");
  if (!address) throw new Error("The link is missing a server address.");
  const port = url.port ? Number(url.port) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("The link has an invalid port.");
  }
  const type = (url.searchParams.get("type") ?? "ws").toLowerCase();
  if (type !== "ws") throw new Error("Only WebSocket (type=ws) relays are supported.");
  const security = (url.searchParams.get("security") ?? "tls").toLowerCase();
  if (security !== "tls") throw new Error("Only TLS relays are supported.");

  let path = safeDecode(url.searchParams.get("path") ?? "/mesh").trim() || "/mesh";
  if (!path.startsWith("/")) path = `/${path}`;
  const host = (safeDecode(url.searchParams.get("host") ?? "") || address).trim();
  const sni = (safeDecode(url.searchParams.get("sni") ?? "") || address).trim();
  const fingerprint = (url.searchParams.get("fp") ?? "chrome").trim() || "chrome";
  const hashName = safeDecode(url.hash.replace(/^#/, "")).trim();
  const name = hashName || address.split(".")[0].replace(/-/g, " ");

  const source = options.source ?? "manual";
  const subscriptionId = options.subscriptionId;
  const node = {
    id: stableNodeId(`${uuid}@${address}:${port}${path}`, source, subscriptionId),
    kind: "vless",
    name: name.charAt(0).toUpperCase() + name.slice(1),
    address,
    port,
    uuid,
    path,
    host,
    sni,
    fingerprint,
    source,
    createdAt: options.createdAt ?? Date.now(),
  };
  if (subscriptionId) node.subscriptionId = subscriptionId;
  return node;
}

function safeDecode(value) {
  try {
    return decodeURIComponent(String(value ?? ""));
  } catch {
    return String(value ?? "");
  }
}

function serializeVlessLink(node) {
  const host = node.address.includes(":") ? `[${node.address}]` : node.address;
  const url = new URL(`vless://${node.uuid}@${host}:${node.port}`);
  url.searchParams.set("encryption", "none");
  url.searchParams.set("security", "tls");
  url.searchParams.set("sni", node.sni || node.address);
  url.searchParams.set("fp", node.fingerprint || "chrome");
  url.searchParams.set("type", "ws");
  url.searchParams.set("host", node.host || node.address);
  url.searchParams.set("path", encodeURIComponent(node.path || "/mesh"));
  url.hash = encodeURIComponent(node.name || node.address);
  return url.toString();
}

function manualToNode(input) {
  if (!input || typeof input !== "object") throw new Error("Manual relay details are incomplete.");
  const name = String(input.name ?? "").trim();
  const address = String(input.address ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  const uuid = String(input.uuid ?? "").trim().toLowerCase();
  const port = Number(input.port ?? 443);
  if (!name) throw new Error("Give the relay a name.");
  if (!address || !/^[a-z0-9.-]+$/i.test(address) || !address.includes(".")) {
    throw new Error("Enter a valid server address, for example mesh.example.workers.dev.");
  }
  if (!UUID_RE.test(uuid)) throw new Error("Enter a valid UUID (8-4-4-4-12 hex digits).");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Port must be between 1 and 65535.");
  }
  let path = String(input.path ?? "/mesh").trim() || "/mesh";
  if (!path.startsWith("/")) path = `/${path}`;
  const node = {
    id: stableNodeId(`${uuid}@${address}:${port}${path}`, "manual"),
    kind: "vless",
    name,
    address,
    port,
    uuid,
    path,
    host: String(input.host ?? address).trim() || address,
    sni: String(input.sni ?? address).trim() || address,
    fingerprint: "chrome",
    source: "manual",
    createdAt: Date.now(),
  };
  return node;
}

function normalizeBuiltinNode(raw, now = Date.now()) {
  if (typeof raw === "string") return parseVlessLink(raw, { source: "builtin", createdAt: now });
  if (!raw || typeof raw !== "object") return null;
  if (raw.link || raw.url) {
    return parseVlessLink(raw.link || raw.url, { source: "builtin", createdAt: now });
  }
  const manual = manualToNode({ ...raw, path: raw.path ?? "/mesh", port: raw.port ?? 443 });
  return {
    ...manual,
    id: stableNodeId(nodeSeed(manual), "builtin"),
    source: "builtin",
    createdAt: now,
  };
}

function decodeSubscription(body) {
  const raw = String(body ?? "").trim();
  if (!raw) throw new Error("That subscription is empty.");

  let decoded = raw;
  const plainLines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!plainLines.some((line) => /^vless:\/\//i.test(line))) {
    const compact = raw.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
    const padded = compact + "=".repeat((4 - (compact.length % 4)) % 4);
    let text = "";
    try {
      text = Buffer.from(padded, "base64").toString("utf8");
    } catch {
      throw new Error("Could not decode that subscription. Expected base64 or VLESS links.");
    }
    if (/vless:\/\//i.test(text)) decoded = text;
  }

  const lines = decoded.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const nodes = [];
  let skipped = 0;
  for (const line of lines) {
    if (!/^vless:\/\//i.test(line)) {
      skipped += 1;
      continue;
    }
    try {
      nodes.push(parseVlessLink(line));
    } catch {
      skipped += 1;
    }
  }
  if (nodes.length === 0) {
    throw new Error("No valid VLESS relays in that subscription.");
  }
  return { nodes, skipped, total: lines.length };
}

async function fetchSubscription(url, options = {}) {
  let parsed;
  try {
    parsed = new URL(String(url ?? "").trim());
  } catch {
    throw new Error("Enter a valid subscription URL, starting with https://.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Subscriptions need an http(s) URL.");
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? SUB_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_SUB_BYTES;

  let response;
  try {
    response = await fetchImpl(parsed.toString(), {
      method: "GET",
      headers: { "User-Agent": USER_AGENT, Accept: "text/plain, application/x-base64, */*" },
      signal: options.signal ?? AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
  } catch (err) {
    throw new Error(`Could not fetch subscription: ${redact(err?.message || "request failed")}`);
  }
  if (!response.ok) {
    throw new Error(`Subscription returned HTTP ${response.status}.`);
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error("Subscription is too large (2 MB limit).");
    return decodeSubscription(text);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Subscription is too large (2 MB limit).");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return decodeSubscription(Buffer.concat(chunks).toString("utf8"));
}

// Replace only the nodes that came from this subscription. Manual and
// builtin relays stay put, and a failed fetch leaves old nodes alone.
function mergeSubscription(store, url, decodedNodes, name) {
  const subId = subscriptionIdFor(url);
  const subs = store.state.subscriptions;
  const subName = String(name ?? "").trim() || `${new URL(url).hostname.replace(/^www\./, "")} subscription`;
  const existing = subs.find((s) => s.id === subId);
  const sub = existing ?? { id: subId, name: subName, url, lastUpdated: null, error: null };
  sub.name = subName;
  sub.url = url;
  sub.lastUpdated = Date.now();
  sub.error = null;
  if (!existing) subs.push(sub);

  const fresh = decodedNodes.map((node) =>
    parseVlessLink(serializeVlessLink(node), {
      source: "subscription",
      subscriptionId: subId,
      createdAt: node.createdAt,
    }),
  );
  const removed = new Set(
    store.state.nodes.filter((n) => n.subscriptionId === subId).map((n) => n.id),
  );
  store.state.nodes = [
    ...store.state.nodes.filter((n) => n.subscriptionId !== subId),
    ...fresh,
  ];
  for (const id of removed) delete store.state.health[id];
  for (const node of fresh) {
    if (!store.state.health[node.id]) {
      store.state.health[node.id] = {
        nodeId: node.id,
        status: "unknown",
        latencyMs: null,
        colo: null,
        lastChecked: null,
        error: null,
      };
    }
  }
  if (!store.state.nodes.some((n) => n.id === store.state.activeNodeId)) {
    store.state.activeNodeId = store.state.nodes[0]?.id ?? null;
  }
  return { sub, fresh };
}

module.exports = {
  UUID_RE,
  USER_AGENT,
  hashString,
  subscriptionIdFor,
  stableNodeId,
  nodeSeed,
  parseVlessLink,
  serializeVlessLink,
  manualToNode,
  normalizeBuiltinNode,
  decodeSubscription,
  fetchSubscription,
  mergeSubscription,
};

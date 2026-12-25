// Relay health probe: GET /health?probe=1 with a 6s timeout. Production
// always uses HTTPS; MESH_WS_SCHEME=ws / MESH_TLS=0 are local test toggles.

const { redact } = require("./redact.cjs");

const PROBE_TIMEOUT_MS = 6000;
const CONCURRENCY = 4;
const USER_AGENT = "MeshVPN/0.1.0";

function probeScheme() {
  return process.env.MESH_WS_SCHEME === "ws" || process.env.MESH_TLS === "0" ? "http" : "https";
}

function probeUrl(node) {
  const scheme = probeScheme();
  const host = String(node.address).includes(":") && !String(node.address).startsWith("[")
    ? `[${node.address}]`
    : node.address;
  const port = Number(node.port) || 443;
  return `${scheme}://${host}:${port}/health?probe=1`;
}

async function probeNode(node, options = {}) {
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const start = Date.now();
  try {
    const response = await fetchImpl(probeUrl(node), {
      method: "GET",
      headers: { "User-Agent": USER_AGENT },
      signal: options.signal ?? AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    const latencyMs = Math.max(1, Date.now() - start);
    if (!response.ok || !data || data.ok !== true) {
      return {
        nodeId: node.id,
        status: "offline",
        latencyMs: null,
        colo: null,
        lastChecked: Date.now(),
        error: `Health check returned HTTP ${response.status}.`,
      };
    }
    const colo = typeof data.colo === "string" && /^[A-Za-z0-9_-]{1,12}$/.test(data.colo)
      ? data.colo.toUpperCase()
      : null;
    return {
      nodeId: node.id,
      status: "online",
      latencyMs,
      colo,
      lastChecked: Date.now(),
      error: null,
    };
  } catch (err) {
    const name = err?.name === "TimeoutError" || err?.name === "AbortError" ? "Timed out" : redact(err?.message || "No response");
    return {
      nodeId: node.id,
      status: "offline",
      latencyMs: null,
      colo: null,
      lastChecked: Date.now(),
      error: name.length > 120 ? name.slice(0, 120) : name,
    };
  }
}

async function testNodes(nodes, options = {}) {
  const concurrency = options.concurrency ?? CONCURRENCY;
  const results = {};
  let cursor = 0;
  const queue = [...nodes];
  const worker = async () => {
    for (;;) {
      const node = queue[cursor++];
      if (!node) return;
      const health = await probeNode(node, options);
      results[node.id] = health;
      options.onResult?.(health);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  return results;
}

module.exports = { PROBE_TIMEOUT_MS, CONCURRENCY, probeScheme, probeUrl, probeNode, testNodes };

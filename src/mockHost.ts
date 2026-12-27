import type {
  AddNodesParams,
  LogEntry,
  ManualNodeInput,
  MeshNode,
  MeshState,
  NodeHealth,
  Subscription,
  WarpCountry,
} from "./types";
import { WARP_COUNTRIES, WARP_COUNTRY_ERROR, countryFromColo } from "./countries";

// Fake host for browser preview (Vite dev / screenshots). Same JSON-RPC shape
// as Electron and Android; only used when window.MeshHost is missing, so real
// builds never show fake nodes.

type Emit = (event: unknown) => void;
type RpcResponse = { ok: true; result: unknown } | { ok: false; error: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Where each WARP exit lands in the demo, with a plausible tunnel ping.
const WARP_EXIT: Record<WarpCountry, { colo: string; pingMs: number }> = {
  NL: { colo: "AMS", pingMs: 38 },
  GB: { colo: "LHR", pingMs: 31 },
  FI: { colo: "HEL", pingMs: 44 },
  US: { colo: "IAD", pingMs: 88 },
  IR: { colo: "FRA", pingMs: 24 },
  DE: { colo: "FRA", pingMs: 42 },
  FR: { colo: "CDG", pingMs: 35 },
  SE: { colo: "ARN", pingMs: 50 },
  PL: { colo: "WAW", pingMs: 45 },
  ES: { colo: "MAD", pingMs: 55 },
  IT: { colo: "MXP", pingMs: 50 },
  AT: { colo: "VIE", pingMs: 55 },
  CH: { colo: "ZRH", pingMs: 48 },
  BE: { colo: "AMS", pingMs: 40 },
  CZ: { colo: "PRG", pingMs: 48 },
  DK: { colo: "CPH", pingMs: 44 },
  NO: { colo: "CPH", pingMs: 48 },
  RO: { colo: "OTP", pingMs: 60 },
  IE: { colo: "DUB", pingMs: 52 },
  LT: { colo: "HEL", pingMs: 58 },
  RS: { colo: "VIE", pingMs: 60 },
  CA: { colo: "YYZ", pingMs: 82 },
  AU: { colo: "SYD", pingMs: 112 },
  SG: { colo: "SIN", pingMs: 120 },
  JP: { colo: "NRT", pingMs: 125 },
  IN: { colo: "BOM", pingMs: 100 },
  ID: { colo: "SIN", pingMs: 130 },
};

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

let logSeq = 0;
function log(level: LogEntry["level"], message: string): LogEntry {
  logSeq += 1;
  return { id: `log-${Date.now()}-${logSeq}`, ts: Date.now(), level, message };
}

function demoNode(partial: Partial<MeshNode> & { id: string; name: string; address: string }): MeshNode {
  return {
    kind: "vless",
    port: 443,
    uuid: "00000000-0000-4000-8000-000000000001",
    path: "/mesh",
    host: partial.address,
    sni: partial.address,
    fingerprint: "chrome",
    source: "builtin",
    createdAt: Date.now(),
    ...partial,
  };
}

function coloFor(node: MeshNode): string {
  const hay = `${node.name} ${node.address}`.toLowerCase();
  if (hay.includes("frankfurt") || hay.includes("fra")) return "FRA";
  if (hay.includes("amsterdam") || hay.includes("ams")) return "AMS";
  if (hay.includes("singapore") || hay.includes("sin")) return "SIN";
  if (hay.includes("london") || hay.includes("lhr")) return "LHR";
  if (hay.includes("new york") || hay.includes("nyc") || hay.includes("jfk")) return "JFK";
  if (hay.includes("tokyo") || hay.includes("nrt") || hay.includes("hnd")) return "NRT";
  if (hay.includes("sydney") || hay.includes("syd")) return "SYD";
  if (hay.includes("zurich") || hay.includes("zrh")) return "ZRH";
  const letters = hay.replace(/[^a-z]/g, "").toUpperCase();
  return letters.slice(0, 3).padEnd(3, "X");
}

function baseLatency(node: MeshNode): number {
  const colo = coloFor(node);
  const table: Record<string, number> = { FRA: 24, AMS: 38, LHR: 31, ZRH: 44, JFK: 86, NRT: 128, SIN: 142, SYD: 176 };
  const base = table[colo] ?? 60 + (nodeHue(node.id) % 70);
  return base;
}

function nodeHue(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return h % 360;
}

function jitter(base: number): number {
  return Math.max(6, Math.round(base + (Math.random() * 14 - 7)));
}

function parseVlessLink(raw: string): MeshNode {
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith("vless://")) {
    throw new Error("That does not look like a VLESS link. It should start with vless://");
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Could not read that link. Check the address and port, then paste the full vless:// link again.");
  }
  const uuid = decodeURIComponent(url.username);
  if (!UUID_RE.test(uuid)) throw new Error("The link is missing a valid UUID.");
  if (!url.hostname) throw new Error("The link is missing a server address.");
  const type = (url.searchParams.get("type") ?? "ws").toLowerCase();
  if (type !== "ws") throw new Error("Only WebSocket (type=ws) relays are supported.");
  const security = (url.searchParams.get("security") ?? "tls").toLowerCase();
  if (security !== "tls") throw new Error("Only TLS relays are supported.");
  const hashName = url.hash ? decodeURIComponent(url.hash.replace(/^#/, "")) : "";
  const address = url.hostname;
  const name = hashName || address.split(".")[0].replace(/-/g, " ");
  const pathRaw = url.searchParams.get("path") ?? "/mesh";
  let path = pathRaw;
  try { path = decodeURIComponent(pathRaw); } catch { /* keep raw */ }
  if (!path.startsWith("/")) path = `/${path}`;
  return {
    id: `link-${hashString(`${uuid}@${address}${path}`)}`,
    kind: "vless",
    name: name.charAt(0).toUpperCase() + name.slice(1),
    address,
    port: url.port ? Number(url.port) : 443,
    uuid,
    path,
    host: url.searchParams.get("host") ?? address,
    sni: url.searchParams.get("sni") ?? address,
    fingerprint: url.searchParams.get("fp") ?? "chrome",
    source: "manual",
    createdAt: Date.now(),
  };
}

function hashString(seed: string): string {
  let h = 5381;
  for (let i = 0; i < seed.length; i++) h = ((h << 5) + h + seed.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

function manualToNode(input: ManualNodeInput): MeshNode {
  const name = input.name.trim();
  const address = input.address.trim().toLowerCase();
  const uuid = input.uuid.trim();
  const port = Number(input.port) || 443;
  if (!name) throw new Error("Give the relay a name.");
  if (!/^[a-z0-9.-]+$/i.test(address) || !address.includes(".")) {
    throw new Error("Enter a valid server address, for example mesh.example.workers.dev.");
  }
  if (!UUID_RE.test(uuid)) throw new Error("Enter a valid UUID (8-4-4-4-12 hex digits).");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Port must be between 1 and 65535.");
  let path = (input.path ?? "/mesh").trim() || "/mesh";
  if (!path.startsWith("/")) path = `/${path}`;
  return {
    id: `manual-${hashString(`${uuid}@${address}${path}`)}`,
    kind: "vless",
    name,
    address,
    port,
    uuid,
    path,
    host: (input.host ?? address).trim() || address,
    sni: (input.sni ?? address).trim() || address,
    fingerprint: "chrome",
    source: "manual",
    createdAt: Date.now(),
  };
}

export function createMockHost(emit: Emit) {
  // Built-in WARP node, always first. No UUID, no path, no config.
  const warp: MeshNode = {
    id: "aether-warp",
    kind: "warp",
    name: "Aether WARP",
    address: "warp.cloudflare.com",
    port: 443,
    uuid: "",
    path: "",
    host: "",
    sni: "",
    fingerprint: "",
    source: "builtin",
    createdAt: 0,
  };
  const fra = demoNode({ id: "demo-fra", name: "Frankfurt Edge", address: "mesh-fra.example.workers.dev", uuid: "11111111-1111-4111-8111-111111111111" });
  const ams = demoNode({ id: "demo-ams", name: "Amsterdam Edge", address: "mesh-ams.example.workers.dev", uuid: "22222222-2222-4222-8222-222222222222" });
  const sin = demoNode({ id: "demo-sin", name: "Singapore Edge", address: "mesh-sin.example.workers.dev", uuid: "33333333-3333-4333-8333-333333333333" });

  const healthOf = (node: MeshNode): NodeHealth => ({
    nodeId: node.id,
    status: "online",
    latencyMs: jitter(baseLatency(node)),
    colo: coloFor(node),
    lastChecked: Date.now(),
    error: null,
  });

  let state: MeshState = {
    version: "0.1.0",
    platform: "web",
    status: "disconnected",
    nodes: [warp, fra, ams, sin],
    health: { [fra.id]: healthOf(fra), [ams.id]: healthOf(ams), [sin.id]: healthOf(sin) },
    activeNodeId: warp.id,
    settings: {
      theme: "dark",
      style: "lite",
      autoConnect: false,
      smartRoute: true,
      autoFailover: true,
      killSwitch: false,
      dns: "cloudflare",
      warpCountry: "NL",
    },
    traffic: {
      status: "disconnected",
      activeNodeId: null,
      connectedAt: null,
      upBps: 0,
      downBps: 0,
      sessionUp: 0,
      sessionDown: 0,
      totalUp: 48_000_000,
      totalDown: 412_000_000,
      error: null,
      colo: null,
      pingMs: null,
      country: null,
    },
    subscriptions: [],
    logs: [
      log("info", "Mesh VPN started (demo host)."),
      log("info", "3 relays loaded. Free Aether WARP is ready. Smart Route is on."),
      log("info", "Health check complete: Frankfurt 24 ms, Amsterdam 39 ms, Singapore 141 ms."),
    ],
    engine: { mode: "proxy", ready: true, note: "Demo engine — browser preview only" },
  };

  let trafficTimer: number | undefined;
  let timeouts: number[] = [];

  const snapshot = (): MeshState => clone(state);

  const broadcast = () => emit({ type: "state", state: snapshot() });

  const pushLog = (level: LogEntry["level"], message: string) => {
    state.logs = [log(level, message), ...state.logs].slice(0, 200);
  };

  // Live route info only belongs to the current tunnel, so I clear it on
  // connect, disconnect or error.
  const clearLiveRoute = () => {
    state.traffic.colo = null;
    state.traffic.pingMs = null;
    state.traffic.country = null;
  };

  const setStatus = (status: MeshState["status"]) => {
    state.status = status;
    state.traffic.status = status;
    if (status === "connecting" || status === "disconnected" || status === "error") {
      clearLiveRoute();
    }
  };

  const later = (fn: () => void, ms: number) => {
    const t = window.setTimeout(fn, ms);
    timeouts.push(t);
  };

  const stopTraffic = () => {
    if (trafficTimer !== undefined) {
      window.clearInterval(trafficTimer);
      trafficTimer = undefined;
    }
  };

  const startTraffic = () => {
    stopTraffic();
    trafficTimer = window.setInterval(() => {
      if (state.traffic.status !== "connected") return;
      const down = Math.max(180_000, Math.round((Math.random() * 3.4 + 0.6) * 1_000_000));
      const up = Math.max(40_000, Math.round((Math.random() * 0.9 + 0.15) * 1_000_000));
      const dt = 1.6;
      state.traffic.downBps = down;
      state.traffic.upBps = up;
      state.traffic.sessionDown += Math.round(down * dt);
      state.traffic.sessionUp += Math.round(up * dt);
      state.traffic.totalDown += Math.round(down * dt);
      state.traffic.totalUp += Math.round(up * dt);
      broadcast();
    }, 1600);
  };

  // Relays only. WARP never appears in health, so it never wins here.
  const fastestOnlineRelay = (): MeshNode | null => {
    let best: MeshNode | null = null;
    let bestMs = Infinity;
    for (const node of state.nodes) {
      if (node.kind === "warp") continue;
      const h = state.health[node.id];
      if (h && h.status === "online" && h.latencyMs !== null && h.latencyMs < bestMs) {
        best = node;
        bestMs = h.latencyMs;
      }
    }
    return best;
  };

  const ok = (result: unknown): RpcResponse => ({ ok: true, result });
  const fail = (error: string): RpcResponse => ({ ok: false, error });

  function handle(method: string, params: Record<string, unknown>): RpcResponse {
    try {
      switch (method) {
        case "getState":
          return ok(snapshot());

        case "connect": {
          const requestedId = typeof params.nodeId === "string" ? params.nodeId : undefined;
          const warpNode = state.nodes.find((n) => n.kind === "warp") ?? null;
          let picked: MeshNode | null = null;
          if (requestedId) {
            picked = state.nodes.find((n) => n.id === requestedId) ?? null;
            if (picked) state.settings.smartRoute = false;
          }
          if (!picked) {
            // Smart Route (or nothing valid selected): fastest live relay,
            // else fall back to the built-in WARP node. WARP needs no config,
            // so it answers even with zero relays.
            const hasCurrent = state.nodes.some((n) => n.id === state.activeNodeId);
            if (state.settings.smartRoute || !hasCurrent) {
              picked = fastestOnlineRelay() ?? warpNode;
              if (!picked) return fail("No live relays. Try testing again.");
            } else {
              picked = state.nodes.find((n) => n.id === state.activeNodeId) ?? warpNode;
              if (!picked) return fail("No live relays. Try testing again.");
            }
          }
          const isWarp = picked.kind === "warp";
          const warpCountry = state.settings.warpCountry;
          const warpExit = WARP_EXIT[warpCountry];
          state.activeNodeId = picked.id;
          setStatus("connecting");
          state.traffic.error = null;
          pushLog("info", isWarp ? `Connecting via Aether WARP (${warpCountry})…` : `Connecting via ${picked.name}…`);
          broadcast();
          const captured = picked;
          later(() => {
            setStatus("connected");
            state.traffic.activeNodeId = captured.id;
            state.traffic.connectedAt = Date.now();
            state.traffic.colo = isWarp ? warpExit.colo : state.health[captured.id]?.colo ?? coloFor(captured);
            // Demo ping stands in for the real tunnel probe: WARP measures
            // through Aether, a relay starts with its last health latency.
            state.traffic.pingMs = isWarp ? warpExit.pingMs : state.health[captured.id]?.latencyMs ?? null;
            state.traffic.country = countryFromColo(state.traffic.colo);
            state.traffic.sessionUp = 0;
            state.traffic.sessionDown = 0;
            state.engine.note = isWarp ? "Aether WARP (free WARP)" : null;
            pushLog("info", isWarp ? `Connected via Aether WARP (${warpExit.colo}, ${warpCountry}).` : `Connected via ${captured.name} (${state.traffic.colo}).`);
            broadcast();
            startTraffic();
          }, isWarp ? 650 : 900);
          return ok({ ...snapshot(), status: "connecting", traffic: { ...state.traffic, status: "connecting" } });
        }

        case "disconnect": {
          if (state.traffic.status === "disconnected") return ok(snapshot());
          setStatus("disconnecting");
          pushLog("info", "Disconnecting…");
          broadcast();
          later(() => {
            stopTraffic();
            setStatus("disconnected");
            state.traffic.activeNodeId = null;
            state.traffic.connectedAt = null;
            state.traffic.upBps = 0;
            state.traffic.downBps = 0;
            clearLiveRoute();
            state.engine.note = null;
            pushLog("info", "Disconnected.");
            broadcast();
          }, 550);
          return ok(snapshot());
        }

        case "selectNode": {
          const nodeId = String(params.nodeId ?? "");
          const node = state.nodes.find((n) => n.id === nodeId);
          if (!node) return fail("That relay is no longer in your list.");
          if (state.activeNodeId === nodeId && !state.settings.smartRoute) return ok(snapshot());
          state.activeNodeId = nodeId;
          state.settings.smartRoute = false;
          pushLog("info", `Selected ${node.name}. Smart Route turned off.`);
          broadcast();
          return ok(snapshot());
        }

        case "updateSettings": {
          const patch = (params.patch ?? {}) as Partial<MeshState["settings"]>;
          if (patch.style !== undefined && patch.style !== "lite" && patch.style !== "glass") {
            return fail("Style must be lite or glass.");
          }
          if (patch.theme !== undefined && patch.theme !== "system" && patch.theme !== "dark" && patch.theme !== "light") {
            return fail("Theme must be system, dark or light.");
          }
          if (patch.dns !== undefined && patch.dns !== "cloudflare" && patch.dns !== "google") {
            return fail("DNS must be cloudflare or google.");
          }
          if (
            patch.warpCountry !== undefined &&
            (typeof patch.warpCountry !== "string" || !WARP_COUNTRIES.includes(patch.warpCountry as WarpCountry))
          ) {
            return fail(WARP_COUNTRY_ERROR);
          }
          state.settings = { ...state.settings, ...patch };
          if (patch.warpCountry !== undefined) {
            const country = patch.warpCountry;
            const exit = WARP_EXIT[country];
            const warpLive = state.traffic.status === "connected" && state.traffic.activeNodeId === warp.id;
            if (warpLive) {
              setStatus("connecting");
              state.traffic.error = null;
              pushLog("info", `Switching Aether WARP exit to ${country} (${exit.colo})…`);
              broadcast();
              later(() => {
                // Skip if the user disconnected or picked another country.
                if (
                  state.traffic.status !== "connecting" ||
                  state.traffic.activeNodeId !== warp.id ||
                  state.settings.warpCountry !== country
                ) return;
                setStatus("connected");
                state.traffic.colo = exit.colo;
                state.traffic.pingMs = exit.pingMs;
                state.traffic.country = country;
                state.traffic.connectedAt = Date.now();
                state.traffic.sessionUp = 0;
                state.traffic.sessionDown = 0;
                pushLog("info", `Aether WARP exit country set to ${country}. Reconnected via ${exit.colo}.`);
                broadcast();
                startTraffic();
              }, 600);
              return ok(snapshot());
            }
            pushLog("info", `Aether WARP exit country set to ${country}.`);
          } else {
            pushLog("info", "Settings updated.");
          }
          broadcast();
          return ok(snapshot());
        }

        case "addNodes": {
          const p = params as unknown as AddNodesParams;
          const kind = p.kind ?? "auto";
          if (kind === "manual") {
            if (!p.manual) return fail("Manual relay details are incomplete.");
            const node = manualToNode(p.manual);
            upsertNode(node);
            pushLog("info", `Relay added: ${node.name}.`);
            broadcast();
            return ok(snapshot());
          }
          const value = (p.value ?? "").trim();
          if (kind === "link" || (kind === "auto" && value.toLowerCase().startsWith("vless://"))) {
            const node = parseVlessLink(value);
            upsertNode(node);
            state.activeNodeId = state.activeNodeId ?? node.id;
            pushLog("info", `Relay added: ${node.name}.`);
            broadcast();
            return ok(snapshot());
          }
          if (kind === "subscription" || (kind === "auto" && /^https?:\/\//i.test(value))) {
            return importSubscription(value, p.name);
          }
          if (kind === "auto") return fail("Paste a vless:// link or an https:// subscription URL.");
          return fail("Choose Link, Subscription or Manual above.");
        }

        case "removeNode": {
          const nodeId = String(params.nodeId ?? "");
          const node = state.nodes.find((n) => n.id === nodeId);
          if (!node) return fail("That relay is already gone.");
          if (node.kind === "warp") return fail("Aether WARP is built in and cannot be removed.");
          state.nodes = state.nodes.filter((n) => n.id !== nodeId);
          delete state.health[nodeId];
          if (state.activeNodeId === nodeId) state.activeNodeId = state.nodes[0]?.id ?? null;
          if (state.traffic.activeNodeId === nodeId && state.traffic.status === "connected") {
            state.traffic.activeNodeId = null;
            clearLiveRoute();
          }
          pushLog("info", `Relay removed: ${node.name}.`);
          broadcast();
          return ok(snapshot());
        }

        case "testNodes": {
          const relays = state.nodes.filter((n) => n.kind !== "warp");
          if (relays.length === 0) {
            // WARP has no health to check; saying "Testing 0 relays" is silly.
            pushLog("info", "No relays to test. Free Aether WARP is always ready.");
            broadcast();
            return ok(snapshot());
          }
          for (const node of relays) {
            state.health[node.id] = {
              nodeId: node.id,
              status: "checking",
              latencyMs: state.health[node.id]?.latencyMs ?? null,
              colo: state.health[node.id]?.colo ?? null,
              lastChecked: state.health[node.id]?.lastChecked ?? null,
              error: null,
            };
          }
          pushLog("info", `Testing ${relays.length} relay${relays.length === 1 ? "" : "s"}…`);
          broadcast();
          later(() => {
            for (const node of relays) {
              if (Math.random() < 0.08 && relays.length > 1) {
                state.health[node.id] = { nodeId: node.id, status: "offline", latencyMs: null, colo: null, lastChecked: Date.now(), error: "No response" };
              } else {
                state.health[node.id] = healthOf(node);
              }
            }
            const online = relays.filter((n) => state.health[n.id]?.status === "online").length;
            pushLog("info", `Health check complete: ${online} of ${relays.length} relays online.`);
            if (state.settings.smartRoute) {
              const best = fastestOnlineRelay();
              if (best) state.activeNodeId = best.id;
            }
            // A live relay refreshes its real ping and colo on each test.
            const live = state.traffic.activeNodeId ? state.health[state.traffic.activeNodeId] : undefined;
            if (state.traffic.status === "connected" && live) {
              state.traffic.pingMs = live.latencyMs;
              state.traffic.colo = live.colo;
              state.traffic.country = countryFromColo(live.colo);
            }
            broadcast();
          }, 800);
          return ok(snapshot());
        }

        case "refreshSubscriptions": {
          if (state.subscriptions.length === 0) {
            pushLog("info", "No subscriptions to refresh.");
            broadcast();
            return ok(snapshot());
          }
          for (const sub of state.subscriptions) sub.lastUpdated = Date.now();
          pushLog("info", "Subscriptions refreshed (demo).");
          broadcast();
          return ok(snapshot());
        }

        case "resetTraffic": {
          state.traffic.sessionUp = 0;
          state.traffic.sessionDown = 0;
          state.traffic.totalUp = 0;
          state.traffic.totalDown = 0;
          pushLog("info", "Traffic counters reset.");
          broadcast();
          return ok(snapshot());
        }

        case "clearLogs": {
          state.logs = [log("info", "Logs cleared.")];
          broadcast();
          return ok(snapshot());
        }

        case "copyText": {
          const text = String(params.text ?? "");
          if (!text) return fail("Nothing to copy.");
          try {
            void navigator.clipboard?.writeText(text).catch(() => undefined);
          } catch { /* clipboard is best-effort in the demo */ }
          return ok({ copied: true });
        }

        case "openExternal": {
          const url = String(params.url ?? "");
          if (!/^https?:\/\//i.test(url)) return fail("Only http(s) links can be opened.");
          try { window.open(url, "_blank", "noopener,noreferrer"); } catch { /* popup blocked */ }
          return ok({ opened: true });
        }

        default:
          return fail(`Unknown method: ${method}`);
      }
    } catch (err) {
      return fail(err instanceof Error ? err.message : "Something went wrong.");
    }
  }

  function upsertNode(node: MeshNode) {
    const idx = state.nodes.findIndex((n) => n.id === node.id);
    if (idx >= 0) state.nodes[idx] = node;
    else state.nodes = [...state.nodes, node];
    if (!state.health[node.id]) state.health[node.id] = healthOf(node);
  }

  function importSubscription(value: string, name?: string): RpcResponse {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return fail("Enter a valid subscription URL, starting with https://.");
    }
    if (!/^https?:$/.test(url.protocol)) return fail("Subscriptions need an http(s) URL.");
    const subId = `sub-${hashString(url.toString())}`;
    const subName = name?.trim() || `${url.hostname.replace(/^www\./, "")} subscription`;
    const existing = state.subscriptions.find((s) => s.id === subId);
    const sub: Subscription = existing ?? { id: subId, name: subName, url: value, lastUpdated: null, error: null };
    sub.name = subName;
    sub.url = value;
    sub.lastUpdated = Date.now();
    sub.error = null;
    if (!existing) state.subscriptions = [...state.subscriptions, sub];

    // The demo invents two relays for the subscription and replaces any
    // previous nodes from the same one.
    const cityNames = ["Oslo Edge", "Vienna Edge"];
    const fresh: MeshNode[] = cityNames.map((city, i) => {
      const node = demoNode({
        id: `${subId}-${i}`,
        name: city,
        address: `mesh-${city.split(" ")[0].toLowerCase()}.example.workers.dev`,
        uuid: `44444444-4444-4444-8444-44444444444${i}`,
        source: "subscription",
        subscriptionId: subId,
      });
      return node;
    });
    state.nodes = [...state.nodes.filter((n) => n.subscriptionId !== subId), ...fresh];
    for (const node of fresh) state.health[node.id] = healthOf(node);
    pushLog("info", `Subscription imported: ${subName} (${fresh.length} relays).`);
    broadcast();
    return ok(snapshot());
  }

  return {
    handle,
    // exposed for tests/debugging in the console
    _state: snapshot,
    _timeouts: timeouts,
  };
}

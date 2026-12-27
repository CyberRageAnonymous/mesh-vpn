// Saved Mesh state. On load I reset everything transient: a restarted app is
// disconnected even if the last run crashed mid-tunnel.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { redact } = require("./redact.cjs");
const { normalizeBuiltinNode } = require("./nodes.cjs");
const { DEFAULT_WARP_COUNTRY, isWarpCountry } = require("./aether.cjs");

const LOG_CAP = 200;
const SETTINGS_KEYS = ["theme", "style", "autoConnect", "smartRoute", "autoFailover", "killSwitch", "dns", "warpCountry"];

// My built-in free WARP node. Always first, never from a link or subscription.
const BUILTIN_WARP_NODE = Object.freeze({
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
});

function warpNode() {
  return { ...BUILTIN_WARP_NODE };
}

function normalizeNode(raw) {
  if (!raw || typeof raw !== "object") return null;
  // Only the real WARP entry counts. A saved fake with another id gets
  // dropped instead of duplicated.
  if (raw.id === BUILTIN_WARP_NODE.id) return warpNode();
  if (raw.kind === "warp") return null;
  if (!raw.id || !raw.uuid) return null;
  return { ...raw, kind: "vless" };
}

function platformName(value = process.platform) {
  if (value === "darwin") return "macos";
  if (value === "win32") return "windows";
  if (value === "android") return "android";
  return "linux";
}

function proxyOnlyMode() {
  return process.env.MESH_PROXY_ONLY === "1" || process.env.MESH_PROXY_ONLY === "true";
}

function defaults() {
  const proxyMode = proxyOnlyMode();
  return {
    version: "0.1.0",
    platform: platformName(),
    status: "disconnected",
    nodes: [warpNode()],
    health: {},
    activeNodeId: BUILTIN_WARP_NODE.id,
    settings: {
      theme: "system",
      style: "lite",
      autoConnect: false,
      smartRoute: true,
      autoFailover: true,
      killSwitch: true,
      dns: "cloudflare",
      warpCountry: DEFAULT_WARP_COUNTRY,
    },
    traffic: {
      status: "disconnected",
      activeNodeId: null,
      connectedAt: null,
      upBps: 0,
      downBps: 0,
      sessionUp: 0,
      sessionDown: 0,
      totalUp: 0,
      totalDown: 0,
      error: null,
      colo: null,
      pingMs: null,
      country: null,
    },
    subscriptions: [],
    logs: [],
    engine: {
      mode: proxyMode ? "proxy" : "tun",
      ready: false,
      note: proxyMode ? "Local proxy mode (MESH_PROXY_ONLY)" : null,
    },
  };
}

function loadVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8"));
    return pkg.version || "0.1.0";
  } catch {
    return "0.1.0";
  }
}

function defaultNodesPaths() {
  const paths = [];
  if (process.env.MESH_DEFAULT_NODES) paths.push(process.env.MESH_DEFAULT_NODES);
  if (process.resourcesPath) paths.push(path.join(process.resourcesPath, "default-nodes.json"));
  paths.push(path.join(__dirname, "..", "..", "resources", "default-nodes.json"));
  return [...new Set(paths)];
}

class AppStore {
  constructor(options = {}) {
    this.dataDir = options.dataDir || process.env.MESH_DATA_DIR || path.join(os.homedir(), ".mesh-vpn");
    this.file = path.join(this.dataDir, "state.json");
    this.version = options.version || loadVersion();
    this.platform = options.platform || platformName();
    this.logSeq = 0;
    this.state = defaults();
    this.state.version = this.version;
    this.state.platform = this.platform;
    this.firstRun = false;
    this.saveTimer = null;
  }

  load() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const base = defaults();
    base.version = this.version;
    base.platform = this.platform;
    let loaded = null;
    try {
      loaded = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch (err) {
      if (err.code !== "ENOENT") {
        base.logs.unshift(this.makeLog("warn", "Saved state was unreadable; starting fresh."));
      }
      this.firstRun = true;
    }

    if (loaded && typeof loaded === "object") {
      const settings = { ...base.settings };
      if (loaded.settings && typeof loaded.settings === "object") {
        for (const key of SETTINGS_KEYS) {
          if (typeof loaded.settings[key] === typeof base.settings[key]) {
            settings[key] = loaded.settings[key];
          }
        }
        if (!["system", "dark", "light"].includes(settings.theme)) settings.theme = "system";
        if (!["lite", "glass"].includes(settings.style)) settings.style = "lite";
        if (!["cloudflare", "google"].includes(settings.dns)) settings.dns = "cloudflare";
        if (!isWarpCountry(settings.warpCountry)) settings.warpCountry = DEFAULT_WARP_COUNTRY;
      }
      const traffic = { ...base.traffic };
      if (loaded.traffic && typeof loaded.traffic === "object") {
        for (const key of ["totalUp", "totalDown"]) {
          const value = Number(loaded.traffic[key]);
          if (Number.isFinite(value) && value >= 0) traffic[key] = Math.floor(value);
        }
      }
      base.settings = settings;
      base.traffic = traffic;
      // Old saves have no kind: those are relays. WARP is always put back first.
      const savedNodes = Array.isArray(loaded.nodes)
        ? loaded.nodes
            .map(normalizeNode)
            .filter((n) => n && (n.uuid || n.kind === "warp") && n.id !== BUILTIN_WARP_NODE.id)
        : [];
      base.nodes = [warpNode(), ...savedNodes];
      base.subscriptions = Array.isArray(loaded.subscriptions)
        ? loaded.subscriptions.filter((s) => s && s.id && s.url)
        : [];
      const health = {};
      if (loaded.health && typeof loaded.health === "object") {
        for (const [id, entry] of Object.entries(loaded.health)) {
          if (entry && typeof entry === "object" && entry.status !== "checking") {
            health[id] = {
              nodeId: id,
              status: ["unknown", "online", "offline"].includes(entry.status) ? entry.status : "unknown",
              latencyMs: Number.isFinite(Number(entry.latencyMs)) && entry.latencyMs !== null ? Number(entry.latencyMs) : null,
              colo: typeof entry.colo === "string" ? entry.colo.slice(0, 12) : null,
              lastChecked: typeof entry.lastChecked === "number" ? entry.lastChecked : null,
              error: entry.error ? redact(entry.error) : null,
            };
          }
        }
      }
      delete health[BUILTIN_WARP_NODE.id]; // WARP gets no HTTP health entry. I probe its ping through the tunnel instead.
      base.health = health;
      const ids = new Set(base.nodes.map((n) => n.id));
      base.activeNodeId = typeof loaded.activeNodeId === "string" && ids.has(loaded.activeNodeId)
        ? loaded.activeNodeId
        : BUILTIN_WARP_NODE.id;
      base.logs = Array.isArray(loaded.logs)
        ? loaded.logs
            .filter((e) => e && typeof e.message === "string")
            .slice(0, LOG_CAP)
            .map((e) => ({
              id: typeof e.id === "string" ? e.id : this.makeLog("info", e.message).id,
              ts: Number(e.ts) || Date.now(),
              level: ["info", "warn", "error"].includes(e.level) ? e.level : "info",
              message: redact(e.message),
            }))
        : [];
    }

    this.state = base;
    if (this.firstRun) {
      this.mergeBuiltins();
      this.addLog("info", "Mesh VPN is ready.");
    }
    this.save();
    return this.state;
  }

  mergeBuiltins() {
    for (const file of defaultNodesPaths()) {
      let raw;
      try {
        raw = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        continue;
      }
      const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.nodes) ? raw.nodes : raw?.relays);
      if (!Array.isArray(list)) continue;
      const now = Date.now();
      let added = 0;
      for (const item of list) {
        try {
          const node = normalizeBuiltinNode(item, now);
          if (node && !this.state.nodes.some((n) => n.id === node.id)) {
            this.state.nodes.push(node);
            this.state.health[node.id] = {
              nodeId: node.id,
              status: "unknown",
              latencyMs: null,
              colo: null,
              lastChecked: null,
              error: null,
            };
            added += 1;
          }
        } catch {
          // One bad builtin entry should not block the rest.
        }
      }
      if (added > 0) {
        this.state.activeNodeId = this.state.activeNodeId ?? BUILTIN_WARP_NODE.id;
        this.addLog("info", `Loaded ${added} built-in relay${added === 1 ? "" : "s"}.`);
      }
      break;
    }
  }

  makeLog(level, message) {
    this.logSeq += 1;
    return { id: `log-${Date.now()}-${this.logSeq}`, ts: Date.now(), level, message: redact(message) };
  }

  addLog(level, message) {
    const entry = this.makeLog(level, message);
    this.state.logs = [entry, ...this.state.logs].slice(0, LOG_CAP);
    return entry;
  }

  snapshot() {
    return JSON.parse(JSON.stringify(this.state));
  }

  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = path.join(this.dataDir, `state.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
    fs.renameSync(tmp, this.file);
  }

  scheduleSave(delay = 400) {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        this.save();
      } catch {
        // Disk full or read-only profile: keep running in memory.
      }
    }, delay);
    this.saveTimer.unref?.();
  }

  close() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    try {
      this.save();
    } catch {
      // Ignore save errors during shutdown.
    }
  }
}

module.exports = {
  AppStore,
  defaults,
  platformName,
  proxyOnlyMode,
  normalizeNode,
  warpNode,
  BUILTIN_WARP_NODE,
  LOG_CAP,
};

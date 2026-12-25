// sing-box 1.14.11 process manager. Owns one core process at a time and
// reads traffic totals from its Clash API.

const { spawn, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { redact, tail } = require("./redact.cjs");
const { proxyOnlyMode } = require("./store.cjs");

const READY_TIMEOUT_MS = 8000;
const POLL_INTERVAL_MS = 1000;
const STOP_TIMEOUT_MS = 3000;
const USER_AGENT = "MeshVPN/0.1.0";

function binName() {
  return process.platform === "win32" ? "sing-box.exe" : "sing-box";
}

function findBinary() {
  const candidates = [];
  if (process.env.MESH_SINGBOX_PATH) candidates.push(process.env.MESH_SINGBOX_PATH);
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, "bin", binName()));
  candidates.push(path.join(__dirname, "..", "..", "resources", "bin", binName()));
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  throw new Error("sing-box core is missing. Run npm run fetch:core first.");
}

// 1.14 removed the legacy DNS server format and requires a domain resolver.
// The proxy outbound resolves the relay hostname through local DNS so it
// never tries to reach its own edge through itself.
function buildConfig(node, settings = {}, options = {}) {
  const proxyOnly = options.proxyOnly ?? proxyOnlyMode();
  const proxyPort = Number(options.proxyPort ?? process.env.MESH_PROXY_PORT ?? 7890);
  const clashPort = Number(options.clashPort ?? process.env.MESH_CLASH_PORT ?? 9099);
  const clashSecret = options.clashSecret || process.env.MESH_CLASH_SECRET || crypto.randomBytes(16).toString("hex");
  const plainWs = process.env.MESH_WS_SCHEME === "ws" || process.env.MESH_TLS === "0";
  const dohServer = settings.dns === "google" ? "8.8.8.8" : "1.1.1.1";
  const host = node.host || node.address;
  const sni = node.sni || host;
  const address = String(node.address).replace(/^\[|\]$/g, "");
  const isIp = /^\d+\.\d+\.\d+\.\d+$/.test(address) || address.includes(":");

  const outbound = {
    type: "vless",
    tag: "proxy",
    server: address,
    server_port: Number(node.port) || 443,
    uuid: node.uuid,
    domain_resolver: "local",
    tls: plainWs
      ? { enabled: false }
      : {
          enabled: true,
          server_name: sni,
          utls: { enabled: true, fingerprint: node.fingerprint || "chrome" },
          alpn: ["http/1.1"],
        },
    transport: {
      type: "ws",
      path: node.path || "/mesh",
      headers: { Host: host },
    },
  };

  const inbounds = proxyOnly
    ? [{ type: "mixed", tag: "mixed-in", listen: "127.0.0.1", listen_port: proxyPort }]
    : [
        {
          type: "tun",
          tag: "tun-in",
          address: "172.19.0.1/30",
          auto_route: true,
          strict_route: settings.killSwitch !== false,
          stack: "mixed",
        },
      ];

  return {
    log: { level: process.env.MESH_SINGBOX_LOG || "warn", timestamp: true },
    dns: {
      servers: [
        {
          type: "https",
          tag: "remote",
          server: dohServer,
          server_port: 443,
          path: "/dns-query",
          detour: "proxy",
        },
        { type: "local", tag: "local", detour: "direct" },
      ],
      final: "remote",
    },
    inbounds,
    outbounds: [outbound, { type: "direct", tag: "direct" }],
    route: {
      default_domain_resolver: "remote",
      rules: [{ ip_is_private: true, outbound: "direct" }],
      final: "proxy",
    },
    experimental: {
      clash_api: {
        external_controller: `127.0.0.1:${clashPort}`,
        secret: clashSecret,
      },
    },
  };
}

function cleanConfig(config) {
  return JSON.parse(JSON.stringify(config));
}

function checkConfig(config, options = {}) {
  const binary = options.binary || findBinary();
  const file = path.join(os.tmpdir(), `mesh-check-${crypto.randomBytes(6).toString("hex")}.json`);
  fs.writeFileSync(file, JSON.stringify(cleanConfig(config), null, 2), "utf8");
  try {
    const result = spawnSync(binary, ["check", "-c", file], {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
    });
    return {
      ok: result.status === 0,
      status: result.status,
      output: tail(`${result.stdout || ""}${result.stderr || ""}`, 2000),
    };
  } finally {
    fs.rmSync(file, { force: true });
  }
}

class Engine {
  constructor(options = {}) {
    this.dataDir = options.dataDir || os.tmpdir();
    this.emitLog = options.emitLog || (() => {});
    this.onTraffic = options.onTraffic || (() => {});
    this.onUnexpectedExit = options.onUnexpectedExit || (() => {});
    this.child = null;
    this.runId = 0;
    this.stopping = false;
    this.ready = false;
    this.logBuffer = "";
    this.logLinesSent = 0;
    this.pollTimer = null;
    this.lastTotals = null;
    this.lastPollAt = 0;
    this.apiFailures = 0;
    this.meta = null;
  }

  isRunning() {
    return Boolean(this.child) && this.ready;
  }

  async start(options) {
    const { node, settings, proxyOnly } = options;
    await this.stop();
    const binary = findBinary();
    const config = buildConfig(node, settings, { proxyOnly });
    const check = checkConfig(config, { binary });
    if (!check.ok) {
      throw new Error(`Engine config rejected: ${check.output || `exit ${check.status}`}`);
    }

    fs.mkdirSync(this.dataDir, { recursive: true });
    const configPath = path.join(this.dataDir, "sing-box.json");
    fs.writeFileSync(configPath, JSON.stringify(cleanConfig(config), null, 2), { mode: 0o600 });

    const runId = ++this.runId;
    this.stopping = false;
    this.logBuffer = "";
    this.logLinesSent = 0;
    this.lastTotals = null;
    this.lastPollAt = 0;
    this.apiFailures = 0;

    const child = spawn(binary, ["run", "-c", configPath], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.configPath = configPath;

    let spawnError = null;
    child.on("error", (err) => {
      spawnError = err;
      this.captureOutput(`core failed to launch: ${err.message}\n`);
    });
    child.stdout?.on("data", (chunk) => this.captureOutput(chunk.toString("utf8")));
    child.stderr?.on("data", (chunk) => this.captureOutput(chunk.toString("utf8")));

    const exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });

    let exited = false;
    exitPromise.then(() => { exited = true; });

    const apiUrl = (endpoint) => `http://127.0.0.1:${config.experimental.clash_api.external_controller.split(":")[1]}${endpoint}`;
    const headers = { Authorization: `Bearer ${config.experimental.clash_api.secret}`, "User-Agent": USER_AGENT };
    const deadline = Date.now() + READY_TIMEOUT_MS;
    let ready = false;

    while (Date.now() < deadline && !exited && !spawnError) {
      try {
        const res = await fetch(apiUrl("/version"), {
          headers,
          signal: AbortSignal.timeout(600),
          cache: "no-store",
        });
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        // Core is still booting.
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    if (!ready) {
      await this.stop();
      const detail = tail(this.logBuffer, 350);
      const isTun = !(proxyOnly ?? proxyOnlyMode());
      const permissionError = /permission|operation not permitted|access is denied|administrator|tun\b|eperm/i.test(detail);
      if (isTun && (permissionError || exited)) {
        throw new Error(`Tunnel needs admin rights. Run Mesh VPN as administrator/root, or use proxy-only mode for testing.${detail ? ` (${detail})` : ""}`);
      }
      throw new Error(`Could not start tunnel: ${detail || spawnError?.message || "engine did not become ready in time"}`);
    }

    this.ready = true;
    this.meta = {
      mode: proxyOnly ? "proxy" : "tun",
      clashSecret: config.experimental.clash_api.secret,
      proxyPort: config.inbounds[0]?.listen_port ?? 7890,
      clashPort: Number(config.experimental.clash_api.external_controller.split(":")[1]),
    };
    this.pollTimer = setInterval(() => this.pollTraffic(apiUrl, headers), POLL_INTERVAL_MS);
    this.pollTimer.unref?.();
    this.watchExit(exitPromise, runId);
    return this.meta;
  }

  captureOutput(text) {
    this.logBuffer = tail(this.logBuffer + text, 4000);
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || this.logLinesSent >= 8) continue;
      if (/(error|fatal|warn|permission|denied|failed)/i.test(line)) {
        this.logLinesSent += 1;
        this.emitLog(/(fatal|error|denied|permission)/i.test(line) ? "error" : "warn", redact(line));
      }
    }
  }

  async pollTraffic(apiUrl, headers) {
    if (!this.ready || !this.child) return;
    try {
      const res = await fetch(apiUrl("/connections"), {
        headers,
        signal: AbortSignal.timeout(900),
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`Clash API HTTP ${res.status}`);
      const data = await res.json();
      const up = Number(data.uploadTotal);
      const down = Number(data.downloadTotal);
      if (!Number.isFinite(up) || !Number.isFinite(down)) return;
      this.apiFailures = 0;
      const now = Date.now();
      let deltaUp = 0;
      let deltaDown = 0;
      if (this.lastTotals) {
        deltaUp = Math.max(0, up - this.lastTotals.up);
        deltaDown = Math.max(0, down - this.lastTotals.down);
      }
      const dt = this.lastPollAt ? Math.max(0.05, (now - this.lastPollAt) / 1000) : POLL_INTERVAL_MS / 1000;
      this.lastTotals = { up, down };
      this.lastPollAt = now;
      this.onTraffic({
        upBps: Math.round(deltaUp / dt),
        downBps: Math.round(deltaDown / dt),
        deltaUp,
        deltaDown,
      });
    } catch {
      this.apiFailures += 1;
      if (this.apiFailures >= 4) {
        this.ready = false;
        this.onUnexpectedExit({ message: "Engine stopped responding.", tail: tail(this.logBuffer, 300) });
      }
    }
  }

  async watchExit(exitPromise, runId) {
    const result = await exitPromise;
    if (this.stopping || this.runId !== runId) return;
    this.ready = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    const detail = tail(this.logBuffer, 350);
    const code = result.code === null ? result.signal : `exit ${result.code}`;
    this.onUnexpectedExit({
      message: `Engine stopped unexpectedly (${code}).${detail ? ` ${detail}` : ""}`,
      tail: detail,
    });
  }

  async stop() {
    const child = this.child;
    if (!child) return;
    this.stopping = true;
    this.ready = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    const exited = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("exit", () => resolve());
    });
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    } else {
      try { child.kill("SIGTERM"); } catch { /* already dead */ }
    }
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, STOP_TIMEOUT_MS))]);
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch { /* already dead */ }
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1000))]);
    }
    this.child = null;
    this.stopping = false;
    this.lastTotals = null;
    this.logBuffer = "";
    if (this.configPath) {
      fs.rmSync(this.configPath, { force: true });
      this.configPath = null;
    }
  }
}

module.exports = {
  Engine,
  buildConfig,
  cleanConfig,
  checkConfig,
  findBinary,
  binName,
  READY_TIMEOUT_MS,
  POLL_INTERVAL_MS,
};

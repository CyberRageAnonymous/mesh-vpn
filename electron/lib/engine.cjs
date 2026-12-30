// Starts sing-box 1.14.11 and Aether. One tunnel at a time; traffic totals come
// from sing-box's Clash API.

const { spawn, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { cleanError, tail, ERRORS } = require("./redact.cjs");
const { proxyOnlyMode } = require("./store.cjs");
const {
  aetherDataDir,
  masqueConfigPath,
  buildAetherArgs,
  findAetherBinary,
  findPsiphonBinary,
  usesPsiphon,
  lastConnPath,
  peerStatePath,
  isPeerAddress,
  parseLastPeer,
  readLastPeer,
  readPinnedPeer,
  rememberPinnedPeer,
  parseColo,
  parseAetherExit,
  aetherLogTail,
  DEFAULT_WARP_COUNTRY,
  WARP_COUNTRY_ERROR,
  isWarpCountry,
} = require("./aether.cjs");

const READY_TIMEOUT_MS = 8000;
const WARP_READY_TIMEOUT_MS = 90000;
// Warm connects reuse the saved gateway. A dead pin gives up inside this
// budget so the controller can start a fresh scan without a long stall.
const PEER_READY_TIMEOUT_MS = 6500;
const READY_POLL_MS = 40;
const POLL_INTERVAL_MS = 1000;
const STOP_TIMEOUT_MS = 3000;
const CANCELLED_CODE = "MESH_CANCELLED";

function cancelledError() {
  const err = new Error("Connection cancelled.");
  err.code = CANCELLED_CODE;
  return err;
}
const USER_AGENT = "MeshVPN/0.1.0";
// Cloudflare Workers cannot dial Cloudflare IP ranges. Apps with their own
// DoH/DoT (Chrome Secure DNS, Firefox, Android Private DNS) bypass the port 53
// hijack, so their requests would hang on 1.1.1.1 instead of using our Google
// DoH through the relay. Reject them fast so apps fall back to OS DNS.
// Google DoH (8.8.8.8 / dns.google) works through the relay, so it stays open.
const RELAY_BLOCKED_DOH_SUFFIXES = [
  "cloudflare-dns.com",
  "one.one.one.one",
  "dns.quad9.net",
  "opendns.com",
  "dns.adguard.com",
  "dns.adguard-dns.com",
  "dns.nextdns.io",
  "dns.controld.com",
];
const RELAY_BLOCKED_DOH_IPS = [
  "1.1.1.1/32",
  "1.0.0.1/32",
  "9.9.9.9/32",
  "149.112.112.112/32",
  "208.67.222.222/32",
  "208.67.220.220/32",
  "94.140.14.14/32",
  "94.140.15.15/32",
];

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
  throw new Error(cleanError("Tunnel engine is missing. Reinstall Mesh VPN."));
}

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function tcpReady(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(400);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
  });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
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
}

// sing-box 1.14 wants a domain resolver for the new DNS format. VLESS hostnames
// resolve through local DNS so a relay never tries to reach itself; WARP points
// the proxy outbound at Aether's local SOCKS5 port instead.
function buildConfig(node, settings = {}, options = {}) {
  const proxyOnly = options.proxyOnly ?? proxyOnlyMode();
  const proxyPort = Number(options.proxyPort ?? process.env.MESH_PROXY_PORT ?? 7890);
  const probePort = Number(options.probePort);
  const clashPort = Number(options.clashPort ?? process.env.MESH_CLASH_PORT ?? 9099);
  const clashSecret = options.clashSecret || process.env.MESH_CLASH_SECRET || crypto.randomBytes(16).toString("hex");
  const plainWs = process.env.MESH_WS_SCHEME === "ws" || process.env.MESH_TLS === "0";
  const warp = node.kind === "warp";
  // Cloudflare Workers block outbound TCP to Cloudflare IPs, so a relay can't
  // reach 1.1.1.1 or any Cloudflare-hosted site. Relays always resolve through
  // Google DoH; WARP keeps the user's DNS pick.
  const dohServer = warp && settings.dns !== "google" ? "1.1.1.1" : "8.8.8.8";

  let outbound;
  if (warp) {
    outbound = {
      type: "socks",
      tag: "proxy",
      server: "127.0.0.1",
      server_port: Number(options.aetherPort) || 1080,
      version: "5",
    };
  } else {
    const host = node.host || node.address;
    const sni = node.sni || host;
    const address = String(node.address).replace(/^\[|\]$/g, "");
    outbound = {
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
  }

  const probeReady = Number.isInteger(probePort) && probePort >= 1 && probePort <= 65535;
  const inbounds = proxyOnly
    ? [{ type: "mixed", tag: "mixed-in", listen: "127.0.0.1", listen_port: proxyPort }]
    : [
        {
          type: "tun",
          tag: "tun-in",
          address: "172.19.0.1/30",
          mtu: 1280,
          auto_route: true,
          strict_route: settings.killSwitch !== false,
          stack: "mixed",
        },
      ];
  // Hidden loopback mixed inbound for the trace probe in TUN mode, so ping and
  // exit country are measured through the same route as real traffic.
  if (!proxyOnly && probeReady) {
    inbounds.push({ type: "mixed", tag: "mixed-in", listen: "127.0.0.1", listen_port: probePort });
  }

  const routeRules = [];
  if (warp && !proxyOnly) {
    // Aether and its Psiphon helper need a direct path to Cloudflare.
    // Without this rule their packets hit the TUN and loop right back.
    routeRules.push({
      process_name: [
        "aether",
        "aether.exe",
        "psiphon-tunnel-core",
        "psiphon-tunnel-core.exe",
        "lyrebird",
        "lyrebird.exe",
      ],
      outbound: "direct",
    });
  }
  // LAN DNS (192.168.x.1) is a private IP, so without this rule it escaped
  // direct through the ip_is_private rule and some Google/QUIC sites broke.
  // hijack-dns hands port 53 to the DoH resolver above, which rides the proxy.
  routeRules.push({ action: "hijack-dns", port: 53 });
  if (!warp) {
    // Sniff TLS/HTTP on DoH ports so app DoH requests that already resolved to
    // an IP can still match the hostname reject rule below.
    routeRules.push({ action: "sniff", network: "tcp", port: [443, 853] });
    routeRules.push({
      action: "reject",
      network: "tcp",
      port: [443, 853],
      domain_suffix: RELAY_BLOCKED_DOH_SUFFIXES,
    });
    routeRules.push({
      action: "reject",
      network: "tcp",
      port: [443, 853],
      ip_cidr: RELAY_BLOCKED_DOH_IPS,
    });
  }
  routeRules.push({ ip_is_private: true, outbound: "direct" });
  if (!warp) {
    // The Worker relay is TCP-only, so QUIC/UDP over VLESS just hangs or
    // gets closed. Reject it so apps fall back to TCP right away.
    routeRules.push({ network: "udp", action: "reject" });
  } else {
    // QUIC/HTTP3 over Aether's SOCKS5 UDP path is unreliable for nested
    // tunnels (Google/YouTube and some apps hang or time out). Reject
    // UDP/443 so clients fall back to TCP/TLS over the tunnel instead.
    // DNS is already hijacked above, so this only affects QUIC.
    routeRules.push({ network: "udp", port: 443, action: "reject" });
  }
  // The TUN is IPv4-only. Reject IPv6 literals instead of leaking or
  // blackholing them, and keep DNS to A records only.
  routeRules.push({ ip_version: 6, action: "reject" });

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
      strategy: "ipv4_only",
    },
    inbounds,
    outbounds: [outbound, { type: "direct", tag: "direct" }],
    route: {
      // Keep the core's own outbound sockets off the TUN, otherwise they loop
      // back into it. That was the "connected but dead" bug.
      auto_detect_interface: true,
      ...(warp && !proxyOnly ? { find_process: true } : {}),
      default_domain_resolver: "remote",
      rules: routeRules,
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
    this.onColo = options.onColo || (() => {});
    this.child = null;
    this.aetherChild = null;
    this.runId = 0;
    this.stopping = false;
    this.ready = false;
    this.warp = false;
    this.exitCountry = null;
    this.aetherListening = false;
    this.usedPeer = false;
    this.colo = null;
    this.country = null;
    this.aetherPort = null;
    this.probePort = null;
    this.logBuffer = "";
    this.logLinesSent = 0;
    this.aetherLogBuffer = "";
    this.aetherLineBuffer = "";
    this.aetherLogLinesSent = 0;
    this.exitReportedRunId = 0;
    this.pollTimer = null;
    this.lastTotals = null;
    this.lastPollAt = 0;
    this.apiFailures = 0;
    this.meta = null;
    this._waiters = new Set();
    this.linuxTun = options.linuxTun || require("./linux-tun.cjs");
    this.readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
    this.warpReadyTimeoutMs = options.warpReadyTimeoutMs ?? WARP_READY_TIMEOUT_MS;
    this.peerReadyTimeoutMs = options.peerReadyTimeoutMs ?? PEER_READY_TIMEOUT_MS;
  }

  isRunning() {
    return Boolean(this.child) && this.ready;
  }

  _waitForWake(timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this._waiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      this._waiters.add(finish);
    });
  }

  _wakeWaiters() {
    for (const finish of [...this._waiters]) finish();
  }

  async start(options) {
    const mark = Date.now();
    this.usedPeer = false;
    const signal = options.signal || null;
    const aborted = () => Boolean(signal?.aborted);
    const { node, settings } = options;
    const proxyOnly = options.proxyOnly ?? proxyOnlyMode();
    const warp = node.kind === "warp";
    const exitCountry = warp ? (options.exitCountry ?? settings?.warpCountry ?? DEFAULT_WARP_COUNTRY) : null;
    if (warp && !isWarpCountry(exitCountry)) throw new Error(WARP_COUNTRY_ERROR);
    if (aborted()) throw cancelledError();
    await this.stop();
    if (aborted()) throw cancelledError();
    const onAbort = () => {
      this._wakeWaiters();
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await this._startAttempt(options, {
        mark,
        signal,
        aborted,
        proxyOnly,
        warp,
        exitCountry,
      });
    } finally {
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  async _startAttempt(options, ctx) {
    const { mark, signal, aborted, proxyOnly, warp, exitCountry } = ctx;
    const { node, settings } = options;
    this._timing(`stop ${Date.now() - mark}ms`);
    const isTun = !(proxyOnly ?? proxyOnlyMode());
    const sourceBinary = options._binary || findBinary();
    let binary = sourceBinary;
    let canElevate = false;
    try {
      // The helper knows which platform it's on; a fake one in tests can say yes anywhere.
      canElevate = isTun && !options._elevated && this.linuxTun.canElevate();
    } catch { /* elevation probe is best effort */ }
    if (canElevate) {
      try {
        const prepared = this.linuxTun.preparedBinary(sourceBinary, this.dataDir);
        if (prepared) binary = prepared;
      } catch { /* ignore prepared-binary check errors */ }
    }
    const aetherBinary = warp ? findAetherBinary() : null;
    const psiphonBin = warp && usesPsiphon(exitCountry) ? findPsiphonBinary(aetherBinary) : null;
    // Pin the saved gateway for IR and NAT64 exits only, and only when it was
    // saved for the same country. Helper countries spend most of their time
    // in Psiphon, and a dead pin would stall them.
    const peer =
      warp && options.usePeer !== false && !usesPsiphon(exitCountry)
        ? readPinnedPeer(this.dataDir, exitCountry)
        : null;
    // Both ports come from the OS in parallel; serializing them added a couple
    // of round trips to every connect for no reason.
    const [aetherPort, probePort] = await Promise.all([
      warp ? pickFreePort() : Promise.resolve(null),
      proxyOnly ? Promise.resolve(null) : pickFreePort(),
    ]);
    if (aborted()) throw cancelledError();
    const config = buildConfig(node, settings, { proxyOnly, aetherPort, probePort });
    // I skip sing-box check here. Spawning that extra process adds about a
    // second to every connect and the generated config is covered by tests.

    fs.mkdirSync(this.dataDir, { recursive: true });
    const configPath = path.join(this.dataDir, "sing-box.json");
    fs.writeFileSync(configPath, JSON.stringify(cleanConfig(config), null, 2), { mode: 0o600 });
    this._timing(`config ${Date.now() - mark}ms`);

    const runId = ++this.runId;
    this.stopping = false;
    this.ready = false;
    this.warp = warp;
    this.exitCountry = exitCountry;
    this.aetherListening = false;
    this.colo = null;
    this.country = null;
    this.aetherPort = warp ? aetherPort : null;
    this.logBuffer = "";
    this.logLinesSent = 0;
    this.aetherLogBuffer = "";
    this.aetherLineBuffer = "";
    this.aetherLogLinesSent = 0;
    this.lastTotals = null;
    this.lastPollAt = 0;
    this.apiFailures = 0;

    // Spawn Aether first, then sing-box right away so their boots overlap. An
    // earlier build held sing-box back for a fixed 300ms so Aether could have
    // the machine to itself for its first handshake, but that wait sat in
    // front of the core and never in front of Aether: Aether is spawned first
    // and the readiness gate waits on Aether's own socks line (QUIC handshake
    // plus the exit-loc check), while sing-box answers its Clash API in about
    // 200ms either way. The sleep could only add time.
    let aetherExitPromise = null;
    let aetherExited = false;
    let aetherExitInfo = null;
    let aetherSpawnError = null;
    if (warp) {
      const aetherDir = aetherDataDir(this.dataDir);
      fs.mkdirSync(aetherDir, { recursive: true, mode: 0o700 });
      try { fs.chmodSync(aetherDir, 0o700); } catch { /* Windows ignores this */ }
      const masqueConfig = masqueConfigPath(this.dataDir);
      const aether = spawn(
        aetherBinary,
        buildAetherArgs({ port: aetherPort, configPath: masqueConfig, country: exitCountry, psiphonBin, peer }),
        { cwd: aetherDir, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );
      this.aetherChild = aether;
      // usedPeer stays false until the pinned process actually spawned, so an
      // early config/port failure doesn't trigger a pointless fresh scan.
      aether.once("spawn", () => {
        if (this.aetherChild === aether) this.usedPeer = peer !== null;
      });
      aether.on("error", (err) => {
        aetherSpawnError = err;
        this._wakeWaiters();
        if (this.aetherChild === aether) this.captureAetherOutput(`aether failed to launch: ${err.message}\n`);
      });
      aether.stdout?.on("data", (chunk) => {
        if (this.aetherChild === aether) this.captureAetherOutput(chunk.toString("utf8"));
      });
      aether.stderr?.on("data", (chunk) => {
        if (this.aetherChild === aether) this.captureAetherOutput(chunk.toString("utf8"));
      });
      aetherExitPromise = new Promise((resolve) => {
        aether.once("exit", (code, sig) => resolve({ code, signal: sig }));
      });
      aetherExitPromise.then((result) => {
        aetherExited = true;
        aetherExitInfo = result;
        this._wakeWaiters();
      });
    }

    // An abort here tears the freshly spawned Aether down before the core
    // starts.
    if (aborted()) {
      await this.stop();
      throw cancelledError();
    }

    const child = spawn(binary, ["run", "-c", configPath], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.configPath = configPath;

    let spawnError = null;
    child.on("error", (err) => {
      spawnError = err;
      this._wakeWaiters();
      this.captureOutput(`core failed to launch: ${err.message}\n`);
    });
    child.stdout?.on("data", (chunk) => {
      if (this.child === child) this.captureOutput(chunk.toString("utf8"));
    });
    child.stderr?.on("data", (chunk) => {
      if (this.child === child) this.captureOutput(chunk.toString("utf8"));
    });

    const exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });

    let exited = false;
    let coreExitInfo = null;
    exitPromise.then((result) => {
      exited = true;
      coreExitInfo = result;
      this._wakeWaiters();
    });
    this._timing(`spawned ${Date.now() - mark}ms`);

    const apiUrl = (endpoint) => `http://127.0.0.1:${config.experimental.clash_api.external_controller.split(":")[1]}${endpoint}`;
    const headers = { Authorization: `Bearer ${config.experimental.clash_api.secret}`, "User-Agent": USER_AGENT };
    const deadline = Date.now() + (warp ? (peer ? this.peerReadyTimeoutMs : this.warpReadyTimeoutMs) : this.readyTimeoutMs);
    let coreReady = false;
    let socksReady = !warp;

    while (Date.now() < deadline && !exited && !aetherExited && !spawnError && !aetherSpawnError && !aborted()) {
      if (!coreReady) {
        try {
          const requestSignal = signal
            ? AbortSignal.any([AbortSignal.timeout(400), signal])
            : AbortSignal.timeout(400);
          const res = await fetch(apiUrl("/version"), {
            headers,
            signal: requestSignal,
            cache: "no-store",
          });
          if (res.ok) {
            coreReady = true;
            this._timing(`core ready ${Date.now() - mark}ms`);
          }
        } catch {
          // Core is still booting.
        }
      }
      // Aether binds its SOCKS port early, before the MASQUE tunnel is up, so
      // a TCP connect lies. I wait for its "socks5 server listening" log line
      // instead, which only fires once the exit is ready.
      if (warp && !socksReady) {
        socksReady = this.aetherListening;
        if (socksReady) this._timing(`aether ready ${Date.now() - mark}ms`);
      }
      if (coreReady && socksReady) break;
      if (aborted()) break;
      await this._waitForWake(Math.min(READY_POLL_MS, 400));
    }

    if (aborted()) {
      await this.stop();
      throw cancelledError();
    }

    if (!coreReady || !socksReady) {
      // Snapshot before stop() clears the buffers and kills our children, so our
      // own SIGTERM never looks like Aether dying before ready.
      const coreExited = exited;
      const coreSpawnError = spawnError;
      const coreLogs = this.logBuffer;
      const aetherDied = warp && (aetherExited || Boolean(aetherSpawnError));
      const coreWasReady = coreReady;
      const socksWasReady = socksReady;
      const permissionError = /permission|operation not permitted|access is denied|administrator|requires elevation|TUNSETIFF|eperm/i.test(
        `${coreLogs}\n${coreSpawnError?.message || ""}`,
      );
      await this.stop();

      // Only a pinned Aether failure should trigger the fresh-scan retry.
      const aetherFailed =
        warp && !coreExited && !coreSpawnError && (aetherDied || (coreWasReady && !socksWasReady));
      if (!aetherFailed) this.usedPeer = false;

      if (isTun && permissionError && canElevate) {
        this.emitLog("info", "Tunnel needs admin rights once. Approve the prompt to give the bundled core TUN access.");
        try {
          const prepared = await this.linuxTun.prepareTunBinary({ source: sourceBinary, dataDir: this.dataDir, signal });
          if (aborted()) throw cancelledError();
          if (prepared) return this.start({ ...options, _binary: prepared, _elevated: true });
        } catch (err) {
          if (aborted() || err?.code === CANCELLED_CODE) throw cancelledError();
          if (err?.detail) this.emitLog("warn", tail(err.detail, 400));
          const setupFailure = cleanError(err?.message || err || "setup failed");
          this.emitLog("warn", `TUN permission setup did not finish: ${setupFailure}`);
          this.usedPeer = false;
          throw new Error(ERRORS.admin);
        }
      }

      if (isTun && permissionError) {
        throw new Error(ERRORS.admin);
      }
      if (coreSpawnError) {
        throw new Error(ERRORS.startFailed);
      }
      if (coreExited) {
        throw new Error("Engine stopped before the tunnel was ready.");
      }
      if (warp && aetherDied) {
        throw new Error("WARP engine stopped before the tunnel was ready.");
      }
      if (warp && coreWasReady && !socksWasReady) {
        throw new Error("WARP did not start in time. Try again.");
      }
      throw new Error("Tunnel did not become ready in time.");
    }

    if (aborted()) {
      await this.stop();
      throw cancelledError();
    }
    this.ready = true;
    this._timing(`engine start total ${Date.now() - mark}ms`);
    // Save the working gateway with its country so the next warm connect can
    // pin it, and a different country never reuses it.
    if (warp && !usesPsiphon(exitCountry)) rememberPinnedPeer(this.dataDir, exitCountry, peer);
    const probeInbound = config.inbounds.find((inbound) => inbound.tag === "mixed-in");
    this.probePort = probeInbound?.listen_port ?? null;
    this.meta = {
      mode: proxyOnly ? "proxy" : "tun",
      clashSecret: config.experimental.clash_api.secret,
      proxyPort: config.inbounds[0]?.listen_port ?? 7890,
      probePort: this.probePort,
      clashPort: Number(config.experimental.clash_api.external_controller.split(":")[1]),
    };
    this.pollTimer = setInterval(() => this.pollTraffic(apiUrl, headers), POLL_INTERVAL_MS);
    this.pollTimer.unref?.();
    this.watchExit(exitPromise, runId);
    if (warp) {
      this.watchAetherExit(aetherExitPromise, runId);
      if (this.colo || this.country) this.onColo(this.colo, this.country);
    }
    return this.meta;
  }

  // Connect phase timings. Off unless MESH_CONNECT_DEBUG=1, so the log tab
  // stays quiet for everyone else.
  _timing(message) {
    if (process.env.MESH_CONNECT_DEBUG !== "1") return;
    this.emitLog("info", `[timing] ${message}`);
  }

  captureOutput(text) {
    this.logBuffer = tail(this.logBuffer + text, 4000);
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || this.logLinesSent >= 8) continue;
      if (/(error|fatal|warn|permission|denied|failed)/i.test(line)) {
        this.logLinesSent += 1;
        this.emitLog(/(fatal|error|denied|permission)/i.test(line) ? "error" : "warn", tail(line, 350));
      }
    }
  }

  captureAetherOutput(text) {
    const combined = this.aetherLineBuffer + text;
    const parts = combined.split(/\r?\n/);
    this.aetherLineBuffer = parts.pop() || "";
    for (const rawLine of parts) {
      const line = rawLine.trim();
      if (!line) continue;
      this.aetherLogBuffer = aetherLogTail(`${this.aetherLogBuffer}\n${line}`, 4000);
      if (/socks5 server listening/i.test(line)) {
        this.aetherListening = true;
        this._wakeWaiters();
      }
      const exit = parseAetherExit(line);
      // Drop exit log lines for a rejected country.
      const wrongCountry = Boolean(exit?.country && this.exitCountry && exit.country !== this.exitCountry);
      if (exit && !this.stopping && !wrongCountry) {
        const coloChanged = Boolean(exit.colo) && exit.colo !== this.colo;
        const countryChanged = Boolean(exit.country) && exit.country !== this.country;
        if (coloChanged) this.colo = exit.colo;
        if (countryChanged) this.country = exit.country;
        if ((coloChanged || countryChanged) && (exit.colo || exit.country)) {
          this.onColo(this.colo, this.country);
        }
      }
      if (this.aetherLogLinesSent >= 8) continue;
      if (/(error|fatal|warn|permission|denied|failed)/i.test(line)) {
        this.aetherLogLinesSent += 1;
        this.emitLog(/(fatal|error|denied|permission)/i.test(line) ? "error" : "warn", aetherLogTail(line, 350));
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
        const detail = aetherLogTail(`${this.logBuffer}\n${this.aetherLogBuffer}`, 300);
        void this._unexpectedExit(this.runId, "Engine stopped responding.", detail);
      }
    }
  }

  // One drop event per run, whether sing-box or Aether dies first.
  async _unexpectedExit(runId, message, detail) {
    if (this.stopping || this.runId !== runId || this.exitReportedRunId === runId) return;
    this.exitReportedRunId = runId;
    this.ready = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    try { await this.stop(); } catch { /* ignore stop errors */ }
    this.onUnexpectedExit({ message, tail: detail });
  }

  async watchExit(exitPromise, runId) {
    await exitPromise;
    if (this.stopping || this.runId !== runId || this.exitReportedRunId === runId) return;
    const detail = aetherLogTail(`${this.logBuffer}\n${this.aetherLogBuffer}`, 350);
    await this._unexpectedExit(runId, "Engine stopped unexpectedly.", detail);
  }

  async watchAetherExit(exitPromise, runId) {
    await exitPromise;
    if (this.stopping || this.runId !== runId || this.exitReportedRunId === runId) return;
    const detail = aetherLogTail(this.aetherLogBuffer, 350);
    await this._unexpectedExit(runId, "WARP engine stopped unexpectedly.", detail);
  }

  async stop() {
    const child = this.child;
    const aetherChild = this.aetherChild;
    this.stopping = true;
    // Invalidate watchers for this run so an intentional stop never looks like
    // an unexpected exit after stopping flips back to false.
    this.runId += 1;
    this._wakeWaiters();
    this.ready = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (child || aetherChild) {
      await Promise.all([stopChild(child), stopChild(aetherChild)]);
    }
    this.child = null;
    this.aetherChild = null;
    this.stopping = false;
    this.lastTotals = null;
    this.logBuffer = "";
    this.aetherLogBuffer = "";
    this.aetherLineBuffer = "";
    this.exitCountry = null;
    this.aetherListening = false;
    this.colo = null;
    this.country = null;
    this.aetherPort = null;
    this.probePort = null;
    // Only remove the generated sing-box config. The warp-masque*.toml files
    // stay so Aether keeps its identities and cached gateway.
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
  pickFreePort,
  tcpReady,
  READY_TIMEOUT_MS,
  WARP_READY_TIMEOUT_MS,
  PEER_READY_TIMEOUT_MS,
  POLL_INTERVAL_MS,
  findAetherBinary,
  buildAetherArgs,
  parseColo,
  parseAetherExit,
  aetherDataDir,
  masqueConfigPath,
  lastConnPath,
  peerStatePath,
  isPeerAddress,
  parseLastPeer,
  readLastPeer,
  readPinnedPeer,
  rememberPinnedPeer,
  aetherLogTail,
};

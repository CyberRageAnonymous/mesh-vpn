// Controller: wires the store, relays, health tester and engine together. All
// RPCs from the UI land here.

const { Engine } = require("./engine.cjs");
const nodesLib = require("./nodes.cjs");
const tester = require("./tester.cjs");
const { redact, cleanError, classifyError, ERRORS } = require("./redact.cjs");
const { socksProbe } = require("./probe.cjs");
const { proxyOnlyMode, BUILTIN_WARP_NODE } = require("./store.cjs");
const {
  DEFAULT_WARP_COUNTRY,
  WARP_COUNTRY_ERROR,
  isWarpCountry,
  forgetPinnedPeer,
} = require("./aether.cjs");

const BOOLEAN_SETTINGS = ["autoConnect", "smartRoute", "autoFailover", "killSwitch"];
// Retry cadence while the tunnel warms up: the first attempt usually lands on
// a ready tunnel, so the delay only matters when something is still settling.
const DEFAULT_VERIFY_DELAY_MS = 180;
// A hung probe should hand the next attempt the wheel quickly; later attempts
// get a longer leash because the tunnel may still be coming up.
const DEFAULT_VERIFY_TIMEOUTS = [3000, 4500, 6000];
// Health checked this recently is good enough to pick a relay from on connect,
// so a quick disconnect/reconnect does not pay for a full re-test.
const DEFAULT_HEALTH_FRESH_MS = 15000;

function normalizeVerifyTimeouts(value) {
  if (!Array.isArray(value)) return DEFAULT_VERIFY_TIMEOUTS;
  const timeouts = value.map(Number).filter((entry) => Number.isFinite(entry) && entry > 0);
  return timeouts.length ? timeouts : DEFAULT_VERIFY_TIMEOUTS;
}
const THEMES = ["system", "dark", "light"];
const STYLES = ["lite", "glass"];
const DNS_CHOICES = ["cloudflare", "google"];

function subscriptionTitle(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, "");
    return `${host} subscription`;
  } catch {
    return "Subscription";
  }
}

function countOnline(health, nodes) {
  return nodes.filter((node) => health?.[node.id]?.status === "online").length;
}

class MeshController {
  constructor(options = {}) {
    if (!options.store) throw new Error("MeshController needs a store.");
    this.store = options.store;
    this.store.load();

    this.proxyOnly = options.proxyOnly ?? proxyOnlyMode();
    this.emit = options.emit || (() => {});
    this.fetchSubscription = options.fetchSubscription || nodesLib.fetchSubscription;
    this.probeNode = options.probeNode || tester.probeNode;
    this.testNodesFn = options.testNodes || tester.testNodes;
    this.socksProbe = options.socksProbe || socksProbe;
    this.clipboard = options.clipboard || null;
    this.openExternalFn = options.openExternal || null;
    this.onThemeChange = options.onThemeChange || (() => {});
    this.now = options.now || (() => Date.now());
    this.monitorMs = options.monitorMs ?? Number(process.env.MESH_MONITOR_MS || 30000);
    this.failoverWindowMs = options.failoverWindowMs ?? 60000;
    this.failoverMax = options.failoverMax ?? 3;
    this.verifyAttempts = options.verifyAttempts ?? 3;
    this.verifyDelayMs = options.verifyDelayMs ?? DEFAULT_VERIFY_DELAY_MS;
    this.verifyTimeouts = normalizeVerifyTimeouts(options.verifyTimeouts);
    this.healthFreshMs = options.healthFreshMs ?? DEFAULT_HEALTH_FRESH_MS;
    this.probeFailureLimit = options.probeFailureLimit ?? 3;
    this.tunnelProbeFailures = 0;

    this.transition = null;
    this.disconnectPromise = null;
    this.attempts = new Set();
    this.testingPromise = null;
    this.failoverPromise = null;
    this.monitorTimer = null;
    this.monitoring = false;
    this.monitorEpoch = 0;
    this.connectionEpoch = 0;
    this.failoverTimes = [];
    this.engineReady = false;

    const engineOptions = {
      dataDir: this.store.dataDir,
      emitLog: (level, message) => {
        this._log(level, message);
        this._commit();
      },
      onTraffic: (traffic) => this._handleTraffic(traffic),
      onUnexpectedExit: (info) => this._handleEngineExit(info),
      onColo: (colo, country) => this._handleColo(colo, country),
    };
    this.engine = options.engine || new Engine(engineOptions);
    if (options.engine) {
      // Fake engines in tests get the same callbacks as the real one.
      this.engine.emitLog = engineOptions.emitLog;
      this.engine.onTraffic = engineOptions.onTraffic;
      this.engine.onUnexpectedExit = engineOptions.onUnexpectedExit;
      this.engine.onColo = engineOptions.onColo;
    }

    this._normalizeLoadedState();
    // Keep the running build visible in the log tab so a stale packaged build
    // is obvious when comparing reports.
    this._log("info", `Mesh VPN ${this.store.state.version} (${this.store.state.platform}) started.`);
  }

  _normalizeLoadedState() {
    const state = this.store.state;
    state.version = this.store.version || state.version || "0.1.0";
    state.platform = this.store.platform || state.platform;
    state.status = "disconnected";
    if (!isWarpCountry(state.settings?.warpCountry)) {
      state.settings = { ...state.settings, warpCountry: DEFAULT_WARP_COUNTRY };
    }
    state.traffic = {
      ...state.traffic,
      status: "disconnected",
      activeNodeId: null,
      connectedAt: null,
      upBps: 0,
      downBps: 0,
      sessionUp: 0,
      sessionDown: 0,
      error: null,
      colo: null,
      pingMs: null,
      country: null,
    };
    state.engine = {
      mode: this.proxyOnly ? "proxy" : "tun",
      ready: false,
      note: this._defaultEngineNote(),
    };
    for (const [id, health] of Object.entries(state.health)) {
      if (!health || health.status === "checking") {
        state.health[id] = {
          nodeId: id,
          status: "unknown",
          latencyMs: null,
          colo: null,
          lastChecked: health?.lastChecked ?? null,
          error: null,
        };
      }
    }
  }

  // ---- helpers -----------------------------------------------------------

  snapshot() {
    const state = this.store.state;
    state.status = state.traffic.status;
    state.engine.ready = this.engineReady;
    return JSON.parse(JSON.stringify(state));
  }

  _emitState() {
    try {
      this.emit({ type: "state", state: this.snapshot() });
    } catch {
      // Don't let a closing window break tunnel cleanup.
    }
  }

  _pushToast(message, tone = "info") {
    try {
      this.emit({ type: "toast", message: cleanError(message, 160), tone });
    } catch {
      // Ignore closed windows.
    }
  }

  _newAttempt() {
    const attempt = { controller: new AbortController(), cancelled: false };
    this.attempts.add(attempt);
    return attempt;
  }

  _releaseAttempt(attempt) {
    this.attempts.delete(attempt);
  }

  _isCancelled(attempt) {
    return Boolean(attempt?.cancelled || attempt?.controller?.signal?.aborted);
  }

  _abortAttempts() {
    for (const attempt of this.attempts) {
      attempt.cancelled = true;
      try {
        attempt.controller.abort();
      } catch {
        // Already aborted.
      }
    }
  }

  _publicError(err, warp = false) {
    const raw = err?.message || err || ERRORS.startFailed;
    return cleanError(classifyError(raw, { warp }), 160);
  }

  _raceAbort(promise, attempt) {
    const signal = attempt?.controller?.signal;
    if (signal?.aborted) return Promise.resolve({ aborted: true });
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve({ aborted: true });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      Promise.resolve(promise).then(
        (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve({ aborted: false, value });
        },
        (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  _sleepAbortable(ms, signal) {
    if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  _commit() {
    const state = this.store.state;
    state.status = state.traffic.status;
    state.engine.ready = this.engineReady;
    this.store.scheduleSave();
    this._emitState();
  }

  _persistNow() {
    try {
      this.store.save();
    } catch {
      // Disk errors should not take the tunnel down.
    }
  }

  _log(level, message) {
    this.store.addLog(level, redact(message));
  }

  // Connect phase timings. Off unless MESH_CONNECT_DEBUG=1, so the log tab
  // stays quiet for everyone else.
  _debugTiming(message) {
    if (process.env.MESH_CONNECT_DEBUG !== "1") return;
    this._log("info", message);
  }

  _findNode(nodeId) {
    return this.store.state.nodes.find((node) => node.id === nodeId) || null;
  }

  _warpNode() {
    return this.store.state.nodes.find((node) => node.kind === "warp") || null;
  }

  _relayNodes() {
    return this.store.state.nodes.filter((node) => node.kind !== "warp");
  }

  _defaultEngineNote() {
    return this.proxyOnly ? "Local proxy mode (MESH_PROXY_ONLY)" : null;
  }

  _liveNodeId() {
    return this.store.state.traffic.activeNodeId;
  }

  _isBusy() {
    const status = this.store.state.status;
    return status === "connecting" || status === "disconnecting";
  }

  _ensureHealth(nodeId) {
    const state = this.store.state;
    if (!state.health[nodeId]) {
      state.health[nodeId] = {
        nodeId,
        status: "unknown",
        latencyMs: null,
        colo: null,
        lastChecked: null,
        error: null,
      };
    }
    return state.health[nodeId];
  }

  _fastestOnline(excludeId = null) {
    const state = this.store.state;
    const candidates = this._relayNodes()
      .filter((node) => node.id !== excludeId)
      .map((node) => ({ node, health: state.health[node.id] }))
      .filter((entry) => entry.health && entry.health.status === "online" && Number.isFinite(entry.health.latencyMs))
      .sort((a, b) => a.health.latencyMs - b.health.latencyMs || a.node.createdAt - b.node.createdAt);
    return candidates[0]?.node ?? null;
  }

  // A relay checked moments ago is still a valid answer for picking a target;
  // anything older gets re-tested as before.
  _healthFresh(nodeId, freshMs) {
    if (!Number.isFinite(freshMs) || freshMs <= 0) return false;
    const health = this.store.state.health[nodeId];
    if (!health || health.status === "checking") return false;
    const checked = health.lastChecked;
    if (!Number.isFinite(checked)) return false;
    return this.now() - checked < freshMs;
  }

  _stopMonitor() {
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
    // Bump the epoch so a tick already awaiting a probe can never write
    // state, fail over or restart the tunnel after a stop/disconnect.
    this.monitorEpoch += 1;
    this.monitoring = false;
  }

  _startMonitor() {
    this._stopMonitor();
    if (!Number.isFinite(this.monitorMs) || this.monitorMs <= 0) return;
    this.monitorTimer = setInterval(() => {
      void this._monitorTick().catch(() => {});
    }, this.monitorMs);
    this.monitorTimer.unref?.();
  }

  async _safeStopEngine() {
    this._stopMonitor();
    try {
      await this.engine.stop();
    } catch {
      // Core may already be gone.
    }
    this.engineReady = false;
    this.store.state.engine.ready = false;
  }

  // ---- RPC ---------------------------------------------------------------

  async handle(method, params = {}) {
    const safeParams = params && typeof params === "object" ? params : {};
    switch (method) {
      case "getState":
        return this.snapshot();
      case "connect":
        return this.connect(safeParams);
      case "disconnect":
        return this.disconnect();
      case "selectNode":
        return this.selectNode(safeParams);
      case "updateSettings":
        return this.updateSettings(safeParams);
      case "addNodes":
        return this.addNodes(safeParams);
      case "removeNode":
        return this.removeNode(safeParams);
      case "testNodes":
        return this.testNodes();
      case "refreshSubscriptions":
        return this.refreshSubscriptions();
      case "resetTraffic":
        return this.resetTraffic();
      case "clearLogs":
        return this.clearLogs();
      case "copyText":
        return this.copyText(safeParams);
      case "openExternal":
        return this.openExternal(safeParams);
      default:
        throw new Error(`Unknown method: ${String(method)}`);
    }
  }

  async updateSettings(params = {}) {
    const patch = params.patch && typeof params.patch === "object" ? params.patch : {};
    const state = this.store.state;
    const previous = { ...state.settings };
    const next = { ...state.settings };

    if ("theme" in patch) {
      if (!THEMES.includes(patch.theme)) throw new Error("Theme must be system, dark or light.");
      next.theme = patch.theme;
    }
    if ("style" in patch) {
      if (!STYLES.includes(patch.style)) throw new Error("Style must be lite or glass.");
      next.style = patch.style;
    }
    if ("dns" in patch) {
      if (!DNS_CHOICES.includes(patch.dns)) throw new Error("DNS must be cloudflare or google.");
      next.dns = patch.dns;
    }
    if ("warpCountry" in patch) {
      if (!isWarpCountry(patch.warpCountry)) throw new Error(WARP_COUNTRY_ERROR);
      next.warpCountry = patch.warpCountry;
    }
    for (const key of BOOLEAN_SETTINGS) {
      if (!(key in patch)) continue;
      if (typeof patch[key] !== "boolean") throw new Error(`${key} must be true or false.`);
      next[key] = patch[key];
    }
    state.settings = next;
    if (next.theme !== previous.theme) {
      try {
        this.onThemeChange(next.theme);
      } catch {
        // Theme is cosmetic; never block the setting.
      }
    }
    if (next.killSwitch !== previous.killSwitch && state.status === "connected") {
      this._log("info", "Kill switch changes take effect the next time you connect.");
    }
    if (next.warpCountry !== previous.warpCountry) {
      this._log("info", `Aether WARP exit country set to ${next.warpCountry}.`);
      const live = this._findNode(this._liveNodeId());
      if (state.status === "connected" && this.engineReady && live?.kind === "warp") {
        this._commit();
        if (this.failoverPromise) await this.failoverPromise.catch(() => {});
        // A disconnect can land while we wait for a failover scan; never start
        // a new engine behind its back.
        if (this.disconnectPromise) return this.snapshot();
        const warp = this._warpNode();
        if (warp && this.store.state.status === "connected" && this.engineReady) {
          await this._startEngineFor(warp, { resetFailover: true });
        }
        return this.snapshot();
      }
    }
    this._commit();
    return this.snapshot();
  }

  async addNodes(params = {}) {
    let kind = params.kind;
    let value = typeof params.value === "string" ? params.value.trim() : "";
    if (kind === "auto") {
      if (/^vless:\/\//i.test(value)) kind = "link";
      else if (/^https?:\/\//i.test(value)) kind = "subscription";
      else throw new Error("Expected a vless:// link or an http(s) subscription URL.");
    }
    if (kind === "link") {
      const node = nodesLib.parseVlessLink(value, { source: "manual", createdAt: this.now() });
      return this._insertNode(node);
    }
    if (kind === "manual") {
      const node = nodesLib.manualToNode(params.manual);
      node.createdAt = node.createdAt || this.now();
      return this._insertNode(node);
    }
    if (kind === "subscription") {
      return this._addSubscription(value, params.name);
    }
    throw new Error("Unknown relay import kind.");
  }

  _insertNode(node) {
    const state = this.store.state;
    if (state.nodes.some((existing) => existing.id === node.id)) {
      throw new Error("That relay is already in your Mesh.");
    }
    state.nodes.push(node);
    this._ensureHealth(node.id);
    if (!state.activeNodeId || !this._findNode(state.activeNodeId)) {
      state.activeNodeId = node.id;
    }
    this._log("info", `Added relay ${node.name}.`);
    this._commit();
    return this.snapshot();
  }

  async _addSubscription(url, name) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("Enter a valid subscription URL, starting with https://.");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("Subscriptions need an http:// or https:// URL.");
    }
    const state = this.store.state;
    const subId = nodesLib.subscriptionIdFor(url);
    const existing = state.subscriptions.find((sub) => sub.id === subId) || null;
    try {
      const decoded = await this.fetchSubscription(url);
      // Updates subs, nodes and health in place. Manual and builtin relays stay
      // put; only this subscription's nodes change.
      const { sub, fresh } = nodesLib.mergeSubscription(this.store, url, decoded.nodes, name);
      for (const node of fresh) this._ensureHealth(node.id);
      sub.error = null;
      this._log(
        "info",
        `Imported ${fresh.length} relay${fresh.length === 1 ? "" : "s"} from ${sub.name}.` +
          (decoded.skipped ? ` Skipped ${decoded.skipped} unsupported line${decoded.skipped === 1 ? "" : "s"}.` : ""),
      );
      this._commit();
      return this.snapshot();
    } catch (err) {
      const message = cleanError(err?.message || "Subscription failed.", 160);
      let sub = existing;
      if (!sub) {
        sub = {
          id: subId,
          name: String(name || "").trim() || subscriptionTitle(url),
          url,
          lastUpdated: null,
          error: message,
        };
        state.subscriptions.push(sub);
      } else {
        sub.error = message;
        if (String(name || "").trim()) sub.name = String(name).trim();
      }
      this._log("warn", `Subscription ${sub.name} failed: ${message}`);
      this._persistNow();
      this._commit();
      throw new Error(message);
    }
  }

  async refreshSubscriptions() {
    const state = this.store.state;
    if (state.subscriptions.length === 0) return this.snapshot();
    for (const sub of [...state.subscriptions]) {
      try {
        const decoded = await this.fetchSubscription(sub.url);
        const { fresh } = nodesLib.mergeSubscription(this.store, sub.url, decoded.nodes, sub.name);
        for (const node of fresh) this._ensureHealth(node.id);
        sub.error = null;
        this._log("info", `Refreshed ${sub.name} (${fresh.length} relay${fresh.length === 1 ? "" : "s"}).`);
      } catch (err) {
        // Keep the previous relays from this subscription when refresh fails.
        sub.error = cleanError(err?.message || "Subscription failed.", 160);
        this._log("warn", `Subscription ${sub.name} failed: ${sub.error}`);
      }
    }
    this._persistNow();
    this._commit();
    return this.snapshot();
  }

  async removeNode(params = {}) {
    const nodeId = typeof params.nodeId === "string" ? params.nodeId : "";
    const node = this._findNode(nodeId);
    if (!node) throw new Error("Relay not found.");
    if (node.kind === "warp" || node.id === BUILTIN_WARP_NODE.id) {
      throw new Error("Aether WARP is built in and cannot be removed.");
    }
    const state = this.store.state;
    const removingLive =
      this._liveNodeId() === nodeId ||
      (state.activeNodeId === nodeId && (state.status === "connected" || state.status === "connecting" || state.status === "error"));

    if (removingLive && (state.status === "connected" || state.status === "connecting" || this.engineReady)) {
      await this.disconnect();
    }

    state.nodes = state.nodes.filter((item) => item.id !== nodeId);
    delete state.health[nodeId];
    if (state.activeNodeId === nodeId) {
      state.activeNodeId = state.nodes[0]?.id ?? null;
    }
    if (state.traffic.activeNodeId === nodeId) {
      state.traffic.activeNodeId = null;
      state.traffic.colo = null;
      state.traffic.pingMs = null;
      state.traffic.country = null;
      if (state.status === "connected") {
        state.status = "disconnected";
        state.traffic.status = "disconnected";
      }
    }
    this._log("info", `Removed relay ${node.name}.`);
    this._commit();
    return this.snapshot();
  }

  async selectNode(params = {}) {
    const nodeId = typeof params.nodeId === "string" ? params.nodeId : "";
    const node = this._findNode(nodeId);
    if (!node) throw new Error("Relay not found.");
    if (this.transition) await this.transition.catch(() => {});
    if (this.disconnectPromise) await this.disconnectPromise.catch(() => {});
    if (this.failoverPromise) await this.failoverPromise.catch(() => {});

    const state = this.store.state;
    const wasSmart = state.settings.smartRoute;
    state.settings.smartRoute = false;
    const alreadySelected = state.activeNodeId === nodeId;

    if (alreadySelected) {
      if (wasSmart) this._commit();
      return this.snapshot();
    }
    state.activeNodeId = nodeId;

    if (state.status === "connected" && this.engineReady && this._liveNodeId() !== nodeId) {
      state.settings.smartRoute = false;
      this._log("info", `Switching to ${node.name}.`);
      await this._startEngineFor(node, { resetFailover: true });
      return this.snapshot();
    }

    this._commit();
    return this.snapshot();
  }

  async _testAll(options = {}) {
    if (this.testingPromise) return this.testingPromise;
    const all = this._relayNodes();
    if (all.length === 0) return {};
    // Connect picks from health it can trust: nodes checked within freshMs are
    // reused as they are, and only the stale ones go back on the wire. Failover
    // and the Test button pass no freshMs, so they always test everything.
    const freshMs = options.freshMs;
    const nodes = Number.isFinite(freshMs) && freshMs > 0
      ? all.filter((node) => !this._healthFresh(node.id, freshMs))
      : all;
    if (nodes.length === 0) return {};
    const state = this.store.state;
    for (const node of nodes) {
      const previous = state.health[node.id];
      state.health[node.id] = {
        nodeId: node.id,
        status: "checking",
        latencyMs: null,
        colo: null,
        lastChecked: previous?.lastChecked ?? null,
        error: null,
      };
    }
    this._commit();

    const run = (async () => {
      let results = {};
      try {
        results =
          (await this.testNodesFn(nodes, {
            onResult: (health) => {
              if (!health || !health.nodeId) return;
              state.health[health.nodeId] = health;
              if (state.health[health.nodeId].status === "online") {
                const current = state.traffic.activeNodeId;
                if (current && health.nodeId === current) {
                  if (Number.isFinite(health.latencyMs)) state.traffic.pingMs = health.latencyMs;
                  state.traffic.colo = health.colo ?? state.traffic.colo;
                }
              }
              this._commit();
            },
          })) || {};
      } finally {
        for (const [id, health] of Object.entries(results)) {
          state.health[id] = health;
        }
        for (const node of nodes) {
          const health = state.health[node.id];
          if (!health || health.status === "checking") {
            state.health[node.id] = {
              nodeId: node.id,
              status: "offline",
              latencyMs: null,
              colo: null,
              lastChecked: this.now(),
              error: "No result from health check.",
            };
          }
        }
        this._commit();
      }
      return results;
    })();

    this.testingPromise = run.finally(() => {
      this.testingPromise = null;
    });
    return this.testingPromise;
  }

  async testNodes() {
    const nodes = this._relayNodes();
    if (nodes.length === 0) return this.snapshot();
    await this._testAll();
    const online = countOnline(this.store.state.health, nodes);
    this._log("info", `Tested ${nodes.length} relay${nodes.length === 1 ? "" : "s"}: ${online} online.`);
    this._commit();
    return this.snapshot();
  }

  connect(params = {}) {
    if (this.transition) {
      return this.transition.then(
        () => this.snapshot(),
        () => this.snapshot(),
      );
    }
    if (this.disconnectPromise) {
      return this.disconnectPromise.then(
        () => this.snapshot(),
        () => this.snapshot(),
      );
    }
    const attempt = this._newAttempt();
    const run = this._doConnect(params, attempt).finally(() => {
      this._releaseAttempt(attempt);
      if (this.transition === run) this.transition = null;
    });
    this.transition = run;
    return run;
  }

  async _doConnect(params = {}, attempt = null) {
    if (this.failoverPromise) {
      if (attempt) await this._raceAbort(this.failoverPromise.catch(() => {}), attempt);
      else await this.failoverPromise.catch(() => {});
    }
    if (this._isCancelled(attempt)) return this.snapshot();
    const state = this.store.state;
    if (state.nodes.length === 0) throw new Error("Add a relay first.");

    const requestedId = typeof params.nodeId === "string" && params.nodeId.trim() ? params.nodeId.trim() : null;
    let target = null;

    if (requestedId) {
      target = this._findNode(requestedId);
      if (!target) throw new Error("That relay is not in your Mesh.");
      state.activeNodeId = target.id;
      state.settings.smartRoute = false;
    } else {
      const current = state.settings.smartRoute ? null : this._findNode(state.activeNodeId);
      if (state.settings.smartRoute || !current) {
        // No relays means WARP straight away, no probe spam.
        if (this._relayNodes().length > 0) {
          const raced = attempt
            ? await this._raceAbort(this._testAll({ freshMs: this.healthFreshMs }), attempt)
            : { aborted: false, value: await this._testAll({ freshMs: this.healthFreshMs }) };
          if (raced.aborted || this._isCancelled(attempt)) return this.snapshot();
          target = this._fastestOnline();
        }
        target = target || this._warpNode();
        if (!target) throw new Error("No live relays. Try testing again.");
        state.activeNodeId = target.id;
      } else {
        target = current;
      }
    }

    if (this._isCancelled(attempt)) return this.snapshot();
    if (state.status === "connected" && this.engineReady && this._liveNodeId() === target.id) {
      return this.snapshot();
    }

    this.failoverTimes = [];
    await this._startEngineFor(target, { resetFailover: true, attempt });
    return this.snapshot();
  }

  async _verifyTunnel(expectedCountry = null, attempt = null, options = {}) {
    const relay = Boolean(options.relay);
    let mismatchSeen = false;
    let actualCountry = null;
    const signal = attempt?.controller?.signal || null;
    for (let i = 0; i < this.verifyAttempts; i += 1) {
      if (this._isCancelled(attempt)) break;
      const timeoutMs = this.verifyTimeouts[Math.min(i, this.verifyTimeouts.length - 1)];
      const stages = process.env.MESH_CONNECT_DEBUG === "1";
      try {
        const probePromise = this.socksProbe(this.engine.probePort, {
          timeoutMs,
          stages,
          ...(relay ? { mode: "connectivity" } : {}),
        });
        let probe;
        if (attempt) {
          const raced = await this._raceAbort(probePromise, attempt);
          if (raced.aborted) break;
          probe = raced.value;
        } else {
          probe = await probePromise;
        }
        if (probe) {
          if (stages && probe.stages) {
            this._debugTiming(`probe stages ${JSON.stringify(probe.stages)}`);
          }
          if (relay || !expectedCountry || probe.country === expectedCountry) {
            return { probe, mismatchSeen: false, country: null };
          }
          // Wrong-country exit doesn't count as a working WARP tunnel for this pick.
          // Keep trying.
          mismatchSeen = true;
          actualCountry = probe.country || actualCountry;
        }
      } catch {
        // Tunnel is still settling; try again.
      }
      if (this._isCancelled(attempt)) break;
      if (this.verifyDelayMs > 0 && i < this.verifyAttempts - 1) {
        if (signal) await this._sleepAbortable(this.verifyDelayMs, signal);
        else await new Promise((resolve) => setTimeout(resolve, this.verifyDelayMs));
      }
    }
    return { probe: null, mismatchSeen, country: actualCountry };
  }

  async _startEngineFor(node, options = {}) {
    const state = this.store.state;
    const attempt = options.attempt || this._newAttempt();
    const ownsAttempt = !options.attempt;
    if (this._isCancelled(attempt)) {
      if (ownsAttempt) this._releaseAttempt(attempt);
      return this.snapshot();
    }
    this.connectionEpoch += 1;
    const expectedCountry = node.kind === "warp" ? state.settings.warpCountry : null;
    this._stopMonitor();
    this.tunnelProbeFailures = 0;
    state.activeNodeId = node.id;
    state.status = "connecting";
    state.traffic.status = "connecting";
    state.traffic.activeNodeId = null;
    state.traffic.connectedAt = null;
    state.traffic.upBps = 0;
    state.traffic.downBps = 0;
    state.traffic.sessionUp = 0;
    state.traffic.sessionDown = 0;
    state.traffic.error = null;
    state.traffic.colo = null;
    state.traffic.pingMs = null;
    state.traffic.country = null;
    this.engineReady = false;
    state.engine.ready = false;

    this._log("info", `Connecting to ${node.name}...`);
    this._commit();

    const startedAt = Date.now();
    const signal = attempt.controller.signal;
    let meta;
    let startError = null;
    try {
      try {
        meta = await this.engine.start({
          node,
          settings: { ...state.settings },
          exitCountry: expectedCountry,
          proxyOnly: this.proxyOnly,
          signal,
        });
        this._debugTiming(`${node.name}: engine start ${Date.now() - startedAt}ms`);
      } catch (err) {
        if (this._isCancelled(attempt) || err?.code === "MESH_CANCELLED") {
          await this._safeStopEngine();
          return this.snapshot();
        }
        startError = err;
        if (this.engine.usedPeer) {
          // The saved gateway is dead or rejected us. Drop the pin and scan again.
          const firstMessage = redact(err?.message || "The saved WARP gateway did not start.");
          this._log("warn", "Saved WARP gateway did not answer, scanning fresh.");
          this._log("warn", firstMessage);
          forgetPinnedPeer(this.store.dataDir);
          const retryAt = Date.now();
          try {
            meta = await this.engine.start({
              node,
              settings: { ...state.settings },
              exitCountry: expectedCountry,
              proxyOnly: this.proxyOnly,
              usePeer: false,
              signal,
            });
            startError = null;
            this._debugTiming(`${node.name}: engine start (fresh scan) ${Date.now() - retryAt}ms`);
          } catch (retryErr) {
            if (this._isCancelled(attempt) || retryErr?.code === "MESH_CANCELLED") {
              await this._safeStopEngine();
              return this.snapshot();
            }
            this._log("warn", redact(retryErr?.message || "Could not start the tunnel."));
            startError = retryErr;
          }
        }
      }
      if (this._isCancelled(attempt)) {
        await this._safeStopEngine();
        return this.snapshot();
      }
      if (!meta) {
        await this._safeStopEngine();
        const message = this._publicError(startError, node.kind === "warp");
        state.status = "error";
        state.traffic.status = "error";
        state.traffic.activeNodeId = null;
        state.traffic.connectedAt = null;
        state.traffic.upBps = 0;
        state.traffic.downBps = 0;
        state.traffic.error = message;
        state.traffic.colo = null;
        state.traffic.pingMs = null;
        state.traffic.country = null;
        state.engine.ready = false;
        state.engine.note = this._defaultEngineNote();
        this._log("error", `Could not connect to ${node.name}: ${message}`);
        this._commit();
        this._persistNow();
        return this.snapshot();
      }

      const verifyAt = Date.now();
      const verification = await this._verifyTunnel(expectedCountry, attempt, { relay: node.kind !== "warp" });
      this._debugTiming(`${node.name}: tunnel verify ${Date.now() - verifyAt}ms`);
      if (this._isCancelled(attempt)) {
        await this._safeStopEngine();
        return this.snapshot();
      }
      const probe = verification.probe;
      if (!probe) {
        await this._safeStopEngine();
        const message = verification.mismatchSeen
          ? `WARP exited in ${verification.country || "an unknown country"} instead of ${expectedCountry}.`
          : ERRORS.noTraffic;
        // The tunnel came up but carried no traffic. Drop this relay's fresh
        // health timestamp so the next smart-route connect re-tests it instead
        // of trusting a stale "online" answer.
        if (node.kind !== "warp" && state.health[node.id]) {
          state.health[node.id].lastChecked = null;
        }
        state.status = "error";
        state.traffic.status = "error";
        state.traffic.activeNodeId = null;
        state.traffic.connectedAt = null;
        state.traffic.upBps = 0;
        state.traffic.downBps = 0;
        state.traffic.sessionUp = 0;
        state.traffic.sessionDown = 0;
        state.traffic.error = message;
        state.traffic.colo = null;
        state.traffic.pingMs = null;
        state.traffic.country = null;
        state.engine.ready = false;
        state.engine.note = this._defaultEngineNote();
        this._log("error", `Could not connect to ${node.name}: ${message}`);
        this._commit();
        this._persistNow();
        return this.snapshot();
      }

      if (this._isCancelled(attempt)) {
        await this._safeStopEngine();
        return this.snapshot();
      }
      const mode = meta?.mode === "proxy" || this.proxyOnly ? "proxy" : "tun";
      this.engineReady = true;
      state.engine.mode = mode;
      state.engine.ready = true;
      state.engine.note = node.kind === "warp"
        ? `Aether WARP (free WARP)${mode === "proxy" ? " · local proxy" : ""}`
        : this._defaultEngineNote();
      state.status = "connected";
      state.traffic.status = "connected";
      state.traffic.activeNodeId = node.id;
      state.traffic.connectedAt = this.now();
      state.traffic.upBps = 0;
      state.traffic.downBps = 0;
      state.traffic.sessionUp = 0;
      state.traffic.sessionDown = 0;
      state.traffic.error = null;
      state.traffic.pingMs = probe.pingMs ?? null;
      state.traffic.country = probe.country
        || (node.kind === "warp" && this.engine.country === expectedCountry ? this.engine.country : null)
        || null;
      // Aether may log the exit while connect is still running. The engine keeps
      // the latest value for that case.
      state.traffic.colo = node.kind === "warp"
        ? (this.engine.colo || probe.colo || null)
        : (state.health[node.id]?.colo || probe.colo || null);
      this.tunnelProbeFailures = 0;
      if (options.resetFailover) this.failoverTimes = [];
      this._debugTiming(`${node.name}: connected in ${Date.now() - startedAt}ms`);
      this._log("info", mode === "proxy" ? `Connected to ${node.name} in local proxy mode.` : `Connected to ${node.name}.`);
      this._commit();
      this._startMonitor();
      return this.snapshot();
    } finally {
      if (ownsAttempt) this._releaseAttempt(attempt);
    }
  }

  disconnect() {
    if (this.disconnectPromise) return this.disconnectPromise;
    this._stopMonitor();
    this._abortAttempts();
    const run = (async () => {
      if (this.transition) await this.transition.catch(() => {});
      if (this.failoverPromise) await this.failoverPromise.catch(() => {});
      return this._doDisconnect();
    })().finally(() => {
      if (this.disconnectPromise === run) this.disconnectPromise = null;
    });
    this.disconnectPromise = run;
    return run;
  }

  async _doDisconnect() {
    const state = this.store.state;
    this.connectionEpoch += 1;
    this.tunnelProbeFailures = 0;
    const running = this.engineReady || Boolean(this.engine?.isRunning?.());
    if (state.status === "disconnected" && !running) {
      state.status = "disconnected";
      state.traffic.status = "disconnected";
      state.traffic.colo = null;
      state.traffic.pingMs = null;
      state.traffic.country = null;
      this._commit();
      return this.snapshot();
    }

    state.status = "disconnecting";
    state.traffic.status = "disconnecting";
    state.traffic.upBps = 0;
    state.traffic.downBps = 0;
    state.traffic.error = null;
    this._commit();

    await this._safeStopEngine();
    state.status = "disconnected";
    state.traffic.status = "disconnected";
    state.traffic.activeNodeId = null;
    state.traffic.connectedAt = null;
    state.traffic.upBps = 0;
    state.traffic.downBps = 0;
    state.traffic.sessionUp = 0;
    state.traffic.sessionDown = 0;
    state.traffic.error = null;
    state.traffic.colo = null;
    state.traffic.pingMs = null;
    state.traffic.country = null;
    state.engine.ready = false;
    state.engine.note = this._defaultEngineNote();
    this._log("info", "Disconnected.");
    this._persistNow();
    this._commit();
    return this.snapshot();
  }

  _handleTraffic(traffic) {
    const state = this.store.state;
    if (state.traffic.status !== "connected" || !this.engineReady) return;
    const upBps = Math.max(0, Math.round(Number(traffic?.upBps) || 0));
    const downBps = Math.max(0, Math.round(Number(traffic?.downBps) || 0));
    const deltaUp = Math.max(0, Math.round(Number(traffic?.deltaUp) || 0));
    const deltaDown = Math.max(0, Math.round(Number(traffic?.deltaDown) || 0));
    state.traffic.upBps = upBps;
    state.traffic.downBps = downBps;
    state.traffic.sessionUp += deltaUp;
    state.traffic.sessionDown += deltaDown;
    state.traffic.totalUp += deltaUp;
    state.traffic.totalDown += deltaDown;
    this.store.scheduleSave();
    this._commit();
  }

  _handleColo(colo, country = null) {
    const validColo = /^[A-Z]{3}$/.test(String(colo || ""));
    const validCountry = /^[A-Z]{2}$/.test(String(country || "")) && country !== "XX";
    if (!validColo && !validCountry) return;
    const state = this.store.state;
    if (state.status !== "connected" || !this.engineReady) return;
    const live = this._findNode(state.traffic.activeNodeId);
    if (!live || live.kind !== "warp") return;
    // A rejected Aether attempt for another country must not overwrite the UI.
    if (validCountry && country !== state.settings.warpCountry) return;
    if (validColo) state.traffic.colo = colo;
    if (validCountry) state.traffic.country = country;
    this._commit();
  }

  _handleEngineExit(info = {}) {
    const state = this.store.state;
    this.connectionEpoch += 1;
    this.tunnelProbeFailures = 0;
    // verifyTunnel already handles failures while connecting. Don't start a
    // failover here too, or the connect path overwrites it.
    if (state.status !== "connected") {
      if (state.status !== "connecting") {
        this.engineReady = false;
        state.engine.ready = false;
      }
      return undefined;
    }
    if (this.failoverPromise) return this.failoverPromise;

    this._stopMonitor();
    this.engineReady = false;
    state.engine.ready = false;

    const failedId = state.traffic.activeNodeId || state.activeNodeId;
    const failedNode = failedId ? this._findNode(failedId) : null;
    const isWarp = failedNode?.kind === "warp";
    const rawMessage = String(info?.message || "Tunnel stopped unexpectedly.");
    const message = cleanError(classifyError(rawMessage, { warp: isWarp }), 160);
    if (info?.tail) this._log("warn", info.tail);
    if (failedId && !isWarp) {
      state.health[failedId] = {
        ...(state.health[failedId] || { nodeId: failedId }),
        nodeId: failedId,
        status: "offline",
        latencyMs: null,
        colo: null,
        lastChecked: this.now(),
        error: "Tunnel dropped.",
      };
    }
    state.traffic.colo = null;
    state.traffic.pingMs = null;
    state.traffic.country = null;
    state.traffic.upBps = 0;
    state.traffic.downBps = 0;
    this._log("warn", `${isWarp ? "Aether WARP" : "Relay"} dropped: ${message}`);

    const now = this.now();
    this.failoverTimes = this.failoverTimes.filter((ts) => now - ts < this.failoverWindowMs);
    const canFailover = state.settings.autoFailover && failedId && state.nodes.length > 0;
    const tooMany = this.failoverTimes.length >= this.failoverMax;

    if (canFailover && !tooMany) {
      this.failoverTimes.push(now);
      return this._failover({ failedId, engineDead: true, message }).finally(() => {});
    }

    if (canFailover && tooMany) {
      this._log("error", "Relay keeps dropping. Pick another relay manually.");
    }
    state.status = "error";
    state.traffic.status = "error";
    state.traffic.error = message;
    state.traffic.activeNodeId = null;
    state.traffic.connectedAt = null;
    state.engine.note = this._defaultEngineNote();
    this._persistNow();
    this._commit();
    return undefined;
  }

  _failover({ failedId, engineDead, message }) {
    if (this.failoverPromise) return this.failoverPromise;
    const attempt = this._newAttempt();
    const run = this._doFailover({ failedId, engineDead, message }, attempt).finally(() => {
      this._releaseAttempt(attempt);
      if (this.failoverPromise === run) this.failoverPromise = null;
    });
    this.failoverPromise = run;
    return run;
  }

  async _doFailover({ failedId, engineDead }, attempt = null) {
    const state = this.store.state;
    this.connectionEpoch += 1;
    const failedNode = failedId ? this._findNode(failedId) : null;
    const previousConnectedAt = state.traffic.connectedAt;
    const previousLiveId = state.traffic.activeNodeId;
    const previousColo = state.traffic.colo;
    const previousPingMs = state.traffic.pingMs;
    const previousCountry = state.traffic.country;

    state.status = "connecting";
    state.traffic.status = "connecting";
    state.traffic.activeNodeId = null;
    state.traffic.connectedAt = null;
    state.traffic.upBps = 0;
    state.traffic.downBps = 0;
    state.traffic.colo = null;
    state.traffic.pingMs = null;
    state.traffic.country = null;
    state.traffic.error = null;
    this.engineReady = false;
    state.engine.ready = false;
    this._stopMonitor();
    this._log("info", `Looking for a backup relay after ${failedNode?.name || "the live relay"} dropped.`);
    this._commit();

    try {
      const raced = attempt
        ? await this._raceAbort(this._testAll(), attempt)
        : { aborted: false, value: await this._testAll() };
      if (raced.aborted || this._isCancelled(attempt)) return this.snapshot();
    } catch {
      // Tester already recorded failures. Pick from whatever answered.
    }
    if (this._isCancelled(attempt)) return this.snapshot();

    let next = this._fastestOnline(failedId);
    if (!next && engineDead) next = this._fastestOnline(null);
    // A dead relay can fall back to the built-in WARP; a dead WARP cannot.
    if (!next && engineDead && failedNode?.kind !== "warp") next = this._warpNode();
    if (!next) {
      if (this._isCancelled(attempt)) return this.snapshot();
      if (!engineDead) {
        // The tunnel is still running; a failed probe is not a reason to kill it.
        const current = previousLiveId ? this._findNode(previousLiveId) : null;
        if (current) {
          state.status = "connected";
          state.traffic.status = "connected";
          state.traffic.activeNodeId = current.id;
          state.traffic.connectedAt = previousConnectedAt;
          state.traffic.colo = previousColo;
          state.traffic.pingMs = previousPingMs;
          state.traffic.country = previousCountry;
          this.engineReady = true;
          state.engine.ready = true;
          state.traffic.error = null;
          this._log("warn", `No backup relay answered. Staying on ${current.name}.`);
          this._commit();
          this._startMonitor();
          return this.snapshot();
        }
      }
      await this._safeStopEngine();
      if (this._isCancelled(attempt)) return this.snapshot();
      const error = failedNode?.kind === "warp"
        ? "Aether WARP dropped and no relay answered."
        : "Relay dropped and no backup relay is online.";
      state.status = "error";
      state.traffic.status = "error";
      state.traffic.activeNodeId = null;
      state.traffic.connectedAt = null;
      state.traffic.error = error;
      state.traffic.colo = null;
      state.traffic.pingMs = null;
      state.traffic.country = null;
      state.engine.ready = false;
      state.engine.note = this._defaultEngineNote();
      this._log("error", error);
      this._persistNow();
      this._commit();
      return this.snapshot();
    }

    if (this._isCancelled(attempt)) return this.snapshot();
    state.activeNodeId = next.id;
    this._log("info", `Switching to ${next.name}.`);
    await this._startEngineFor(next, { resetFailover: false, attempt });
    return this.snapshot();
  }

  async _probeAlternates(liveId, isCurrent = () => true) {
    const state = this.store.state;
    const others = this._relayNodes().filter((node) => node.id !== liveId);
    if (others.length === 0 || !isCurrent()) return;
    for (const node of others) {
      state.health[node.id] = {
        nodeId: node.id,
        status: "checking",
        latencyMs: null,
        colo: null,
        lastChecked: state.health[node.id]?.lastChecked ?? null,
        error: null,
      };
    }
    this._commit();
    try {
      await this.testNodesFn(others, {
        onResult: (health) => {
          if (!health?.nodeId || !isCurrent()) return;
          state.health[health.nodeId] = health;
          this._commit();
        },
      });
    } catch {
      if (!isCurrent()) return;
      // Leave previous health entries instead of failing the monitor loop.
      for (const node of others) {
        if (state.health[node.id]?.status === "checking") {
          state.health[node.id] = {
            nodeId: node.id,
            status: "offline",
            latencyMs: null,
            colo: null,
            lastChecked: this.now(),
            error: "Health check failed.",
          };
        }
      }
      this._commit();
    }
  }

  async _monitorTick() {
    if (this.monitoring) return;
    const state = this.store.state;
    if (state.status !== "connected" || !this.engineReady) return;
    const liveId = state.traffic.activeNodeId;
    const live = liveId ? this._findNode(liveId) : null;
    if (!live) return;

    const epoch = this.monitorEpoch;
    const connectionEpoch = this.connectionEpoch;
    const isCurrent = () =>
      this.monitorEpoch === epoch &&
      this.connectionEpoch === connectionEpoch &&
      this.store.state.status === "connected" &&
      this.engineReady;
    this.monitoring = true;
    try {
      if (live.kind === "warp") {
        const expectedCountry = state.settings.warpCountry;
        let probe = null;
        try {
          probe = await this.socksProbe(this.engine.probePort, { timeoutMs: 6000 });
        } catch {
          probe = null;
        }
        if (!isCurrent()) return;
        if (probe && probe.country === expectedCountry) {
          this.tunnelProbeFailures = 0;
          state.traffic.pingMs = probe.pingMs ?? state.traffic.pingMs;
          state.traffic.country = probe.country;
          if (probe.colo) state.traffic.colo = probe.colo;
          this._commit();
          return;
        }
        this.tunnelProbeFailures += 1;
        const mismatch = probe
          ? ` Exited in ${probe.country || "an unknown country"} instead of ${expectedCountry}.`
          : "";
        this._log(
          "warn",
          `${live.name} tunnel check failed (${this.tunnelProbeFailures}/${this.probeFailureLimit}).${mismatch}`,
        );
        if (this.tunnelProbeFailures < this.probeFailureLimit) {
          this._commit();
          return;
        }
        this._log("warn", "Aether WARP stopped passing traffic.");
        await this._safeStopEngine();
        // _safeStopEngine bumps monitorEpoch; only the connection epoch and
        // live status tell us disconnect/reconnect did not win the race.
        if (this.connectionEpoch !== connectionEpoch || this.store.state.status !== "connected") {
          return;
        }
        // Keep status "connected" so the drop path handles failover.
        await this._handleEngineExit({ message: "Aether WARP stopped passing traffic." });
        return;
      }

      let health;
      try {
        health = await this.probeNode(live);
      } catch (err) {
        health = {
          nodeId: live.id,
          status: "offline",
          latencyMs: null,
          colo: null,
          lastChecked: this.now(),
          error: cleanError(err?.message || "Health check failed.", 140),
        };
      }
      if (!isCurrent()) return;
      if (!health || !health.nodeId) {
        health = {
          nodeId: live.id,
          status: "offline",
          latencyMs: null,
          colo: null,
          lastChecked: this.now(),
          error: "Health check failed.",
        };
      }
      state.health[live.id] = health;

      let tunnelFailed = false;
      if (health.status === "online") {
        // /health only proves the Worker answers. Also check a real Google 204
        // through the tunnel, like WARP's trace check, so a relay with broken
        // DNS or egress is caught instead of leaving the app "connected" dead.
        let probe = null;
        try {
          probe = await this.socksProbe(this.engine.probePort, {
            timeoutMs: 6000,
            mode: "connectivity",
          });
        } catch {
          probe = null;
        }
        if (!isCurrent()) return;
        if (probe) {
          this.tunnelProbeFailures = 0;
          if (Number.isFinite(health.latencyMs)) state.traffic.pingMs = health.latencyMs;
          if (health.colo) state.traffic.colo = health.colo;
          this._commit();
          if (state.settings.smartRoute) await this._probeAlternates(live.id, isCurrent);
          return;
        }
        this.tunnelProbeFailures += 1;
        this._log("warn", `${live.name} tunnel check failed (${this.tunnelProbeFailures}/${this.probeFailureLimit}).`);
        if (this.tunnelProbeFailures < this.probeFailureLimit) {
          this._commit();
          return;
        }
        tunnelFailed = true;
      } else {
        this.tunnelProbeFailures = 0;
      }

      if (!isCurrent()) return;
      state.traffic.upBps = 0;
      state.traffic.downBps = 0;
      this._commit();
      this._log("warn", tunnelFailed
        ? `${live.name} stopped passing traffic.`
        : `${live.name} stopped answering health checks.`);
      if (state.settings.autoFailover) {
        await this._failover({ failedId: live.id, engineDead: false });
      } else {
        this._log("warn", `Auto failover is off. Staying on ${live.name}.`);
        this._commit();
      }
    } finally {
      if (this.monitorEpoch === epoch) this.monitoring = false;
    }
  }

  async resetTraffic() {
    const state = this.store.state;
    state.traffic.totalUp = 0;
    state.traffic.totalDown = 0;
    this._log("info", "Traffic counters reset.");
    this._persistNow();
    this._commit();
    return this.snapshot();
  }

  async clearLogs() {
    this.store.state.logs = [];
    this._persistNow();
    this._commit();
    return this.snapshot();
  }

  async copyText(params = {}) {
    if (!this.clipboard || typeof this.clipboard.writeText !== "function") {
      throw new Error("Clipboard is not available.");
    }
    const text = String(params.text ?? "");
    if (text.length > 200_000) throw new Error("That text is too large to copy.");
    this.clipboard.writeText(text);
    return { copied: true };
  }

  async openExternal(params = {}) {
    let parsed;
    try {
      parsed = new URL(String(params.url ?? ""));
    } catch {
      throw new Error("That link is not valid.");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("Only http and https links can be opened.");
    }
    if (typeof this.openExternalFn !== "function") throw new Error("Opening links is not available.");
    await this.openExternalFn(parsed.toString());
    return { opened: true };
  }

  async autoConnect() {
    if (process.env.MESH_NO_AUTOCONNECT === "1") return false;
    const state = this.store.state;
    if (!state.settings.autoConnect || state.nodes.length === 0) return false;
    if (state.status !== "disconnected" || this.transition) return false;
    try {
      await this.connect();
      return this.store.state.status === "connected";
    } catch (err) {
      this._log("warn", `Auto connect failed: ${redact(err?.message || "no live relays")}`);
      this._commit();
      return false;
    }
  }

  async shutdown() {
    this._stopMonitor();
    this._abortAttempts();
    this.tunnelProbeFailures = 0;
    if (this.transition) {
      try {
        await this.transition;
      } catch {
        // Already stopping.
      }
    }
    if (this.failoverPromise) {
      try {
        await this.failoverPromise;
      } catch {
        // Already stopping.
      }
    }
    try {
      await this.engine.stop();
    } catch {
      // Engine already gone.
    }
    // App is closing, so never leave "connected" on disk.
    const state = this.store.state;
    state.status = "disconnected";
    state.traffic.status = "disconnected";
    state.traffic.activeNodeId = null;
    state.traffic.connectedAt = null;
    state.traffic.upBps = 0;
    state.traffic.downBps = 0;
    state.traffic.sessionUp = 0;
    state.traffic.sessionDown = 0;
    state.traffic.error = null;
    state.traffic.colo = null;
    state.traffic.pingMs = null;
    state.traffic.country = null;
    state.engine.ready = false;
    state.engine.note = this._defaultEngineNote();
    this.engineReady = false;
    this._persistNow();
  }
}

module.exports = { MeshController, subscriptionTitle, countOnline };

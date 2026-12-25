const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { MeshController } = require("../lib/controller.cjs");
const { AppStore } = require("../lib/store.cjs");
const nodesLib = require("../lib/nodes.cjs");

const UUID = "11111111-2222-3333-4444-555555555555";

class FakeEngine {
  constructor() {
    this.running = false;
    this.startCalls = [];
    this.stopCalls = 0;
    this.nextError = null;
  }

  async start(options) {
    this.startCalls.push(options);
    this.running = false;
    if (this.nextError) {
      const err = this.nextError;
      this.nextError = null;
      throw err;
    }
    this.running = true;
    return { mode: options.proxyOnly ? "proxy" : "tun" };
  }

  async stop() {
    this.stopCalls += 1;
    this.running = false;
  }

  isRunning() {
    return this.running;
  }

  exit(info) {
    this.running = false;
    return this.onUnexpectedExit?.(info);
  }

  traffic(payload) {
    this.onTraffic?.(payload);
  }
}

function makeHealth(nodeId, { online = true, latencyMs = 30, colo = "FRA" } = {}) {
  return online
    ? { nodeId, status: "online", latencyMs, colo, lastChecked: Date.now(), error: null }
    : { nodeId, status: "offline", latencyMs: null, colo: null, lastChecked: Date.now(), error: "Timed out" };
}

function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-ctrl-"));
  const store = new AppStore({ dataDir: dir, platform: "linux", version: "0.1.0" });
  const engine = new FakeEngine();
  const events = [];
  const themeChanges = [];
  const calls = { copied: null, opened: null, tested: 0 };
  const latencies = options.latencies || {};
  const offline = options.offline || new Set();

  const testNodesFn =
    options.testNodes ||
    (async (list, { onResult } = {}) => {
      calls.tested += 1;
      const results = {};
      for (const node of list) {
        const online = !offline.has(node.address);
        const health = makeHealth(node.id, {
          online,
          latencyMs: latencies[node.address] ?? 30,
          colo: node.address.startsWith("fra") ? "FRA" : "AMS",
        });
        results[node.id] = health;
        onResult?.(health);
      }
      return results;
    });

  const probeNode =
    options.probeNode ||
    (async (node) => makeHealth(node.id, { online: true, latencyMs: 18, colo: "FRA" }));

  const controller = new MeshController({
    store,
    engine,
    testNodes: testNodesFn,
    probeNode,
    fetchSubscription: options.fetchSubscription,
    emit: (event) => events.push(event),
    onThemeChange: (theme) => themeChanges.push(theme),
    clipboard: { writeText: (text) => { calls.copied = text; } },
    openExternal: async (url) => { calls.opened = url; },
    monitorMs: 0,
    proxyOnly: options.proxyOnly ?? false,
    now: options.now,
  });

  t.after(() => {
    controller._stopMonitor();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { controller, store, engine, events, themeChanges, calls, dir };
}

async function addRelay(controller, name, address = `${name.toLowerCase().replace(/\s+/g, "-")}.example.workers.dev`) {
  const state = await controller.addNodes({
    kind: "manual",
    manual: { name, address, port: 443, uuid: UUID, path: "/mesh" },
  });
  return state.nodes.find((node) => node.name === name);
}

test("getState returns the contract shape", async (t) => {
  const { controller } = setup(t);
  const state = await controller.handle("getState", {});
  assert.equal(state.version, "0.1.0");
  assert.equal(state.platform, "linux");
  assert.equal(state.status, "disconnected");
  assert.deepEqual(state.nodes, []);
  assert.equal(state.settings.smartRoute, true);
  assert.equal(state.traffic.status, "disconnected");
  assert.equal(state.engine.mode, "tun");
  assert.equal(state.engine.ready, false);
  await assert.rejects(() => controller.handle("nope", {}), /Unknown method/);
});

test("connect without relays fails clearly", async (t) => {
  const { controller, engine } = setup(t);
  await assert.rejects(() => controller.connect(), /Add a relay first/);
  assert.equal(engine.startCalls.length, 0);
});

test("smart route tests relays and connects to the fastest online one", async (t) => {
  const { controller, engine, events } = setup(t, {
    latencies: { "slow.example.workers.dev": 90, "fast.example.workers.dev": 22 },
  });
  await addRelay(controller, "Slow", "slow.example.workers.dev");
  const fast = await addRelay(controller, "Fast", "fast.example.workers.dev");
  const state = await controller.connect();
  assert.equal(state.status, "connected");
  assert.equal(state.activeNodeId, fast.id);
  assert.equal(state.traffic.status, "connected");
  assert.equal(state.traffic.activeNodeId, fast.id);
  assert.equal(state.traffic.colo, "AMS");
  assert.equal(typeof state.traffic.connectedAt, "number");
  assert.equal(state.engine.ready, true);
  assert.equal(state.engine.mode, "tun");
  assert.equal(engine.startCalls.length, 1);
  assert.equal(engine.startCalls[0].node.name, "Fast");
  assert.equal(state.settings.smartRoute, true);
  assert.ok(state.logs.some((l) => /Connected to Fast\./.test(l.message)));
  assert.ok(events.some((e) => e.type === "state" && e.state.status === "connected"));
  assert.ok(events.some((e) => e.type === "state" && e.state.status === "connecting"));
});

test("smart route throws when every relay is offline", async (t) => {
  const { controller, engine } = setup(t, {
    offline: new Set(["a.example.workers.dev", "b.example.workers.dev"]),
  });
  await addRelay(controller, "A");
  await addRelay(controller, "B");
  await assert.rejects(() => controller.connect(), /No live relays\. Try testing again\./);
  assert.equal(controller.store.state.status, "disconnected");
  assert.equal(controller.store.state.traffic.status, "disconnected");
  assert.equal(engine.startCalls.length, 0);
  assert.equal(controller.store.state.health[controller.store.state.nodes[0].id].status, "offline");
});

test("testNodes marks checking, stores results and logs a summary", async (t) => {
  const { controller, events } = setup(t, { latencies: { "ok.example.workers.dev": 25 } });
  const ok = await addRelay(controller, "Ok", "ok.example.workers.dev");
  const bad = await addRelay(controller, "Bad", "bad.example.workers.dev");
  controller.testNodesFn = async (list, { onResult } = {}) => {
    const results = {};
    for (const node of list) {
      const health = makeHealth(node.id, { online: node.id === ok.id, latencyMs: 25 });
      results[node.id] = health;
      onResult?.(health);
    }
    return results;
  };
  const state = await controller.testNodes();
  assert.equal(state.health[ok.id].status, "online");
  assert.equal(state.health[ok.id].latencyMs, 25);
  assert.equal(state.health[bad.id].status, "offline");
  assert.ok(state.logs.some((l) => /Tested 2 relays: 1 online\./.test(l.message)));
  assert.ok(events.some((e) => e.type === "state" && e.state.health[ok.id]?.status === "checking"));
});

test("selecting a relay turns smart route off and connect uses it without testing", async (t) => {
  const { controller, engine } = setup(t, {
    latencies: { "slow.example.workers.dev": 90, "fast.example.workers.dev": 22 },
  });
  const slow = await addRelay(controller, "Slow", "slow.example.workers.dev");
  await addRelay(controller, "Fast", "fast.example.workers.dev");
  let selected = await controller.selectNode({ nodeId: slow.id });
  assert.equal(selected.activeNodeId, slow.id);
  assert.equal(selected.settings.smartRoute, false);
  assert.equal(selected.status, "disconnected");

  let tested = 0;
  controller.testNodesFn = async () => {
    tested += 1;
    throw new Error("should not test");
  };
  const connected = await controller.connect();
  assert.equal(tested, 0);
  assert.equal(connected.status, "connected");
  assert.equal(connected.activeNodeId, slow.id);
  assert.equal(connected.traffic.activeNodeId, slow.id);
  assert.equal(engine.startCalls.at(-1).node.id, slow.id);

  const again = await controller.selectNode({ nodeId: slow.id });
  assert.equal(again.activeNodeId, slow.id);
  assert.equal(again.settings.smartRoute, false);
  await assert.rejects(() => controller.selectNode({ nodeId: "missing" }), /Relay not found/);
});

test("selecting a relay while smart route is on flips the setting even for the current pick", async (t) => {
  const { controller } = setup(t, { latencies: { "fast.example.workers.dev": 22 } });
  const fast = await addRelay(controller, "Fast", "fast.example.workers.dev");
  await controller.connect();
  assert.equal(controller.store.state.settings.smartRoute, true);
  const state = await controller.selectNode({ nodeId: fast.id });
  assert.equal(state.activeNodeId, fast.id);
  assert.equal(state.settings.smartRoute, false);
  assert.equal(state.status, "connected");
});

test("engine start failure sets error state, keeps selection and redacts secrets", async (t) => {
  const { controller, engine, events } = setup(t);
  const node = await addRelay(controller, "Fail", "fail.example.workers.dev");
  await controller.selectNode({ nodeId: node.id });
  engine.nextError = new Error(
    `Could not start tunnel for vless://${UUID}@fail.example.workers.dev:443?type=ws via https://sub.example.com/path?token=secret`,
  );
  const state = await controller.connect();
  assert.equal(state.status, "error");
  assert.equal(state.traffic.status, "error");
  assert.notEqual(state.traffic.error, null);
  assert.ok(!state.traffic.error.includes(UUID));
  assert.ok(!state.traffic.error.includes("token=secret"));
  assert.equal(state.activeNodeId, node.id);
  assert.equal(state.traffic.activeNodeId, null);
  assert.equal(state.engine.ready, false);
  assert.equal(engine.isRunning(), false);
  assert.ok(state.logs.some((l) => l.level === "error" && l.message.includes("Could not connect to Fail")));
  for (const entry of state.logs) {
    assert.ok(!entry.message.includes(UUID));
    assert.ok(!entry.message.includes("secret"));
  }
  assert.ok(events.some((e) => e.type === "state" && e.state.status === "error"));
});

test("disconnect stops the engine, preserves selection and resets live traffic", async (t) => {
  const { controller, engine } = setup(t);
  const node = await addRelay(controller, "One");
  await controller.connect();
  engine.traffic({ upBps: 100, downBps: 200, deltaUp: 40, deltaDown: 80 });
  const state = await controller.disconnect();
  assert.equal(state.status, "disconnected");
  assert.equal(state.traffic.status, "disconnected");
  assert.equal(state.activeNodeId, node.id);
  assert.equal(state.traffic.activeNodeId, null);
  assert.equal(state.traffic.connectedAt, null);
  assert.equal(state.traffic.upBps, 0);
  assert.equal(state.traffic.downBps, 0);
  assert.equal(state.traffic.sessionUp, 0);
  assert.equal(state.traffic.sessionDown, 0);
  assert.equal(state.traffic.totalUp, 40);
  assert.equal(state.traffic.totalDown, 80);
  assert.equal(state.engine.ready, false);
  assert.equal(engine.isRunning(), false);
  assert.ok(engine.stopCalls >= 1);
  assert.ok(state.logs.some((l) => /Disconnected\./.test(l.message)));

  const second = await controller.disconnect();
  assert.equal(second.status, "disconnected");
});

test("traffic deltas accumulate and resets work", async (t) => {
  const { controller, engine } = setup(t);
  await addRelay(controller, "One");
  await controller.connect();
  const nodeId = controller.store.state.activeNodeId;
  engine.traffic({ upBps: 100, downBps: 200, deltaUp: 50, deltaDown: 70 });
  let state = controller.snapshot();
  assert.equal(state.traffic.upBps, 100);
  assert.equal(state.traffic.downBps, 200);
  assert.equal(state.traffic.sessionUp, 50);
  assert.equal(state.traffic.sessionDown, 70);
  assert.equal(state.traffic.totalUp, 50);
  assert.equal(state.traffic.totalDown, 70);
  assert.equal(state.traffic.activeNodeId, nodeId);

  engine.traffic({ upBps: 25, downBps: 35, deltaUp: 25, deltaDown: 15 });
  state = controller.snapshot();
  assert.equal(state.traffic.sessionUp, 75);
  assert.equal(state.traffic.sessionDown, 85);
  assert.equal(state.traffic.totalUp, 75);
  assert.equal(state.traffic.totalDown, 85);

  state = await controller.resetTraffic();
  assert.equal(state.traffic.totalUp, 0);
  assert.equal(state.traffic.totalDown, 0);
  assert.ok(state.logs.some((l) => /Traffic counters reset\./.test(l.message)));

  state = await controller.clearLogs();
  assert.deepEqual(state.logs, []);

  // Traffic callbacks are ignored after disconnect.
  await controller.disconnect();
  engine.traffic({ upBps: 999, downBps: 999, deltaUp: 100, deltaDown: 100 });
  assert.equal(controller.store.state.traffic.totalUp, 0);
});

test("engine exit with auto failover moves to the next live relay", async (t) => {
  const { controller, engine } = setup(t, {
    latencies: { "fast.example.workers.dev": 20, "backup.example.workers.dev": 60 },
  });
  const fast = await addRelay(controller, "Fast", "fast.example.workers.dev");
  const backup = await addRelay(controller, "Backup", "backup.example.workers.dev");
  await controller.connect();
  assert.equal(controller.store.state.activeNodeId, fast.id);

  controller.testNodesFn = async (list, { onResult } = {}) => {
    const results = {};
    for (const node of list) {
      const health = makeHealth(node.id, { online: node.id === backup.id, latencyMs: 55 });
      results[node.id] = health;
      onResult?.(health);
    }
    return results;
  };
  await engine.exit({ message: "Engine stopped unexpectedly (exit 1)." });
  const state = controller.snapshot();
  assert.equal(state.status, "connected");
  assert.equal(state.activeNodeId, backup.id);
  assert.equal(state.traffic.activeNodeId, backup.id);
  assert.equal(engine.startCalls.length, 2);
  assert.equal(engine.startCalls[1].node.id, backup.id);
  assert.equal(engine.isRunning(), true);
  assert.equal(state.health[fast.id].status, "offline");
  assert.equal(state.health[backup.id].status, "online");
  assert.ok(state.logs.some((l) => /Relay dropped/.test(l.message)));
  assert.ok(state.logs.some((l) => new RegExp(`Switching to Backup`).test(l.message)));
});

test("engine exit without auto failover lands in error and keeps selection", async (t) => {
  const { controller, engine } = setup(t);
  const node = await addRelay(controller, "Only");
  await controller.updateSettings({ patch: { autoFailover: false } });
  await controller.connect();
  engine.exit({ message: "Engine stopped unexpectedly (exit 1)." });
  const state = controller.snapshot();
  assert.equal(state.status, "error");
  assert.equal(state.traffic.status, "error");
  assert.match(state.traffic.error, /Engine stopped unexpectedly/);
  assert.equal(state.activeNodeId, node.id);
  assert.equal(state.traffic.activeNodeId, null);
  assert.equal(state.engine.ready, false);
  assert.equal(engine.startCalls.length, 1);
  assert.ok(state.logs.some((l) => l.level === "warn" && /Relay dropped/.test(l.message)));
});

test("failover without a live backup reports a clear error", async (t) => {
  const { controller, engine } = setup(t);
  const fast = await addRelay(controller, "Fast", "fast.example.workers.dev");
  const backup = await addRelay(controller, "Backup", "backup.example.workers.dev");
  await controller.connect();
  controller.testNodesFn = async (list, { onResult } = {}) => {
    const results = {};
    for (const node of list) {
      const health = makeHealth(node.id, { online: false });
      results[node.id] = health;
      onResult?.(health);
    }
    return results;
  };
  await engine.exit({ message: "Engine stopped unexpectedly (exit 2)." });
  const state = controller.snapshot();
  assert.equal(state.status, "error");
  assert.equal(state.traffic.status, "error");
  assert.match(state.traffic.error, /no backup relay is online/i);
  assert.equal(state.traffic.activeNodeId, null);
  assert.equal(state.activeNodeId, fast.id);
  assert.equal(state.health[fast.id].status, "offline");
  assert.equal(state.health[backup.id].status, "offline");
  assert.equal(engine.isRunning(), false);
  assert.ok(state.logs.some((l) => l.level === "error" && /no backup relay/i.test(l.message)));
});

test("repeated engine drops stop retrying after the failover limit", async (t) => {
  const { controller, engine } = setup(t);
  await addRelay(controller, "One", "one.example.workers.dev");
  await addRelay(controller, "Two", "two.example.workers.dev");
  await controller.connect();
  controller.testNodesFn = async (list, { onResult } = {}) => {
    const results = {};
    for (const node of list) {
      const health = makeHealth(node.id, { online: true, latencyMs: 30 });
      results[node.id] = health;
      onResult?.(health);
    }
    return results;
  };

  for (let i = 0; i < 3; i += 1) {
    await engine.exit({ message: `drop ${i + 1}` });
    assert.equal(controller.snapshot().status, "connected");
  }
  assert.equal(engine.startCalls.length, 4);
  engine.exit({ message: "drop 4" });
  const state = controller.snapshot();
  assert.equal(state.status, "error");
  assert.match(state.traffic.error, /drop 4/);
  assert.ok(state.logs.some((l) => /Relay keeps dropping/.test(l.message)));
});

test("connected monitor switches when the live relay stops answering", async (t) => {
  const { controller, engine } = setup(t, {
    latencies: { "fast.example.workers.dev": 20, "backup.example.workers.dev": 60 },
  });
  const fast = await addRelay(controller, "Fast", "fast.example.workers.dev");
  const backup = await addRelay(controller, "Backup", "backup.example.workers.dev");
  await controller.connect();
  assert.equal(controller.store.state.activeNodeId, fast.id);

  controller.probeNode = async (node) => makeHealth(node.id, { online: false });
  controller.testNodesFn = async (list, { onResult } = {}) => {
    const results = {};
    for (const node of list) {
      const health = makeHealth(node.id, { online: node.id === backup.id, latencyMs: 50 });
      results[node.id] = health;
      onResult?.(health);
    }
    return results;
  };
  await controller._monitorTick();
  const state = controller.snapshot();
  assert.equal(state.status, "connected");
  assert.equal(state.activeNodeId, backup.id);
  assert.equal(state.traffic.activeNodeId, backup.id);
  assert.equal(engine.startCalls.at(-1).node.id, backup.id);
  assert.ok(state.logs.some((l) => /Fast stopped answering health checks/.test(l.message)));
});

test("connected monitor keeps the tunnel when no backup answers a failed probe", async (t) => {
  const { controller, engine } = setup(t, {
    latencies: { "fast.example.workers.dev": 20, "backup.example.workers.dev": 60 },
  });
  const fast = await addRelay(controller, "Fast", "fast.example.workers.dev");
  await addRelay(controller, "Backup", "backup.example.workers.dev");
  await controller.connect();
  controller.probeNode = async (node) => makeHealth(node.id, { online: false });
  controller.testNodesFn = async (list, { onResult } = {}) => {
    const results = {};
    for (const node of list) {
      const health = makeHealth(node.id, { online: false });
      results[node.id] = health;
      onResult?.(health);
    }
    return results;
  };
  await controller._monitorTick();
  const state = controller.snapshot();
  assert.equal(state.status, "connected");
  assert.equal(state.activeNodeId, fast.id);
  assert.equal(state.traffic.activeNodeId, fast.id);
  assert.equal(state.engine.ready, true);
  assert.equal(engine.isRunning(), true);
  assert.ok(state.logs.some((l) => /No backup relay answered/.test(l.message)));
});

test("selecting a different relay while connected restarts the engine on it", async (t) => {
  const { controller, engine } = setup(t, {
    latencies: { "fast.example.workers.dev": 20, "backup.example.workers.dev": 60 },
  });
  const fast = await addRelay(controller, "Fast", "fast.example.workers.dev");
  const backup = await addRelay(controller, "Backup", "backup.example.workers.dev");
  await controller.connect();
  assert.equal(controller.store.state.activeNodeId, fast.id);
  const state = await controller.selectNode({ nodeId: backup.id });
  assert.equal(state.status, "connected");
  assert.equal(state.activeNodeId, backup.id);
  assert.equal(state.traffic.activeNodeId, backup.id);
  assert.equal(state.settings.smartRoute, false);
  assert.equal(engine.startCalls.length, 2);
  assert.equal(engine.startCalls[1].node.id, backup.id);
  assert.ok(state.logs.some((l) => /Switching to Backup\./.test(l.message)));
});

test("connecting with an explicit node turns smart route off", async (t) => {
  const { controller, engine } = setup(t, {
    latencies: { "fast.example.workers.dev": 20, "backup.example.workers.dev": 60 },
  });
  await addRelay(controller, "Fast", "fast.example.workers.dev");
  const backup = await addRelay(controller, "Backup", "backup.example.workers.dev");
  const state = await controller.connect({ nodeId: backup.id });
  assert.equal(state.activeNodeId, backup.id);
  assert.equal(state.settings.smartRoute, false);
  assert.equal(engine.startCalls[0].node.id, backup.id);
  await assert.rejects(() => controller.connect({ nodeId: "missing" }), /not in your Mesh/);
});

test("removeNode disconnects only when removing the live relay", async (t) => {
  const { controller, engine } = setup(t, {
    latencies: { "fast.example.workers.dev": 20, "backup.example.workers.dev": 60 },
  });
  const fast = await addRelay(controller, "Fast", "fast.example.workers.dev");
  const backup = await addRelay(controller, "Backup", "backup.example.workers.dev");
  await controller.connect();
  assert.equal(controller.store.state.activeNodeId, fast.id);

  let state = await controller.removeNode({ nodeId: backup.id });
  assert.equal(state.nodes.length, 1);
  assert.equal(state.status, "connected");
  assert.equal(state.traffic.activeNodeId, fast.id);
  assert.equal(engine.isRunning(), true);
  assert.equal(engine.stopCalls, 0);

  state = await controller.removeNode({ nodeId: fast.id });
  assert.deepEqual(state.nodes, []);
  assert.equal(state.status, "disconnected");
  assert.equal(state.activeNodeId, null);
  assert.equal(state.traffic.activeNodeId, null);
  assert.equal(state.engine.ready, false);
  assert.equal(engine.isRunning(), false);
  assert.ok(state.logs.some((l) => /Removed relay Fast\./.test(l.message)));
  await assert.rejects(() => controller.removeNode({ nodeId: fast.id }), /Relay not found/);
});

test("addNodes handles auto detection, links, manual duplicates and rejections", async (t) => {
  const { controller } = setup(t);
  const link = `vless://${UUID}@auto.example.workers.dev:443?encryption=none&security=tls&sni=auto.example.workers.dev&fp=chrome&type=ws&host=auto.example.workers.dev&path=%2Fmesh#Auto%20Edge`;
  let state = await controller.addNodes({ kind: "auto", value: link });
  assert.equal(state.nodes.length, 1);
  assert.equal(state.nodes[0].name, "Auto Edge");
  assert.equal(state.nodes[0].source, "manual");
  assert.equal(state.activeNodeId, state.nodes[0].id);
  assert.ok(state.health[state.nodes[0].id]);

  await assert.rejects(() => controller.addNodes({ kind: "auto", value: link }), /already in your Mesh/);
  await assert.rejects(() => controller.addNodes({ kind: "auto", value: "vmess://whatever" }), /Expected a vless:\/\/ link/);
  await assert.rejects(() => controller.addNodes({ kind: "link", value: link.replace("type=ws", "type=tcp") }), /Only WebSocket/);
  await assert.rejects(() => controller.addNodes({ kind: "manual", manual: { name: "Bad", address: "x", uuid: UUID } }), /valid server address/);
  await assert.rejects(() => controller.addNodes({ kind: "weird" }), /Unknown relay import kind/);
});

test("subscriptions import, replace their own relays, keep old nodes on failure and refresh", async (t) => {
  const subUrl = "https://sub.example.com/sub?token=topsecret";
  const makeSubNodes = (names) =>
    names.map((name) => nodesLib.parseVlessLink(
      `vless://${UUID}@sub.example.workers.dev:443?type=ws&security=tls&path=%2Fmesh#${encodeURIComponent(name)}`,
      { source: "subscription" },
    ));
  let response = () => ({ nodes: makeSubNodes(["Sub One", "Sub Two"]) });
  const { controller } = setup(t, {
    fetchSubscription: async (url) => {
      if (url !== subUrl) throw new Error("Subscription returned HTTP 500.");
      const value = response();
      if (value instanceof Error) throw value;
      return value;
    },
  });
  await addRelay(controller, "Manual", "manual.example.workers.dev");
  let state = await controller.addNodes({ kind: "subscription", value: subUrl });
  assert.equal(state.nodes.length, 3);
  assert.equal(state.subscriptions.length, 1);
  assert.equal(state.subscriptions[0].error, null);
  assert.equal(state.nodes.filter((n) => n.source === "subscription").length, 2);
  assert.ok(state.nodes.some((n) => n.name === "Manual"));
  assert.ok(state.logs.some((l) => /Imported 2 relays from sub\.example\.com subscription\./.test(l.message)));

  // Re-importing replaces only the subscription's own relays.
  response = () => ({ nodes: makeSubNodes(["Sub Three"]) });
  state = await controller.addNodes({ kind: "subscription", value: subUrl });
  assert.equal(state.nodes.filter((n) => n.source === "subscription").length, 1);
  assert.ok(state.nodes.some((n) => n.name === "Sub Three"));
  assert.ok(state.nodes.some((n) => n.name === "Manual"));

  // Refresh failure leaves old relays in place and records the error.
  response = () => new Error("Subscription returned HTTP 500.");
  state = await controller.refreshSubscriptions();
  assert.equal(state.nodes.filter((n) => n.source === "subscription").length, 1);
  assert.ok(state.nodes.some((n) => n.name === "Sub Three"));
  assert.equal(state.subscriptions[0].error, "Subscription returned HTTP 500.");
  assert.ok(state.logs.some((l) => l.level === "warn" && /failed: Subscription returned HTTP 500/.test(l.message)));

  // Refresh success clears the error and swaps relays.
  response = () => ({ nodes: makeSubNodes(["Sub Four", "Sub Five"]) });
  state = await controller.refreshSubscriptions();
  assert.equal(state.subscriptions[0].error, null);
  assert.deepEqual(
    state.nodes.filter((n) => n.source === "subscription").map((n) => n.name).sort(),
    ["Sub Four", "Sub Five"].sort(),
  );
  assert.ok(state.nodes.some((n) => n.name === "Manual"));

  // A brand-new failing subscription stores a placeholder error and keeps nodes untouched.
  const before = state.nodes.map((n) => n.id).sort();
  await assert.rejects(
    () => controller.addNodes({ kind: "subscription", value: "https://bad.example.com/sub" }),
    /Subscription returned HTTP 500/,
  );
  state = controller.snapshot();
  assert.deepEqual(state.nodes.map((n) => n.id).sort(), before);
  assert.equal(state.subscriptions.length, 2);
  assert.equal(state.subscriptions.find((s) => s.url === "https://bad.example.com/sub").error, "Subscription returned HTTP 500.");

  await assert.rejects(
    () => controller.addNodes({ kind: "subscription", value: "ftp://nope.example.com/sub" }),
    /http:\/\/ or https:\/\//,
  );
});

test("updateSettings validates and applies known settings", async (t) => {
  const { controller, themeChanges } = setup(t);
  await addRelay(controller, "One");
  let state = await controller.updateSettings({
    patch: { theme: "light", dns: "google", autoConnect: true, smartRoute: false, autoFailover: false, killSwitch: false, junk: 1 },
  });
  assert.equal(state.settings.theme, "light");
  assert.equal(state.settings.dns, "google");
  assert.equal(state.settings.autoConnect, true);
  assert.equal(state.settings.smartRoute, false);
  assert.equal(state.settings.autoFailover, false);
  assert.equal(state.settings.killSwitch, false);
  assert.equal("junk" in state.settings, false);
  assert.deepEqual(themeChanges, ["light"]);

  await assert.rejects(() => controller.updateSettings({ patch: { theme: "neon" } }), /Theme must be/);
  await assert.rejects(() => controller.updateSettings({ patch: { dns: "quad9" } }), /DNS must be/);
  await assert.rejects(() => controller.updateSettings({ patch: { smartRoute: "yes" } }), /must be true or false/);

  await controller.updateSettings({ patch: { smartRoute: true, autoFailover: true, killSwitch: true } });
  await controller.connect();
  state = await controller.updateSettings({ patch: { killSwitch: false } });
  assert.equal(state.settings.killSwitch, false);
  assert.ok(state.logs.some((l) => /Kill switch changes take effect/.test(l.message)));
});

test("copyText and openExternal validate input", async (t) => {
  const { controller, calls } = setup(t);
  assert.deepEqual(await controller.copyText({ text: "hello mesh" }), { copied: true });
  assert.equal(calls.copied, "hello mesh");
  assert.deepEqual(await controller.openExternal({ url: "https://github.com/CyberRageAnonymous/mesh-vpn" }), { opened: true });
  assert.equal(calls.opened, "https://github.com/CyberRageAnonymous/mesh-vpn");
  await assert.rejects(() => controller.openExternal({ url: "file:///etc/passwd" }), /Only http and https/);
  await assert.rejects(() => controller.openExternal({ url: "not a url" }), /not valid/);
  await assert.rejects(() => controller.copyText({ text: "x".repeat(200_001) }), /too large/);
});

test("autoConnect only runs when enabled and relays exist", async (t) => {
  const { controller } = setup(t);
  await addRelay(controller, "One");
  assert.equal(await controller.autoConnect(), false);
  assert.equal(controller.store.state.status, "disconnected");

  await controller.updateSettings({ patch: { autoConnect: true } });
  const previous = process.env.MESH_NO_AUTOCONNECT;
  delete process.env.MESH_NO_AUTOCONNECT;
  t.after(() => {
    if (previous === undefined) delete process.env.MESH_NO_AUTOCONNECT;
    else process.env.MESH_NO_AUTOCONNECT = previous;
  });
  assert.equal(await controller.autoConnect(), true);
  assert.equal(controller.store.state.status, "connected");

  process.env.MESH_NO_AUTOCONNECT = "1";
  assert.equal(await controller.autoConnect(), false);
});

test("state events and step events are broadcast for settings changes", async (t) => {
  const { controller, events } = setup(t);
  await controller.updateSettings({ patch: { theme: "dark" } });
  assert.ok(events.some((e) => e.type === "state" && e.state.settings.theme === "dark"));
});

test("shutdown stops the engine and saves state", async (t) => {
  const { controller, engine, dir } = setup(t);
  const node = await addRelay(controller, "One");
  await controller.connect();
  await controller.shutdown();
  assert.equal(engine.isRunning(), false);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  assert.equal(saved.nodes[0].id, node.id);
  assert.equal(saved.status, "disconnected");
});

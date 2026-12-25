const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { AppStore, defaults, platformName, LOG_CAP } = require("../lib/store.cjs");
const { redact, tail } = require("../lib/redact.cjs");

const UUID = "11111111-2222-3333-4444-555555555555";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("defaults match the contract", () => {
  const d = defaults();
  assert.equal(d.version, "0.1.0");
  assert.equal(d.status, "disconnected");
  assert.equal(d.settings.smartRoute, true);
  assert.equal(d.settings.autoFailover, true);
  assert.equal(d.settings.autoConnect, false);
  assert.equal(d.settings.killSwitch, true);
  assert.equal(d.settings.theme, "system");
  assert.equal(d.settings.dns, "cloudflare");
  assert.deepEqual(d.nodes, []);
  assert.equal(d.traffic.totalUp, 0);
  assert.equal(d.engine.ready, false);
  assert.equal(platformName("darwin"), "macos");
  assert.equal(platformName("win32"), "windows");
});

test("persists nodes, settings and totals but resets live state on load", (t) => {
  const dir = tempDir(t);
  const store = new AppStore({ dataDir: dir, platform: "linux", version: "0.1.0" });
  store.load();
  store.state.nodes.push({
    id: "link-abc",
    name: "Test Edge",
    address: "edge.example.com",
    port: 443,
    uuid: UUID,
    path: "/mesh",
    host: "edge.example.com",
    sni: "edge.example.com",
    fingerprint: "chrome",
    source: "manual",
    createdAt: 123,
  });
  store.state.health["link-abc"] = { nodeId: "link-abc", status: "online", latencyMs: 21, colo: "FRA", lastChecked: 999, error: null };
  store.state.activeNodeId = "link-abc";
  store.state.settings.theme = "light";
  store.state.settings.smartRoute = false;
  store.state.traffic.status = "connected";
  store.state.traffic.totalUp = 1200;
  store.state.traffic.totalDown = 3400;
  store.state.traffic.activeNodeId = "link-abc";
  store.state.traffic.connectedAt = 555;
  store.state.status = "connected";
  store.addLog("info", "Saved a relay.");
  store.save();

  const again = new AppStore({ dataDir: dir, platform: "linux", version: "0.1.0" });
  again.load();
  assert.equal(again.firstRun, false);
  assert.equal(again.state.nodes.length, 1);
  assert.equal(again.state.nodes[0].name, "Test Edge");
  assert.equal(again.state.settings.theme, "light");
  assert.equal(again.state.settings.smartRoute, false);
  assert.equal(again.state.activeNodeId, "link-abc");
  assert.equal(again.state.traffic.totalUp, 1200);
  assert.equal(again.state.traffic.totalDown, 3400);
  assert.equal(again.state.status, "disconnected");
  assert.equal(again.state.traffic.status, "disconnected");
  assert.equal(again.state.traffic.activeNodeId, null);
  assert.equal(again.state.traffic.connectedAt, null);
  assert.equal(again.state.traffic.sessionUp, 0);
  assert.equal(again.state.engine.ready, false);
  assert.equal(again.state.health["link-abc"].status, "online");
  assert.equal(again.state.logs[0].message, "Saved a relay.");
});

test("first run merges built-in nodes once", (t) => {
  const dir = tempDir(t);
  const builtins = path.join(dir, "default-nodes.json");
  fs.writeFileSync(
    builtins,
    JSON.stringify({
      nodes: [
        { name: "Frankfurt Edge", address: "fra.example.workers.dev", uuid: UUID, path: "/mesh" },
        "vless://" + UUID + "@ams.example.workers.dev:443?type=ws&security=tls#Amsterdam%20Edge",
      ],
    }),
  );
  const previous = process.env.MESH_DEFAULT_NODES;
  process.env.MESH_DEFAULT_NODES = builtins;
  t.after(() => {
    if (previous === undefined) delete process.env.MESH_DEFAULT_NODES;
    else process.env.MESH_DEFAULT_NODES = previous;
  });

  const store = new AppStore({ dataDir: path.join(dir, "data"), platform: "linux", version: "0.1.0" });
  store.load();
  assert.equal(store.firstRun, true);
  assert.equal(store.state.nodes.length, 2);
  assert.ok(store.state.nodes.every((n) => n.source === "builtin"));
  assert.equal(store.state.activeNodeId, store.state.nodes[0].id);
  const ids = store.state.nodes.map((n) => n.id);
  assert.ok(store.state.logs.some((l) => /Loaded 2 built-in relays/.test(l.message)));

  // Deleting one and reloading must not bring it back or duplicate the other.
  store.state.nodes = store.state.nodes.filter((n) => n.id === ids[0]);
  store.save();
  const second = new AppStore({ dataDir: path.join(dir, "data"), platform: "linux", version: "0.1.0" });
  second.load();
  assert.equal(second.firstRun, false);
  assert.equal(second.state.nodes.length, 1);
});

test("log cap and redaction keep secrets out of state", (t) => {
  const dir = tempDir(t);
  const store = new AppStore({ dataDir: dir, platform: "linux", version: "0.1.0" });
  store.load();
  for (let i = 0; i < LOG_CAP + 15; i += 1) store.addLog("info", `entry ${i}`);
  assert.equal(store.state.logs.length, LOG_CAP);
  assert.equal(store.state.logs[0].message, `entry ${LOG_CAP + 14}`);

  store.addLog("error", `failed vless://${UUID}@edge.example.com:443?type=ws https://sub.example.com/secret?token=abc UUID=${UUID}`);
  const msg = store.state.logs[0].message;
  assert.ok(!msg.includes(UUID));
  assert.ok(!msg.includes("sub.example.com"));
  assert.ok(!msg.includes("token=abc"));
  assert.match(msg, /<uuid>|vless:\/\/<redacted>/);

  assert.equal(redact("hello " + UUID), "hello <uuid>");
  assert.equal(redact("https://example.com/path"), "<url>");
  assert.equal(tail("x".repeat(50) + UUID, 40).includes(UUID), false);
});

test("unreadable state starts fresh with a warning", (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "state.json"), "{ definitely not json");
  const store = new AppStore({ dataDir: dir, platform: "windows", version: "0.1.0" });
  store.load();
  assert.equal(store.firstRun, true);
  assert.equal(store.state.platform, "windows");
  assert.ok(store.state.logs.some((l) => l.level === "warn"));
});

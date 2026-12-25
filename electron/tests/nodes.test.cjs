const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const nodes = require("../lib/nodes.cjs");
const { AppStore } = require("../lib/store.cjs");

const UUID = "11111111-2222-3333-4444-555555555555";
const UUID2 = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

function link(extra = "", name = "Frankfurt%20Edge") {
  return `vless://${UUID}@edge.example.workers.dev:443?encryption=none&security=tls&sni=edge.example.workers.dev&fp=chrome&type=ws&host=edge.example.workers.dev&path=%2Fmesh${extra}#${name}`;
}

test("parses a full VLESS link", () => {
  const node = nodes.parseVlessLink(link(), { source: "manual" });
  assert.equal(node.address, "edge.example.workers.dev");
  assert.equal(node.port, 443);
  assert.equal(node.uuid, UUID);
  assert.equal(node.path, "/mesh");
  assert.equal(node.host, "edge.example.workers.dev");
  assert.equal(node.sni, "edge.example.workers.dev");
  assert.equal(node.fingerprint, "chrome");
  assert.equal(node.name, "Frankfurt Edge");
  assert.equal(node.source, "manual");
  assert.match(node.id, /^link-/);
});

test("accepts links without optional query params", () => {
  const node = nodes.parseVlessLink(`vless://${UUID}@edge.example.workers.dev:8443`);
  assert.equal(node.port, 8443);
  assert.equal(node.path, "/mesh");
  assert.equal(node.host, "edge.example.workers.dev");
  assert.equal(node.sni, "edge.example.workers.dev");
  assert.equal(node.fingerprint, "chrome");
  assert.equal(node.name, "Edge");
});

test("accepts ws and tls params with encoded path and hash", () => {
  const raw = `vless://${UUID}@edge.example.com:443?type=ws&security=tls&path=%2Fcustom-ws&host=cdn.example.com&sni=front.example.com#My%20Relay`;
  const node = nodes.parseVlessLink(raw);
  assert.equal(node.path, "/custom-ws");
  assert.equal(node.host, "cdn.example.com");
  assert.equal(node.sni, "front.example.com");
  assert.equal(node.name, "My Relay");
});

test("rejects non-VLESS, bad UUID and unsupported transports", () => {
  assert.throws(() => nodes.parseVlessLink("vmess://abc"), /does not look like a VLESS link/);
  assert.throws(() => nodes.parseVlessLink("vless://not-a-uuid@edge.example.com:443"), /valid UUID/);
  assert.throws(() => nodes.parseVlessLink(link().replace("type=ws", "type=tcp")), /Only WebSocket/);
  assert.throws(() => nodes.parseVlessLink(link().replace("security=tls", "security=none")), /Only TLS/);
  assert.throws(() => nodes.parseVlessLink(link().replace(":443", ":70000")), /invalid|port|Invalid/i);
});

test("serializes and re-parses a node", () => {
  const node = nodes.manualToNode({
    name: "Amsterdam Edge",
    address: "ams.example.workers.dev",
    port: 443,
    uuid: UUID2,
    path: "/mesh",
  });
  const raw = nodes.serializeVlessLink(node);
  assert.match(raw, /^vless:\/\/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee@ams\.example\.workers\.dev:443\?/);
  assert.match(raw, /type=ws/);
  assert.match(raw, /security=tls/);
  assert.match(raw, /encryption=none/);
  const again = nodes.parseVlessLink(raw, { source: "manual" });
  assert.equal(again.uuid, node.uuid);
  assert.equal(again.address, node.address);
  assert.equal(again.name, "Amsterdam Edge");
  assert.equal(again.path, "/mesh");
  assert.equal(again.host, "ams.example.workers.dev");
  assert.equal(again.sni, "ams.example.workers.dev");
});

test("manual node defaults path, host and sni", () => {
  const node = nodes.manualToNode({
    name: "Manual Edge",
    address: "manual.example.workers.dev",
    uuid: UUID,
  });
  assert.equal(node.port, 443);
  assert.equal(node.path, "/mesh");
  assert.equal(node.host, "manual.example.workers.dev");
  assert.equal(node.sni, "manual.example.workers.dev");
  assert.equal(node.fingerprint, "chrome");
  assert.equal(node.source, "manual");
  assert.throws(() => nodes.manualToNode({ name: "Bad", address: "localhost", uuid: UUID }), /valid server address/);
  assert.throws(() => nodes.manualToNode({ name: "Bad", address: "a.example.com", uuid: "nope" }), /valid UUID/);
  assert.throws(() => nodes.manualToNode({ name: "Bad", address: "a.example.com", uuid: UUID, port: 0 }), /Port must be/);
});

test("decodes base64 subscriptions, URL-safe and unpadded too", () => {
  const plain = [link("", "One"), link("", "Two")].join("\n");
  const standard = Buffer.from(plain, "utf8").toString("base64");
  const urlSafe = Buffer.from(plain, "utf8").toString("base64url");
  for (const body of [standard, urlSafe, `  ${standard}  \n`, plain]) {
    const decoded = nodes.decodeSubscription(body);
    assert.equal(decoded.nodes.length, 2);
    assert.deepEqual(decoded.nodes.map((n) => n.name), ["One", "Two"]);
    assert.equal(decoded.total, 2);
  }
});

test("subscription decoder skips junk lines and rejects empty input", () => {
  const plain = [link("", "One"), "ss://not-vless"].join("\n");
  const encoded = Buffer.from(plain, "utf8").toString("base64");
  const decoded = nodes.decodeSubscription(encoded);
  assert.equal(decoded.nodes.length, 1);
  assert.equal(decoded.skipped, 1);
  assert.throws(() => nodes.decodeSubscription(""), /empty/);
  assert.throws(() => nodes.decodeSubscription("not base64 and no links"), /No valid VLESS/);
});

test("mergeSubscription replaces only nodes from that subscription", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-merge-"));
  const store = new AppStore({ dataDir: dir, platform: "linux", version: "0.1.0" });
  store.load();
  const manual = nodes.manualToNode({ name: "Manual", address: "m.example.com", uuid: UUID });
  store.state.nodes.push(manual);
  store.state.health[manual.id] = { nodeId: manual.id, status: "online", latencyMs: 12, colo: "FRA", lastChecked: 1, error: null };
  const url = "https://sub.example.com/sub?token=abc";
  const a = nodes.parseVlessLink(link("", "Sub A"), { source: "subscription", subscriptionId: nodes.subscriptionIdFor(url) });
  const b = nodes.parseVlessLink(link("", "Sub B").replace(":443", ":8443"), { source: "subscription", subscriptionId: nodes.subscriptionIdFor(url) });
  nodes.mergeSubscription(store, url, [a]);
  assert.equal(store.state.nodes.length, 3);
  assert.equal(store.state.nodes[0].id, "aether-warp");
  assert.ok(store.state.nodes.some((n) => n.id === manual.id));
  assert.ok(store.state.nodes.some((n) => n.name === "Sub A"));
  assert.equal(store.state.subscriptions.length, 1);
  assert.equal(store.state.subscriptions[0].error, null);

  const c = nodes.parseVlessLink(link("", "Sub C").replace(UUID, UUID2), { source: "subscription", subscriptionId: nodes.subscriptionIdFor(url) });
  nodes.mergeSubscription(store, url, [b, c]);
  assert.equal(store.state.nodes.length, 4);
  assert.equal(store.state.nodes[0].id, "aether-warp");
  assert.ok(store.state.nodes.some((n) => n.id === manual.id));
  assert.ok(!store.state.nodes.some((n) => n.name === "Sub A"));
  assert.deepEqual(store.state.nodes.filter((n) => n.subscriptionId).map((n) => n.name).sort(), ["Sub B", "Sub C"]);
  assert.equal(store.state.subscriptions.length, 1);
  assert.equal(store.state.health[a.id], undefined);
  assert.ok(store.state.health[b.id]);
});

test("normalizeBuiltinNode handles links and objects", () => {
  const fromLink = nodes.normalizeBuiltinNode(link("", "Builtin"), 1000);
  assert.equal(fromLink.source, "builtin");
  assert.equal(fromLink.name, "Builtin");
  assert.match(fromLink.id, /^builtin-/);
  const fromObj = nodes.normalizeBuiltinNode({ name: "Obj", address: "o.example.com", uuid: UUID }, 2000);
  assert.equal(fromObj.source, "builtin");
  assert.equal(fromObj.path, "/mesh");
  assert.equal(fromObj.port, 443);
});

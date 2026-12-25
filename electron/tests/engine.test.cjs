const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { buildConfig, checkConfig, findBinary, binName, cleanConfig } = require("../lib/engine.cjs");

const UUID = "11111111-2222-3333-4444-555555555555";
const node = {
  id: "link-test",
  name: "Frankfurt Edge",
  address: "edge.example.workers.dev",
  port: 443,
  uuid: UUID,
  path: "/mesh",
  host: "edge.example.workers.dev",
  sni: "edge.example.workers.dev",
  fingerprint: "chrome",
  source: "manual",
  createdAt: 1,
};

function withEnv(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

test("finds the bundled sing-box binary", () => {
  const bin = findBinary();
  assert.equal(fs.existsSync(bin), true);
  assert.equal(bin.endsWith(binName()), true);
});

test("TUN config has the right inbound, TLS and DNS settings", () => {
  const cfg = buildConfig(node, { killSwitch: true, dns: "cloudflare" }, { proxyOnly: false });
  assert.equal(cfg.inbounds[0].type, "tun");
  assert.equal(cfg.inbounds[0].auto_route, true);
  assert.equal(cfg.inbounds[0].strict_route, true);
  assert.equal(cfg.inbounds[0].address, "172.19.0.1/30");
  assert.equal(cfg.outbounds[0].type, "vless");
  assert.equal(cfg.outbounds[0].server, "edge.example.workers.dev");
  assert.equal(cfg.outbounds[0].server_port, 443);
  assert.equal(cfg.outbounds[0].uuid, UUID);
  assert.equal(cfg.outbounds[0].tls.enabled, true);
  assert.equal(cfg.outbounds[0].tls.server_name, "edge.example.workers.dev");
  assert.equal(cfg.outbounds[0].tls.utls.fingerprint, "chrome");
  assert.deepEqual(cfg.outbounds[0].tls.alpn, ["http/1.1"]);
  assert.equal(cfg.outbounds[0].transport.type, "ws");
  assert.equal(cfg.outbounds[0].transport.path, "/mesh");
  assert.equal(cfg.outbounds[0].transport.headers.Host, "edge.example.workers.dev");
  assert.equal(cfg.dns.servers[0].server, "1.1.1.1");
  assert.equal(cfg.dns.servers[0].detour, "proxy");
  assert.equal(cfg.route.default_domain_resolver, "remote");
  assert.equal(cfg.experimental.clash_api.external_controller, "127.0.0.1:9099");
  assert.ok(cfg.experimental.clash_api.secret.length >= 16);
});

test("google DNS and kill switch off are reflected in config", () => {
  const cfg = buildConfig(node, { killSwitch: false, dns: "google" }, { proxyOnly: false });
  assert.equal(cfg.inbounds[0].strict_route, false);
  assert.equal(cfg.dns.servers[0].server, "8.8.8.8");
});

test("proxy-only config exposes a loopback mixed inbound", () => {
  const cfg = buildConfig(node, { killSwitch: true, dns: "cloudflare" }, { proxyOnly: true, proxyPort: 17890, clashPort: 19099 });
  assert.equal(cfg.inbounds.length, 1);
  assert.equal(cfg.inbounds[0].type, "mixed");
  assert.equal(cfg.inbounds[0].listen, "127.0.0.1");
  assert.equal(cfg.inbounds[0].listen_port, 17890);
  assert.equal(cfg.experimental.clash_api.external_controller, "127.0.0.1:19099");
});

test("local ws test toggle disables TLS in the outbound", (t) => {
  withEnv(t, "MESH_WS_SCHEME", "ws");
  const cfg = buildConfig(node, { killSwitch: true, dns: "cloudflare" }, { proxyOnly: true });
  assert.equal(cfg.outbounds[0].tls.enabled, false);
  assert.equal(cfg.outbounds[0].transport.type, "ws");
});

test("bundled sing-box accepts generated configs", (t) => {
  withEnv(t, "MESH_WS_SCHEME", undefined);
  withEnv(t, "MESH_TLS", undefined);
  const tunCfg = buildConfig(node, { killSwitch: true, dns: "cloudflare" }, { proxyOnly: false, clashSecret: "test-secret" });
  const tunCheck = checkConfig(tunCfg);
  assert.equal(tunCheck.ok, true, tunCheck.output);

  const proxyCfg = buildConfig(node, { killSwitch: true, dns: "google" }, { proxyOnly: true, proxyPort: 17890, clashPort: 19099, clashSecret: "test-secret" });
  const proxyCheck = checkConfig(proxyCfg);
  assert.equal(proxyCheck.ok, true, proxyCheck.output);

  withEnv(t, "MESH_WS_SCHEME", "ws");
  const localCfg = buildConfig(node, { killSwitch: true, dns: "cloudflare" }, { proxyOnly: true, proxyPort: 17890, clashPort: 19099, clashSecret: "test-secret" });
  const localCheck = checkConfig(localCfg);
  assert.equal(localCheck.ok, true, localCheck.output);
});

test("cleanConfig returns a detached copy", () => {
  const cfg = buildConfig(node, { killSwitch: true, dns: "cloudflare" }, { proxyOnly: true });
  const copy = cleanConfig(cfg);
  copy.outbounds[0].server = "changed.example.com";
  assert.equal(cfg.outbounds[0].server, "edge.example.workers.dev");
});

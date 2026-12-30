const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const {
  Engine,
  buildConfig,
  checkConfig,
  findBinary,
  binName,
  cleanConfig,
  findAetherBinary,
  buildAetherArgs,
  parseColo,
  aetherLogTail,
  aetherDataDir,
  masqueConfigPath,
  lastConnPath,
  peerStatePath,
  isPeerAddress,
  parseLastPeer,
  readLastPeer,
  readPinnedPeer,
  rememberPinnedPeer,
  PEER_READY_TIMEOUT_MS,
  WARP_READY_TIMEOUT_MS,
} = require("../lib/engine.cjs");
const {
  WARP_COUNTRIES,
  parseAetherExit,
  usesPsiphon,
  usesPlainMasque,
  findPsiphonBinary,
  PEER_FRESH_MS,
  forgetPinnedPeer,
} = require("../lib/aether.cjs");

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
const warpNode = {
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
  assert.equal(cfg.inbounds[0].mtu, 1280);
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
  // Relays resolve through Google because Workers block Cloudflare IPs.
  assert.equal(cfg.dns.servers[0].server, "8.8.8.8");
  assert.equal(cfg.dns.servers[0].detour, "proxy");
  assert.equal(cfg.dns.final, "remote");
  assert.equal(cfg.dns.strategy, "ipv4_only");
  assert.equal(cfg.route.default_domain_resolver, "remote");
  assert.equal(cfg.route.auto_detect_interface, true);
  assert.equal(cfg.route.find_process, undefined);
  assert.equal(cfg.inbounds.length, 1);
  assert.deepEqual(cfg.route.rules, [
    { action: "hijack-dns", port: 53 },
    { action: "sniff", network: "tcp", port: [443, 853] },
    {
      action: "reject",
      network: "tcp",
      port: [443, 853],
      domain_suffix: [
        "cloudflare-dns.com",
        "one.one.one.one",
        "dns.quad9.net",
        "opendns.com",
        "dns.adguard.com",
        "dns.adguard-dns.com",
        "dns.nextdns.io",
        "dns.controld.com",
      ],
    },
    {
      action: "reject",
      network: "tcp",
      port: [443, 853],
      ip_cidr: [
        "1.1.1.1/32",
        "1.0.0.1/32",
        "9.9.9.9/32",
        "149.112.112.112/32",
        "208.67.222.222/32",
        "208.67.220.220/32",
        "94.140.14.14/32",
        "94.140.15.15/32",
      ],
    },
    { ip_is_private: true, outbound: "direct" },
    { network: "udp", action: "reject" },
    { ip_version: 6, action: "reject" },
  ]);
  assert.equal(cfg.experimental.clash_api.external_controller, "127.0.0.1:9099");
  assert.ok(cfg.experimental.clash_api.secret.length >= 16);
});

test("TUN config adds a loopback probe inbound and keeps Aether traffic direct", () => {
  const relay = buildConfig(
    node,
    { killSwitch: true, dns: "cloudflare" },
    { proxyOnly: false, probePort: 19877, clashPort: 19099, clashSecret: "test-secret" },
  );
  assert.equal(relay.inbounds.length, 2);
  assert.deepEqual(relay.inbounds[1], {
    type: "mixed",
    tag: "mixed-in",
    listen: "127.0.0.1",
    listen_port: 19877,
  });
  assert.equal(relay.route.auto_detect_interface, true);
  assert.equal(relay.route.find_process, undefined);
  assert.deepEqual(relay.route.rules.slice(0, 1), [{ action: "hijack-dns", port: 53 }]);
  assert.deepEqual(relay.route.rules.slice(4), [
    { ip_is_private: true, outbound: "direct" },
    { network: "udp", action: "reject" },
    { ip_version: 6, action: "reject" },
  ]);
  assert.ok(checkConfig(relay).ok);

  const warp = buildConfig(
    warpNode,
    { killSwitch: true, dns: "cloudflare" },
    { proxyOnly: false, aetherPort: 19876, probePort: 19878, clashPort: 19099, clashSecret: "test-secret" },
  );
  assert.equal(warp.inbounds.length, 2);
  assert.equal(warp.inbounds[0].mtu, 1280);
  assert.equal(warp.inbounds[1].tag, "mixed-in");
  assert.equal(warp.inbounds[1].listen_port, 19878);
  assert.equal(warp.route.auto_detect_interface, true);
  assert.equal(warp.route.find_process, true);
  assert.deepEqual(warp.route.rules[0], {
    process_name: ["aether", "aether.exe", "psiphon-tunnel-core", "psiphon-tunnel-core.exe", "lyrebird", "lyrebird.exe"],
    outbound: "direct",
  });
  assert.deepEqual(warp.route.rules[1], { action: "hijack-dns", port: 53 });
  assert.deepEqual(warp.route.rules[2], { ip_is_private: true, outbound: "direct" });
  assert.deepEqual(warp.route.rules[3], { network: "udp", port: 443, action: "reject" });
  assert.deepEqual(warp.route.rules[4], { ip_version: 6, action: "reject" });
  assert.equal(warp.dns.strategy, "ipv4_only");
  const check = checkConfig(warp);
  assert.equal(check.ok, true, check.output);

  const proxy = buildConfig(
    warpNode,
    { killSwitch: true, dns: "cloudflare" },
    { proxyOnly: true, aetherPort: 19876, proxyPort: 17890, clashPort: 19099, clashSecret: "test-secret" },
  );
  assert.equal(proxy.inbounds.length, 1);
  assert.equal(proxy.inbounds[0].listen_port, 17890);
  assert.equal(proxy.route.find_process, undefined);
  assert.equal(proxy.route.rules.some((rule) => rule.process_name), false);
  assert.deepEqual(proxy.route.rules, [
    { action: "hijack-dns", port: 53 },
    { ip_is_private: true, outbound: "direct" },
    { network: "udp", port: 443, action: "reject" },
    { ip_version: 6, action: "reject" },
  ]);
  assert.equal(checkConfig(proxy).ok, true);
});

test("WARP rejects QUIC but keeps other UDP path available", () => {
  const cfg = buildConfig(
    warpNode,
    { killSwitch: true, dns: "cloudflare" },
    { proxyOnly: false, aetherPort: 19876, proxyPort: 17890, clashPort: 19099, clashSecret: "test-secret" },
  );
  assert.deepEqual(cfg.route.rules.slice(1), [
    { action: "hijack-dns", port: 53 },
    { ip_is_private: true, outbound: "direct" },
    { network: "udp", port: 443, action: "reject" },
    { ip_version: 6, action: "reject" },
  ]);
  // No blanket UDP reject for WARP.
  assert.equal(cfg.route.rules.some((r) => r.network === "udp" && !r.port && r.action === "reject"), false);
});

test("relay rejects all UDP because Workers are TCP-only", () => {
  const cfg = buildConfig(node, { killSwitch: true, dns: "cloudflare" }, { proxyOnly: true, proxyPort: 17890, clashPort: 19099, clashSecret: "test-secret" });
  assert.deepEqual(cfg.route.rules, [
    { action: "hijack-dns", port: 53 },
    { action: "sniff", network: "tcp", port: [443, 853] },
    {
      action: "reject",
      network: "tcp",
      port: [443, 853],
      domain_suffix: [
        "cloudflare-dns.com",
        "one.one.one.one",
        "dns.quad9.net",
        "opendns.com",
        "dns.adguard.com",
        "dns.adguard-dns.com",
        "dns.nextdns.io",
        "dns.controld.com",
      ],
    },
    {
      action: "reject",
      network: "tcp",
      port: [443, 853],
      ip_cidr: [
        "1.1.1.1/32",
        "1.0.0.1/32",
        "9.9.9.9/32",
        "149.112.112.112/32",
        "208.67.222.222/32",
        "208.67.220.220/32",
        "94.140.14.14/32",
        "94.140.15.15/32",
      ],
    },
    { ip_is_private: true, outbound: "direct" },
    { network: "udp", action: "reject" },
    { ip_version: 6, action: "reject" },
  ]);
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

test("finds the bundled Aether v2.5.0 binary", (t) => {
  let bin;
  try {
    bin = findAetherBinary();
  } catch (err) {
    if (/Aether WARP engine is missing/.test(err?.message || "")) {
      return t.skip("Aether binary is not fetched locally.");
    }
    throw err;
  }
  if (!fs.existsSync(bin)) return t.skip("Aether binary is not fetched locally.");
  const result = spawnSync(bin, ["-v"], { encoding: "utf8", timeout: 15000 });
  const output = `${result.stdout || ""}${result.stderr || ""}`;
  assert.equal(result.status, 0, output);
  assert.match(output.toLowerCase(), /aether/);
  assert.ok(output.includes("2.5.0"), output);
});

test("missing Aether binary reports a clear connect error", (t) => {
  withEnv(t, "MESH_AETHER_PATH", path.join(__dirname, "no-such-aether"));
  const originalExists = fs.existsSync;
  fs.existsSync = () => false;
  t.after(() => { fs.existsSync = originalExists; });
  assert.throws(() => findAetherBinary(), /WARP engine is missing\. Reinstall Mesh VPN or add a relay\./);
});

test("WARP config routes through Aether SOCKS5 and passes sing-box check for TUN and proxy-only", () => {
  for (const proxyOnly of [false, true]) {
    const cfg = buildConfig(
      warpNode,
      { killSwitch: true, dns: "cloudflare" },
      { proxyOnly, aetherPort: 19876, proxyPort: 17890, clashPort: 19099, clashSecret: "test-secret" },
    );
    assert.equal(cfg.outbounds[0].type, "socks");
    assert.equal(cfg.outbounds[0].tag, "proxy");
    assert.equal(cfg.outbounds[0].server, "127.0.0.1");
    assert.equal(cfg.outbounds[0].server_port, 19876);
    assert.equal(cfg.outbounds[0].version, "5");
    assert.equal(cfg.inbounds[0].type, proxyOnly ? "mixed" : "tun");
    assert.equal(cfg.inbounds[0].strict_route ?? undefined, proxyOnly ? undefined : true);
    assert.equal(cfg.dns.servers[0].detour, "proxy");
    assert.equal(cfg.dns.servers[0].server, "1.1.1.1");
    assert.equal(cfg.route.final, "proxy");
    assert.equal(cfg.route.auto_detect_interface, true);
    if (proxyOnly) {
      assert.equal(cfg.route.find_process, undefined);
      assert.equal(cfg.route.rules.some((rule) => rule.process_name), false);
    } else {
      assert.equal(cfg.route.find_process, true);
      assert.deepEqual(cfg.route.rules[0], {
        process_name: ["aether", "aether.exe", "psiphon-tunnel-core", "psiphon-tunnel-core.exe", "lyrebird", "lyrebird.exe"],
        outbound: "direct",
      });
    }
    assert.equal(cfg.experimental.clash_api.external_controller, "127.0.0.1:19099");
    assert.equal(cfg.experimental.clash_api.secret, "test-secret");
    const check = checkConfig(cfg);
    assert.equal(check.ok, true, check.output);
  }
});

test("Aether args, paths and WARP timeout match the contract", (t) => {
  const args = buildAetherArgs({ port: 19876, configPath: "/tmp/mesh/aether/warp-masque.toml", country: "GB" });
  assert.deepEqual(args, [
    "--gool",
    "--turbo",
    "-4",
    "--quick-reconnect",
    "--no-data-check",
    "--exit-loc",
    "GB",
    "--nat64",
    "GB",
    "--bind",
    "127.0.0.1:19876",
    "--masque-config",
    "/tmp/mesh/aether/warp-masque.toml",
    "--log-level",
    "info",
  ]);
  const psiphonArgs = buildAetherArgs({
    port: 19876,
    configPath: "/tmp/mesh/aether/warp-masque.toml",
    country: "DE",
    psiphonBin: "/opt/aether/pt/psiphon-tunnel-core",
  });
  assert.equal(psiphonArgs.includes("--nat64"), false);
  assert.equal(psiphonArgs[psiphonArgs.indexOf("--exit-loc") + 1], "DE");
  assert.equal(psiphonArgs[psiphonArgs.indexOf("--handshake-via") + 1], "DE");
  assert.equal(psiphonArgs[psiphonArgs.indexOf("--psiphon-bin") + 1], "/opt/aether/pt/psiphon-tunnel-core");
  assert.equal(psiphonArgs[psiphonArgs.indexOf("--bind") + 1], "127.0.0.1:19876");
  const irArgs = buildAetherArgs({
    port: 19876,
    configPath: "/tmp/mesh/aether/warp-masque.toml",
    country: "IR",
  });
  assert.equal(irArgs[0], "--masque");
  assert.equal(irArgs.includes("--gool"), false);
  assert.equal(irArgs.includes("--nat64"), false);
  assert.equal(irArgs.includes("--handshake-via"), false);
  assert.equal(irArgs[irArgs.indexOf("--exit-loc") + 1], "IR");
  assert.equal(irArgs[irArgs.indexOf("--bind") + 1], "127.0.0.1:19876");
  const defaultArgs = buildAetherArgs({ port: 19876, configPath: "/tmp/mesh/aether/warp-masque.toml" });
  assert.equal(defaultArgs[defaultArgs.indexOf("--exit-loc") + 1], "NL");
  assert.equal(defaultArgs[defaultArgs.indexOf("--nat64") + 1], "NL");
  assert.equal(aetherDataDir("/tmp/mesh"), path.join("/tmp/mesh", "aether"));
  assert.equal(masqueConfigPath("/tmp/mesh"), path.join("/tmp/mesh", "aether", "warp-masque.toml"));
  assert.equal(lastConnPath("/tmp/mesh"), path.join("/tmp/mesh", "aether", "warp-masque-lastconn.toml"));
  assert.equal(WARP_READY_TIMEOUT_MS, 90000);
  assert.equal(PEER_READY_TIMEOUT_MS, 6500);
  const peerArgs = buildAetherArgs({
    port: 19876,
    configPath: "/tmp/mesh/aether/warp-masque.toml",
    country: "IR",
    peer: "162.159.199.1:8443",
  });
  assert.equal(peerArgs[peerArgs.indexOf("--peer") + 1], "162.159.199.1:8443");
  assert.equal(peerArgs[peerArgs.indexOf("--startup-secs") + 1], "6");
  assert.equal(peerArgs[peerArgs.indexOf("--exit-loc") + 1], "IR");
  // Every exit keeps the end-to-end exit check and drops only Aether's
  // duplicate data-plane probes, which is where the warm-connect time went.
  for (const variant of [args, psiphonArgs, irArgs, defaultArgs, peerArgs]) {
    assert.equal(variant.includes("--no-data-check"), true);
    assert.equal(variant[variant.indexOf("--exit-loc") + 1].length, 2);
  }
  assert.throws(
    () => buildAetherArgs({ port: 19876, configPath: "x", country: "IR", peer: "not-an-ip:443" }),
    /Aether peer must be an ip:port address/,
  );
  assert.equal(isPeerAddress("162.159.199.1:8443"), true);
  assert.equal(isPeerAddress("[2606:4700::1]:8443"), true);
  assert.equal(isPeerAddress("1.2.3.4:0"), false);
  assert.equal(isPeerAddress("1.2.3.999:443"), false);
  assert.equal(
    parseLastPeer('peer = "162.159.199.1:8443"\nprofile = "firewall"\ncarrier = "masque-h3"\n'),
    "162.159.199.1:8443",
  );
  assert.equal(parseLastPeer('profile = "firewall"\n'), null);
  assert.equal(parseLastPeer('peer = "bad"\n'), null);
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-peer-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, "aether"), { recursive: true });
    assert.equal(readLastPeer(dir), null);
    fs.writeFileSync(lastConnPath(dir), 'peer = "162.159.199.1:8443"\n');
    assert.equal(readLastPeer(dir), "162.159.199.1:8443");
    assert.equal(peerStatePath(dir), path.join(dir, "aether", "mesh-peer.json"));
    // A fresh lastconn without a sidecar still pins. An old one never does.
    const now = Date.now();
    assert.equal(readPinnedPeer(dir, "NL", now), "162.159.199.1:8443");
    assert.equal(readPinnedPeer(dir, "NL", now + PEER_FRESH_MS + 1000), null);
    fs.utimesSync(lastConnPath(dir), new Date(now - PEER_FRESH_MS - 1000), new Date(now - PEER_FRESH_MS - 1000));
    assert.equal(readPinnedPeer(dir, "NL", now), null);
    fs.writeFileSync(lastConnPath(dir), 'peer = "162.159.199.1:8443"\n');
    assert.equal(readPinnedPeer(dir, "NL", now), "162.159.199.1:8443");
    assert.equal(rememberPinnedPeer(dir, "NL"), "162.159.199.1:8443");
    assert.equal(readPinnedPeer(dir, "NL"), "162.159.199.1:8443");
    assert.equal(readPinnedPeer(dir, "IR"), null);
    fs.writeFileSync(lastConnPath(dir), 'peer = "162.159.199.2:8443"\n');
    assert.equal(readPinnedPeer(dir, "NL"), null);
    assert.equal(rememberPinnedPeer(dir, "IR"), "162.159.199.2:8443");
    assert.equal(readPinnedPeer(dir, "IR"), "162.159.199.2:8443");
    // A failed pin clears both the sidecar and lastconn so the retry is fresh.
    forgetPinnedPeer(dir);
    assert.equal(readLastPeer(dir), null);
    assert.equal(readPinnedPeer(dir, "IR"), null);
    fs.writeFileSync(lastConnPath(dir), "x".repeat(5000));
    assert.equal(readLastPeer(dir), null);
  }
  assert.throws(() => buildAetherArgs({ port: 0, configPath: "x" }), /valid loopback SOCKS port/);
  assert.throws(
    () => buildAetherArgs({ port: 19876, configPath: "x", country: "DE" }),
    /WARP helper is missing\. Reinstall Mesh VPN or pick NL, GB, FI, US or IR\./,
  );
  assert.throws(
    () => buildAetherArgs({ port: 19876, configPath: "x", country: "RU" }),
    /Choose a supported WARP exit country\./,
  );
});

test("WARP countries pick NAT64, plain MASQUE or the Psiphon helper and find the helper binary", (t) => {
  assert.equal(WARP_COUNTRIES.length, 27);
  assert.equal(new Set(WARP_COUNTRIES).size, 27);
  assert.equal(usesPsiphon("NL"), false);
  assert.equal(usesPsiphon("IR"), false);
  assert.equal(usesPsiphon("DE"), true);
  assert.equal(usesPsiphon("ID"), true);
  assert.equal(usesPlainMasque("IR"), true);
  assert.equal(usesPlainMasque("NL"), false);
  assert.equal(usesPlainMasque("DE"), false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-psiphon-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, "psiphon-tunnel-core");
  fs.writeFileSync(fake, "fake");
  withEnv(t, "MESH_PSIPHON_PATH", fake);
  assert.equal(findPsiphonBinary("/does/not/exist/aether"), fake);
});

test("parses colo from Aether logs and redacts captured tails", () => {
  assert.equal(parseColo("[info] connected via FRA (warp)"), "FRA");
  assert.equal(parseColo("[info] gool exit: 104.28.192.66, GB via LHR, 505ms to cloudflare, warp on"), "LHR");
  assert.equal(parseColo("[info] connected via fra"), null);
  assert.equal(parseColo("no exit location"), null);
  assert.deepEqual(
    parseAetherExit("[INFO aether::exitloc] [+] masque exit: 104.28.214.168, IR via FRA, 597ms to cloudflare, warp on"),
    { country: "IR", colo: "FRA" },
  );

  const logs = [];
  const colos = [];
  const engine = new Engine({
    dataDir: os.tmpdir(),
    emitLog: (level, message) => logs.push({ level, message }),
    onColo: (colo) => colos.push(colo),
  });
  const secret = "abcdef1234567890abcdef1234567890abcdef12";
  engine.captureAetherOutput(
    `[warn] failed handshake ${UUID} https://sub.example.com/sub?token=mysecret ${secret}\n` +
      "[info] exit location via IAD\n",
  );
  assert.deepEqual(colos, ["IAD"]);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, "warn");
  assert.ok(!logs[0].message.includes(UUID));
  assert.ok(!logs[0].message.includes("sub.example.com"));
  assert.ok(!logs[0].message.includes("mysecret"));
  assert.ok(!logs[0].message.includes(secret));
  assert.ok(!engine.aetherLogBuffer.includes(UUID));
  assert.ok(!aetherLogTail(`error ${UUID} ${secret}`, 200).includes(UUID));
});

test("WARP readiness comes from the Aether listener log line", async () => {
  const engine = new Engine({ dataDir: os.tmpdir() });
  assert.equal(engine.aetherListening, false);
  engine.captureAetherOutput("[2026-12-26T11:29:21.788Z INFO  aether::socks] [+] socks5 server listening on 127.0.0.1:28271\n");
  assert.equal(engine.aetherListening, true);
});

test("Aether exit logs for another country than the pick are ignored", () => {
  const seen = [];
  const engine = new Engine({
    dataDir: os.tmpdir(),
    onColo: (colo, country) => seen.push({ colo, country }),
  });
  engine.exitCountry = "NL";
  engine.captureAetherOutput("[INFO aether::exitloc] [+] gool exit: 104.28.1.1, GB via LHR, 900ms to cloudflare, warp on\n");
  assert.equal(engine.country, null);
  assert.equal(engine.colo, null);
  assert.deepEqual(seen, []);
  engine.captureAetherOutput("[INFO aether::exitloc] [+] gool exit: 104.28.1.2, NL via AMS, 900ms to cloudflare, warp on\n");
  assert.equal(engine.country, "NL");
  assert.equal(engine.colo, "AMS");
  assert.deepEqual(seen, [{ colo: "AMS", country: "NL" }]);
  engine.exitCountry = "IR";
  engine.captureAetherOutput("[INFO aether::exitloc] [+] masque exit: 104.28.214.168, IR via FRA, 597ms to cloudflare, warp on\n");
  assert.equal(engine.country, "IR");
  assert.equal(engine.colo, "FRA");
  assert.deepEqual(seen, [{ colo: "AMS", country: "NL" }, { colo: "FRA", country: "IR" }]);
});

test("Engine start rejects an unsupported WARP exit country", async () => {
  const engine = new Engine({ dataDir: os.tmpdir() });
  await assert.rejects(
    () => engine.start({ node: warpNode, settings: { warpCountry: "RU" } }),
    /Choose a supported WARP exit country\./,
  );
});

function writeScript(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

const TUN_DENIED_CORE = `#!/bin/sh
echo 'FATAL: start service: start inbound: start inbound/tun[tun-in]: configure tun interface: open tun: TUNSETIFF: operation not permitted' >&2
exit 1
`;

const FAKE_CORE_SERVER = `#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
const args = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(args[args.indexOf("-c") + 1], "utf8"));
const port = Number(config.experimental.clash_api.external_controller.split(":")[1]);
const marker = process.env.MESH_FAKE_CORE_MARKER;
if (marker) fs.writeFileSync(marker, process.argv[1]);
const spawnMarker = process.env.MESH_FAKE_CORE_SPAWN_MARKER;
if (spawnMarker) fs.writeFileSync(spawnMarker, String(Date.now()));
const server = http.createServer((req, res) => {
  if (req.url === "/version" || req.url === "/connections") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ version: "1.14.11", uploadTotal: 0, downloadTotal: 0 }));
  } else {
    res.writeHead(404);
    res.end();
  }
});
server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));
`;

const AETHER_ALIVE = `#!/bin/sh
exec sleep 5
`;

const AETHER_EXIT_3 = `#!/bin/sh
echo "aether failed to start" >&2
exit 3
`;

// Stands in for an Aether that is ready the moment it starts, so a fixed wait
// in front of the core shows up in the spawn timestamps instead of hiding
// behind a real handshake.
const AETHER_FAST_READY = `#!/usr/bin/env node
const fs = require("node:fs");
const marker = process.env.MESH_AETHER_SPAWN_MARKER;
if (marker) fs.writeFileSync(marker, String(Date.now()));
process.stdout.write("[+] socks5 server listening on 127.0.0.1:1080\\n");
setInterval(() => {}, 60000);
`;

function fakeLinuxTun(overrides = {}) {
  return {
    canElevate: () => false,
    preparedBinary: () => null,
    prepareTunBinary: async () => null,
    ...overrides,
  };
}

test("TUNSETIFF failure reports admin rights instead of Aether SIGTERM", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-tun-perm-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir);
  const singBox = writeScript(binDir, "sing-box", TUN_DENIED_CORE);
  const aether = writeScript(binDir, "aether", AETHER_ALIVE);
  withEnv(t, "MESH_SINGBOX_PATH", singBox);
  withEnv(t, "MESH_AETHER_PATH", aether);
  const engine = new Engine({ dataDir: dir, linuxTun: fakeLinuxTun() });
  t.after(() => engine.stop());

  await assert.rejects(
    () => engine.start({ node: warpNode, settings: { warpCountry: "NL" }, proxyOnly: false, clashPort: 19091 }),
    (err) => {
      assert.equal(err.message, "Tunnel needs admin rights once. Approve the prompt or use proxy-only mode.");
      assert.doesNotMatch(err.message, /TUNSETIFF|SIGTERM|stopped before the tunnel was ready/);
      return true;
    },
  );
  assert.equal(engine.usedPeer, false);
  assert.equal(engine.child, null);
  assert.equal(engine.aetherChild, null);
});

test("Linux TUN elevation retries with the prepared core binary", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-tun-elev-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = writeScript(dir, "sing-box", TUN_DENIED_CORE);
  const prepared = writeScript(dir, "sing-box-prepared", FAKE_CORE_SERVER);
  const marker = path.join(dir, "core-marker.txt");
  withEnv(t, "MESH_SINGBOX_PATH", source);
  withEnv(t, "MESH_FAKE_CORE_MARKER", marker);
  let prepareCalls = 0;
  const engine = new Engine({
    dataDir: dir,
    linuxTun: fakeLinuxTun({
      canElevate: () => true,
      prepareTunBinary: async ({ source: src, dataDir }) => {
        prepareCalls += 1;
        assert.equal(src, source);
        assert.equal(dataDir, dir);
        return prepared;
      },
    }),
  });
  t.after(() => engine.stop());

  const meta = await engine.start({ node, settings: {}, proxyOnly: false, clashPort: 19092 });
  assert.equal(meta.mode, "tun");
  assert.equal(prepareCalls, 1);
  assert.equal(fs.readFileSync(marker, "utf8"), prepared);
  assert.equal(engine.isRunning(), true);
});

test("Failed TUN elevation reports admin rights and the setup failure", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-tun-cancel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir);
  const singBox = writeScript(binDir, "sing-box", TUN_DENIED_CORE);
  const aether = writeScript(binDir, "aether", AETHER_ALIVE);
  withEnv(t, "MESH_SINGBOX_PATH", singBox);
  withEnv(t, "MESH_AETHER_PATH", aether);
  let prepareCalls = 0;
  const engine = new Engine({
    dataDir: dir,
    linuxTun: fakeLinuxTun({
      canElevate: () => true,
      prepareTunBinary: async () => {
        prepareCalls += 1;
        throw new Error("Permission prompt was dismissed.");
      },
    }),
  });
  t.after(() => engine.stop());

  await assert.rejects(
    () => engine.start({ node: warpNode, settings: { warpCountry: "NL" }, proxyOnly: false, clashPort: 19093 }),
    (err) => {
      assert.equal(err.message, "Tunnel needs admin rights once. Approve the prompt or use proxy-only mode.");
      assert.doesNotMatch(err.message, /Permission prompt was dismissed|SIGTERM/);
      return true;
    },
  );
  assert.equal(engine.usedPeer, false);
  assert.equal(prepareCalls, 1);
  assert.equal(engine.child, null);
  assert.equal(engine.aetherChild, null);
});

test("Prepared TUN binary found on first try skips elevation", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-tun-ready-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = writeScript(dir, "sing-box", TUN_DENIED_CORE);
  const prepared = writeScript(dir, "sing-box-prepared", FAKE_CORE_SERVER);
  const marker = path.join(dir, "core-marker.txt");
  withEnv(t, "MESH_SINGBOX_PATH", source);
  withEnv(t, "MESH_FAKE_CORE_MARKER", marker);
  let prepareCalls = 0;
  const engine = new Engine({
    dataDir: dir,
    linuxTun: fakeLinuxTun({
      canElevate: () => true,
      preparedBinary: (src, dataDir) => {
        assert.equal(src, source);
        assert.equal(dataDir, dir);
        return prepared;
      },
      prepareTunBinary: async () => {
        prepareCalls += 1;
        return prepared;
      },
    }),
  });
  t.after(() => engine.stop());

  const meta = await engine.start({ node, settings: {}, proxyOnly: false, clashPort: 19094 });
  assert.equal(meta.mode, "tun");
  assert.equal(prepareCalls, 0);
  assert.equal(fs.readFileSync(marker, "utf8"), prepared);
});

test("Aether early exit reports its own exit code, not SIGTERM", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-aether-exit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir);
  const singBox = writeScript(binDir, "sing-box", FAKE_CORE_SERVER);
  const aether = writeScript(binDir, "aether", AETHER_EXIT_3);
  withEnv(t, "MESH_SINGBOX_PATH", singBox);
  withEnv(t, "MESH_AETHER_PATH", aether);
  const engine = new Engine({ dataDir: dir, linuxTun: fakeLinuxTun() });
  t.after(() => engine.stop());

  await assert.rejects(
    () => engine.start({ node: warpNode, settings: { warpCountry: "NL" }, proxyOnly: false, clashPort: 19095 }),
    (err) => {
      assert.equal(err.message, "WARP engine stopped before the tunnel was ready.");
      assert.doesNotMatch(err.message, /SIGTERM/);
      return true;
    },
  );
  assert.equal(engine.child, null);
  assert.equal(engine.aetherChild, null);
});

test("WARP timeout with Aether alive reports did not start in time", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-aether-timeout-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir);
  const singBox = writeScript(binDir, "sing-box", FAKE_CORE_SERVER);
  const aether = writeScript(binDir, "aether", AETHER_ALIVE);
  withEnv(t, "MESH_SINGBOX_PATH", singBox);
  withEnv(t, "MESH_AETHER_PATH", aether);
  const engine = new Engine({ dataDir: dir, warpReadyTimeoutMs: 1500, linuxTun: fakeLinuxTun() });
  t.after(() => engine.stop());

  await assert.rejects(
    () => engine.start({ node: warpNode, settings: { warpCountry: "NL" }, proxyOnly: false, clashPort: 19096 }),
    (err) => {
      assert.equal(err.message, "WARP did not start in time. Try again.");
      assert.doesNotMatch(err.message, /SIGTERM/);
      return true;
    },
  );
  assert.equal(engine.child, null);
  assert.equal(engine.aetherChild, null);
});

test("Aether and the core start together with no fixed head start", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-head-start-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir);
  const aetherMarker = path.join(dir, "aether-spawn.txt");
  const coreMarker = path.join(dir, "core-spawn.txt");
  const aether = writeScript(binDir, "aether", AETHER_FAST_READY);
  const singBox = writeScript(binDir, "sing-box", FAKE_CORE_SERVER);
  withEnv(t, "MESH_SINGBOX_PATH", singBox);
  withEnv(t, "MESH_AETHER_PATH", aether);
  withEnv(t, "MESH_AETHER_SPAWN_MARKER", aetherMarker);
  withEnv(t, "MESH_FAKE_CORE_SPAWN_MARKER", coreMarker);
  withEnv(t, "MESH_CLASH_PORT", "19181");
  const engine = new Engine({ dataDir: dir, linuxTun: fakeLinuxTun() });
  t.after(() => engine.stop());

  const meta = await engine.start({ node: warpNode, settings: { warpCountry: "NL" }, proxyOnly: true });
  assert.equal(meta.mode, "proxy");
  assert.equal(engine.isRunning(), true);
  const aetherAt = Number(fs.readFileSync(aetherMarker, "utf8"));
  const coreAt = Number(fs.readFileSync(coreMarker, "utf8"));
  assert.ok(Number.isFinite(aetherAt) && aetherAt > 0, "the fake Aether never started");
  assert.ok(Number.isFinite(coreAt) && coreAt > 0, "the fake core never started");
  // The core used to sit behind a fixed 300ms Aether head start. It has to
  // boot alongside Aether now, well inside that window.
  const gap = coreAt - aetherAt;
  assert.ok(gap < 250, `the core started ${gap}ms after Aether`);
});

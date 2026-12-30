// Aether WARP wrapper. v2.5.0 speaks MASQUE to Cloudflare and exposes a local
// SOCKS5 port for sing-box. IR uses plain MASQUE like the first build, so it
// exits in Iran. Every other country runs gool (WireGuard inside MASQUE):
// NL, GB, FI and US with NAT64, the rest with the bundled Psiphon helper.

const fs = require("node:fs");
const path = require("node:path");
const { tail } = require("./redact.cjs");

const AETHER_COLO_RE = /\bvia\s+([A-Z]{3})\b/;
const AETHER_EXIT_RE = /\b(?:gool|masque) exit:\s*[^,\s]+,\s*([A-Z]{2})\s+via\s+([A-Z]{3})\b/;
const LASTCONN_FILE = "warp-masque-lastconn.toml";
const PEER_STATE_FILE = "mesh-peer.json";
const PEER_STARTUP_SECS = 6;
// lastconn has no country tag. I only trust it as a pin when it was written
// recently, so an old gateway can't stall a warm connect.
const PEER_FRESH_MS = 30 * 60 * 1000;
const MAX_PEER_FILE_BYTES = 4096;
const MISSING_ERROR = "WARP engine is missing. Reinstall Mesh VPN or add a relay.";
const PSIPHON_MISSING_ERROR = "WARP helper is missing. Reinstall Mesh VPN or pick NL, GB, FI, US or IR.";
const NAT64_COUNTRIES = Object.freeze(["NL", "GB", "FI", "US"]);
const PLAIN_COUNTRIES = Object.freeze(["IR"]);
// Tested from Iran with the Psiphon handshake helper.
const PSIPHON_COUNTRIES = Object.freeze([
  "DE", "FR", "SE", "PL", "ES", "IT", "AT", "CH", "BE", "CZ", "DK", "NO",
  "RO", "IE", "LT", "RS", "CA", "AU", "SG", "JP", "IN", "ID",
]);
const WARP_COUNTRIES = Object.freeze([...NAT64_COUNTRIES, ...PLAIN_COUNTRIES, ...PSIPHON_COUNTRIES]);
const DEFAULT_WARP_COUNTRY = "NL";
const WARP_COUNTRY_ERROR = "Choose a supported WARP exit country.";

function isWarpCountry(value) {
  return typeof value === "string" && WARP_COUNTRIES.includes(value);
}

function usesPsiphon(value) {
  return typeof value === "string" && PSIPHON_COUNTRIES.includes(value);
}

function usesPlainMasque(value) {
  return typeof value === "string" && PLAIN_COUNTRIES.includes(value);
}

function psiphonBinName() {
  return process.platform === "win32" ? "psiphon-tunnel-core.exe" : "psiphon-tunnel-core";
}

function findPsiphonBinary(aetherBinary) {
  const candidates = [];
  if (process.env.MESH_PSIPHON_PATH) candidates.push(process.env.MESH_PSIPHON_PATH);
  if (aetherBinary) {
    const beside = path.join(path.dirname(aetherBinary), "pt");
    candidates.push(path.join(beside, psiphonBinName()), path.join(beside, "psiphon-tunnel-core"));
  }
  if (process.resourcesPath) {
    const beside = path.join(process.resourcesPath, "bin", "pt");
    candidates.push(path.join(beside, psiphonBinName()), path.join(beside, "psiphon-tunnel-core"));
  }
  const local = path.join(__dirname, "..", "..", "resources", "bin", "pt");
  candidates.push(path.join(local, psiphonBinName()), path.join(local, "psiphon-tunnel-core"));
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  throw new Error(PSIPHON_MISSING_ERROR);
}

function aetherBinName() {
  return process.platform === "win32" ? "aether.exe" : "aether";
}

function findAetherBinary() {
  const candidates = [];
  if (process.env.MESH_AETHER_PATH) candidates.push(process.env.MESH_AETHER_PATH);
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, "bin", aetherBinName()));
  candidates.push(path.join(__dirname, "..", "..", "resources", "bin", aetherBinName()));
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  throw new Error(MISSING_ERROR);
}

function aetherDataDir(dataDir) {
  return path.join(dataDir, "aether");
}

function masqueConfigPath(dataDir) {
  return path.join(aetherDataDir(dataDir), "warp-masque.toml");
}

function lastConnPath(dataDir) {
  return path.join(aetherDataDir(dataDir), LASTCONN_FILE);
}

function peerStatePath(dataDir) {
  return path.join(aetherDataDir(dataDir), PEER_STATE_FILE);
}

function readSmallFile(file) {
  try {
    if (fs.statSync(file).size > MAX_PEER_FILE_BYTES) return null;
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

// Aether saves the last working MASQUE gateway as `peer = "ip:port"` in
// warp-masque-lastconn.toml. Passing it back skips the slow cached-gateway
// probe on warm connects.
function isPeerAddress(value) {
  if (typeof value !== "string" || value.length > 64) return false;
  const match = /^(?:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})|\[[0-9a-fA-F:]+\]):(\d{1,5})$/.exec(value);
  if (!match) return false;
  const port = Number(match[5]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  if (match[1] !== undefined) {
    for (let i = 1; i <= 4; i += 1) {
      const octet = Number(match[i]);
      if (!Number.isInteger(octet) || octet < 0 || octet > 255) return false;
    }
  }
  return true;
}

function parseLastPeer(text) {
  const match = /^\s*peer\s*=\s*"([^"]+)"\s*$/m.exec(String(text ?? ""));
  return match && isPeerAddress(match[1]) ? match[1] : null;
}

function readLastPeer(dataDir) {
  const text = readSmallFile(lastConnPath(dataDir));
  return text ? parseLastPeer(text) : null;
}

function lastPeerIsFresh(dataDir, now = Date.now()) {
  try {
    const mtime = fs.statSync(lastConnPath(dataDir)).mtimeMs;
    return Number.isFinite(mtime) && now - mtime <= PEER_FRESH_MS;
  } catch {
    return false;
  }
}

// Aether's lastconn file has no country in it, so I keep a small sidecar with
// the peer and exit country. If the sidecar is missing (older build or an
// interrupted upgrade) I still pin a fresh lastconn, but never an old one.
function readPinnedPeer(dataDir, country, now = Date.now()) {
  if (!country) return null;
  const peer = readLastPeer(dataDir);
  if (!peer) return null;
  const text = readSmallFile(peerStatePath(dataDir));
  if (text) {
    try {
      const saved = JSON.parse(text);
      if (saved?.peer === peer && saved?.country === country) return peer;
      return null;
    } catch {
      return null;
    }
  }
  return lastPeerIsFresh(dataDir, now) ? peer : null;
}

function rememberPinnedPeer(dataDir, country, fallbackPeer = null) {
  const saved = readLastPeer(dataDir);
  const peer = saved || (isPeerAddress(fallbackPeer) ? fallbackPeer : null);
  if (!peer || !country) return null;
  try {
    fs.mkdirSync(aetherDataDir(dataDir), { recursive: true, mode: 0o700 });
    fs.writeFileSync(peerStatePath(dataDir), JSON.stringify({ peer, country }), { mode: 0o600 });
    return peer;
  } catch {
    return null;
  }
}

// A dead pin must not survive into the next connect, and the fresh-lastconn
// fallback means the cache file itself has to go too.
function forgetPinnedPeer(dataDir) {
  for (const file of [peerStatePath(dataDir), lastConnPath(dataDir)]) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
}

function buildAetherArgs({ port, configPath, country, psiphonBin, peer } = {}) {
  const socksPort = Number(port);
  if (!Number.isInteger(socksPort) || socksPort < 1 || socksPort > 65535) {
    throw new Error("Aether needs a valid loopback SOCKS port.");
  }
  if (!configPath) throw new Error("Aether needs a MASQUE config path.");
  const exitCountry = country ?? DEFAULT_WARP_COUNTRY;
  if (!isWarpCountry(exitCountry)) throw new Error(WARP_COUNTRY_ERROR);
  // --exit-loc checks the real exit country. IR uses plain MASQUE. The rest
  // run gool; NAT64 countries pin --nat64 to the same pick, and the others
  // handshake through the bundled Psiphon helper in that country.
  //
  // --no-data-check drops Aether's own end-to-end data-plane probes on both the
  // MASQUE and the inner WireGuard side (about 755ms plus 410ms on a warm
  // connect) because they ask the tunnel the same question --exit-loc already
  // answers: the exit check is an HTTP request through the finished tunnel and
  // runs before the socks5 line, so a gateway that cannot carry traffic never
  // serves. The controller's Cloudflare trace probe still verifies real
  // traffic and the exact exit country before status becomes connected.
  const args = [
    usesPlainMasque(exitCountry) ? "--masque" : "--gool",
    "--turbo",
    "-4",
    "--quick-reconnect",
    "--no-data-check",
    "--exit-loc",
    exitCountry,
  ];
  if (usesPsiphon(exitCountry)) {
    if (!psiphonBin) throw new Error(PSIPHON_MISSING_ERROR);
    args.push("--handshake-via", exitCountry, "--psiphon-bin", String(psiphonBin));
  } else if (!usesPlainMasque(exitCountry)) {
    args.push("--nat64", exitCountry);
  }
  if (peer !== undefined && peer !== null) {
    if (!isPeerAddress(peer)) throw new Error("Aether peer must be an ip:port address.");
    args.push("--peer", peer, "--startup-secs", String(PEER_STARTUP_SECS));
  }
  args.push(
    "--bind",
    `127.0.0.1:${socksPort}`,
    "--masque-config",
    String(configPath),
    "--log-level",
    "info",
  );
  return args;
}

function parseColo(line) {
  const match = AETHER_COLO_RE.exec(String(line ?? ""));
  return match ? match[1] : null;
}

function parseAetherExit(line) {
  const text = String(line ?? "");
  const match = AETHER_EXIT_RE.exec(text);
  if (match) {
    const country = match[1];
    const colo = match[2];
    if (/^[A-Z]{3}$/.test(colo)) {
      return {
        country: /^[A-Z]{2}$/.test(country) && country !== "XX" ? country : null,
        colo,
      };
    }
  }
  const colo = parseColo(text);
  return colo ? { country: null, colo } : null;
}

function aetherLogTail(text, max = 350) {
  return tail(text, max);
}

module.exports = {
  AETHER_COLO_RE,
  AETHER_EXIT_RE,
  LASTCONN_FILE,
  PEER_STATE_FILE,
  PEER_STARTUP_SECS,
  PEER_FRESH_MS,
  MISSING_ERROR,
  PSIPHON_MISSING_ERROR,
  NAT64_COUNTRIES,
  PLAIN_COUNTRIES,
  PSIPHON_COUNTRIES,
  WARP_COUNTRIES,
  DEFAULT_WARP_COUNTRY,
  WARP_COUNTRY_ERROR,
  isWarpCountry,
  usesPsiphon,
  usesPlainMasque,
  findPsiphonBinary,
  aetherBinName,
  findAetherBinary,
  aetherDataDir,
  masqueConfigPath,
  lastConnPath,
  peerStatePath,
  isPeerAddress,
  parseLastPeer,
  readLastPeer,
  readPinnedPeer,
  rememberPinnedPeer,
  forgetPinnedPeer,
  buildAetherArgs,
  parseColo,
  parseAetherExit,
  aetherLogTail,
};

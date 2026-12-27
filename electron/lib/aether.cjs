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
const PEER_STARTUP_SECS = 8;
const MAX_PEER_FILE_BYTES = 4096;
const MISSING_ERROR = "Aether WARP engine is missing. Reinstall Mesh VPN or add a relay.";
const PSIPHON_MISSING_ERROR = "Aether Psiphon helper is missing. Reinstall Mesh VPN or use NL, GB, FI, US or IR.";
const NAT64_COUNTRIES = Object.freeze(["NL", "GB", "FI", "US"]);
const PLAIN_COUNTRIES = Object.freeze(["IR"]);
// Tested from Iran with the Psiphon handshake helper.
const PSIPHON_COUNTRIES = Object.freeze([
  "DE", "FR", "SE", "PL", "ES", "IT", "AT", "CH", "BE", "CZ", "DK", "NO",
  "RO", "IE", "LT", "RS", "CA", "AU", "SG", "JP", "IN", "ID",
]);
const WARP_COUNTRIES = Object.freeze([...NAT64_COUNTRIES, ...PLAIN_COUNTRIES, ...PSIPHON_COUNTRIES]);
const DEFAULT_WARP_COUNTRY = "NL";
const WARP_COUNTRY_ERROR = `WARP exit country must be one of ${WARP_COUNTRIES.join(", ")}.`;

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

// Aether's lastconn file has no country in it, so I keep a small sidecar with
// the peer and exit country. That way a gateway saved for NL isn't pinned
// after I pick IR.
function readPinnedPeer(dataDir, country) {
  if (!country) return null;
  const peer = readLastPeer(dataDir);
  if (!peer) return null;
  const text = readSmallFile(peerStatePath(dataDir));
  if (!text) return null;
  try {
    const saved = JSON.parse(text);
    return saved?.peer === peer && saved?.country === country ? peer : null;
  } catch {
    return null;
  }
}

function rememberPinnedPeer(dataDir, country) {
  const peer = readLastPeer(dataDir);
  if (!peer || !country) return null;
  try {
    fs.mkdirSync(aetherDataDir(dataDir), { recursive: true, mode: 0o700 });
    fs.writeFileSync(peerStatePath(dataDir), JSON.stringify({ peer, country }), { mode: 0o600 });
    return peer;
  } catch {
    return null;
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
  const args = [
    usesPlainMasque(exitCountry) ? "--masque" : "--gool",
    "--turbo",
    "-4",
    "--quick-reconnect",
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
  buildAetherArgs,
  parseColo,
  parseAetherExit,
  aetherLogTail,
};

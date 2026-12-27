// Aether WARP CLI helper. The pinned v2.5.0 binary speaks MASQUE to Cloudflare
// WARP and exposes a local SOCKS5 listener that sing-box routes through.
// I run it in gool mode (WireGuard inside MASQUE) so the exit address lands
// outside Iran. gool's own NAT64 only lands in NL, GB, FI and US; for the
// other countries I let Aether's bundled Psiphon helper do the HTTP/3
// handshake from that country, then move the connection to this line.

const fs = require("node:fs");
const path = require("node:path");
const { tail } = require("./redact.cjs");

const AETHER_COLO_RE = /\bvia\s+([A-Z]{3})\b/;
const AETHER_EXIT_RE = /\bgool exit:\s*[^,\s]+,\s*([A-Z]{2})\s+via\s+([A-Z]{3})\b/;
const MISSING_ERROR = "Aether WARP engine is missing. Reinstall Mesh VPN or add a relay.";
const PSIPHON_MISSING_ERROR = "Aether Psiphon helper is missing. Reinstall Mesh VPN or use NL, GB, FI or US.";
const NAT64_COUNTRIES = Object.freeze(["NL", "GB", "FI", "US"]);
// Countries I tested from Iran through the Psiphon handshake helper.
const PSIPHON_COUNTRIES = Object.freeze([
  "DE", "FR", "SE", "PL", "ES", "IT", "AT", "CH", "BE", "CZ", "DK", "NO",
  "RO", "IE", "LT", "RS", "CA", "AU", "SG", "JP", "IN", "ID",
]);
const WARP_COUNTRIES = Object.freeze([...NAT64_COUNTRIES, ...PSIPHON_COUNTRIES]);
const DEFAULT_WARP_COUNTRY = "NL";
const WARP_COUNTRY_ERROR = `WARP exit country must be one of ${WARP_COUNTRIES.join(", ")}.`;

function isWarpCountry(value) {
  return typeof value === "string" && WARP_COUNTRIES.includes(value);
}

function usesPsiphon(value) {
  return typeof value === "string" && PSIPHON_COUNTRIES.includes(value);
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

function buildAetherArgs({ port, configPath, country, psiphonBin } = {}) {
  const socksPort = Number(port);
  if (!Number.isInteger(socksPort) || socksPort < 1 || socksPort > 65535) {
    throw new Error("Aether needs a valid loopback SOCKS port.");
  }
  if (!configPath) throw new Error("Aether needs a MASQUE config path.");
  const exitCountry = country ?? DEFAULT_WARP_COUNTRY;
  if (!isWarpCountry(exitCountry)) throw new Error(WARP_COUNTRY_ERROR);
  // --exit-loc makes Aether verify the real exit country. NAT64 exits pin
  // --nat64 to the same country; the rest use the bundled Psiphon helper for
  // an HTTP/3 handshake there, then carry traffic direct from this line.
  const args = [
    "--gool",
    "--turbo",
    "-4",
    "--quick-reconnect",
    "--exit-loc",
    exitCountry,
  ];
  if (usesPsiphon(exitCountry)) {
    if (!psiphonBin) throw new Error(PSIPHON_MISSING_ERROR);
    args.push("--handshake-via", exitCountry, "--psiphon-bin", String(psiphonBin));
  } else {
    args.push("--nat64", exitCountry);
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
  MISSING_ERROR,
  PSIPHON_MISSING_ERROR,
  NAT64_COUNTRIES,
  PSIPHON_COUNTRIES,
  WARP_COUNTRIES,
  DEFAULT_WARP_COUNTRY,
  WARP_COUNTRY_ERROR,
  isWarpCountry,
  usesPsiphon,
  findPsiphonBinary,
  aetherBinName,
  findAetherBinary,
  aetherDataDir,
  masqueConfigPath,
  buildAetherArgs,
  parseColo,
  parseAetherExit,
  aetherLogTail,
};

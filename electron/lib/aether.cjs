// Aether WARP wrapper. v2.5.0 speaks MASQUE to Cloudflare and exposes a local
// SOCKS5 port for sing-box. IR uses plain MASQUE like the first build, so it
// exits in Iran. Every other country runs gool (WireGuard inside MASQUE):
// NL, GB, FI and US with NAT64, the rest with the bundled Psiphon helper.

const fs = require("node:fs");
const path = require("node:path");
const { tail } = require("./redact.cjs");

const AETHER_COLO_RE = /\bvia\s+([A-Z]{3})\b/;
const AETHER_EXIT_RE = /\b(?:gool|masque) exit:\s*[^,\s]+,\s*([A-Z]{2})\s+via\s+([A-Z]{3})\b/;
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

function buildAetherArgs({ port, configPath, country, psiphonBin } = {}) {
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
  buildAetherArgs,
  parseColo,
  parseAetherExit,
  aetherLogTail,
};

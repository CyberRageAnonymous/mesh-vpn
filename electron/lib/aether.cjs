// Aether WARP CLI helper. The pinned v2.5.0 binary speaks MASQUE to Cloudflare
// WARP and exposes a local SOCKS5 listener that sing-box routes through.

const fs = require("node:fs");
const path = require("node:path");
const { tail } = require("./redact.cjs");

const AETHER_COLO_RE = /\bvia\s+([A-Z]{3})\b/;
const MISSING_ERROR = "Aether WARP engine is missing. Reinstall Mesh VPN or add a relay.";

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

function buildAetherArgs({ port, configPath } = {}) {
  const socksPort = Number(port);
  if (!Number.isInteger(socksPort) || socksPort < 1 || socksPort > 65535) {
    throw new Error("Aether needs a valid loopback SOCKS port.");
  }
  if (!configPath) throw new Error("Aether needs a MASQUE config path.");
  return [
    "--masque",
    "--turbo",
    "-4",
    "--quick-reconnect",
    "--bind",
    `127.0.0.1:${socksPort}`,
    "--masque-config",
    String(configPath),
    "--log-level",
    "info",
  ];
}

function parseColo(line) {
  const match = AETHER_COLO_RE.exec(String(line ?? ""));
  return match ? match[1] : null;
}

function aetherLogTail(text, max = 350) {
  return tail(text, max);
}

module.exports = {
  AETHER_COLO_RE,
  MISSING_ERROR,
  aetherBinName,
  findAetherBinary,
  aetherDataDir,
  masqueConfigPath,
  buildAetherArgs,
  parseColo,
  aetherLogTail,
};

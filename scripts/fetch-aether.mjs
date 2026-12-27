#!/usr/bin/env node
// I fetch Aether for desktop builds (resources/bin) and Android (jniLibs as
// libaether.so). The desktop app runs it as the free WARP upstream behind a
// local SOCKS5 listener.
// Usage:
//   node scripts/fetch-aether.mjs [--platform linux|darwin|win32] [--arch x64|arm64] [--force]
//   node scripts/fetch-aether.mjs --android [--abi arm64-v8a,armeabi-v7a,x86_64] [--force]

import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { crc32, inflateRawSync } from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = process.env.AETHER_VERSION || "2.5.0";
const RELEASE_URL = `https://github.com/CluvexStudio/Aether/releases/download/v${VERSION}`;

// Pinned checksums for the release I vendor. If AETHER_VERSION is bumped, the
// script falls back to the SHA256SUMS.txt published in the same release.
const CHECKSUMS = {
  "aether-android-arm64.tar.gz": "24e5ada7cab528da4c876c6686c3b67f3500a70e4a146139f18a620800c12c5f",
  "aether-android-armv7.tar.gz": "15b30531c8357da2181f693cd4d5cc99f17db03b1b8c0f1f3493b41e73ea4581",
  "aether-android-x86_64.tar.gz": "5e821701ff77fb083f36101e3a7ed8417a38c407e204e5ff4b270c08221652df",
  "aether-linux-x86_64.tar.gz": "9568f2a608bc8807edd8e9730199905748b45cf4751d460570fa99045db74ca3",
  "aether-linux-arm64.tar.gz": "5ec83bc752b77d5413e6699ec1e4b734d6ceeded238be911a2dbd08f314cb679",
  "aether-macos-x86_64.tar.gz": "0658c11e825fa57c08476575c26ac6b8b612f9e122e863ff79dc4351796b69a4",
  "aether-macos-arm64.tar.gz": "5fc34b2d784584434363870ed80532a73c075f9cb8408613cf664ebf42816158",
  "aether-windows-x86_64.zip": "5e1200abf0c4ad0ed26677d4af8622b08aa4adb8005abd9bd28ed1e03102ed0e",
};

const ANDROID_ABIS = {
  "arm64-v8a": { archive: "aether-android-arm64.tar.gz" },
  "armeabi-v7a": { archive: "aether-android-armv7.tar.gz" },
  "x86_64": { archive: "aether-android-x86_64.tar.gz" },
};

function usage() {
  console.log("Usage:");
  console.log("  node scripts/fetch-aether.mjs [--platform linux|darwin|win32] [--arch x64|arm64] [--force]");
  console.log("  node scripts/fetch-aether.mjs --android [--abi arm64-v8a,armeabi-v7a,x86_64] [--force]");
}

function parseArgs(argv) {
  const out = {
    android: false,
    platform: process.env.TARGET_OS || process.platform,
    arch: process.env.TARGET_ARCH || process.arch,
    abis: [],
    force: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--force") out.force = true;
    else if (arg === "--android") out.android = true;
    else if (arg === "--platform" || arg === "--os") out.platform = argv[++i];
    else if (arg === "--arch") out.arch = argv[++i];
    else if (arg === "--abi") {
      const value = argv[++i] || "";
      for (const item of value.split(",")) {
        if (item.trim()) out.abis.push(item.trim());
      }
    } else if (arg === "--help" || arg === "-h") {
      usage();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!out.android) {
    const platformAliases = { windows: "win32", macos: "darwin", mac: "darwin", darwin: "darwin", linux: "linux", win32: "win32" };
    const archAliases = { x64: "x64", amd64: "x64", arm64: "arm64", aarch64: "arm64" };
    out.platform = platformAliases[String(out.platform).toLowerCase()];
    out.arch = archAliases[String(out.arch).toLowerCase()];
    if (!out.platform) throw new Error(`Unsupported platform: ${out.platform}`);
    if (!out.arch) throw new Error(`Unsupported arch: ${out.arch}`);
  } else if (out.abis.length === 0) {
    out.abis = Object.keys(ANDROID_ABIS);
  }
  for (const abi of out.abis) {
    if (!ANDROID_ABIS[abi]) throw new Error(`Unsupported Android ABI: ${abi}`);
  }
  return out;
}

function desktopTarget(platform, arch) {
  if (platform === "linux" && arch === "x64") {
    return {
      archive: "aether-linux-x86_64.tar.gz",
      binary: "aether",
      dest: path.join(ROOT, "resources", "bin", "aether"),
      licenses: path.join(ROOT, "resources", "bin", "aether-LICENSES"),
      ptDest: path.join(ROOT, "resources", "bin", "pt"),
      kind: "elf",
    };
  }
  if (platform === "linux" && arch === "arm64") {
    return {
      archive: "aether-linux-arm64.tar.gz",
      binary: "aether",
      dest: path.join(ROOT, "resources", "bin", "aether"),
      licenses: path.join(ROOT, "resources", "bin", "aether-LICENSES"),
      ptDest: path.join(ROOT, "resources", "bin", "pt"),
      kind: "elf",
    };
  }
  if (platform === "darwin" && arch === "x64") {
    return {
      archive: "aether-macos-x86_64.tar.gz",
      binary: "aether",
      dest: path.join(ROOT, "resources", "bin", "aether"),
      licenses: path.join(ROOT, "resources", "bin", "aether-LICENSES"),
      ptDest: path.join(ROOT, "resources", "bin", "pt"),
      kind: "macho",
    };
  }
  if (platform === "darwin" && arch === "arm64") {
    return {
      archive: "aether-macos-arm64.tar.gz",
      binary: "aether",
      dest: path.join(ROOT, "resources", "bin", "aether"),
      licenses: path.join(ROOT, "resources", "bin", "aether-LICENSES"),
      ptDest: path.join(ROOT, "resources", "bin", "pt"),
      kind: "macho",
    };
  }
  if (platform === "win32" && arch === "x64") {
    return {
      archive: "aether-windows-x86_64.zip",
      binary: "aether.exe",
      dest: path.join(ROOT, "resources", "bin", "aether.exe"),
      licenses: path.join(ROOT, "resources", "bin", "aether-LICENSES"),
      ptDest: path.join(ROOT, "resources", "bin", "pt"),
      kind: "pe",
    };
  }
  throw new Error(`No Aether build for ${platform}-${arch}`);
}

function androidTarget(abi) {
  const entry = ANDROID_ABIS[abi];
  const libDir = path.join(ROOT, "android", "app", "src", "main", "jniLibs", abi);
  return {
    archive: entry.archive,
    binary: "aether",
    dest: path.join(libDir, "libaether.so"),
    licenses: path.join(ROOT, "android", "app", "src", "main", "assets", "aether", "LICENSES"),
    helpers: [
      { from: "psiphon-tunnel-core", to: path.join(libDir, "libpsiphon.so") },
      { from: "lyrebird", to: path.join(libDir, "liblyrebird.so") },
    ],
    kind: "elf",
  };
}

function findDir(dir, name) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (entry === name) return full;
      const found = findDir(full, name);
      if (found) return found;
    }
  }
  return null;
}

function helperFilesPresent(target) {
  if (target.helpers) {
    return target.helpers.every((item) => existsSync(item.to) && statSync(item.to).isFile());
  }
  if (!target.ptDest || !existsSync(target.ptDest)) return false;
  const marker = path.join(path.dirname(target.ptDest), ".aether-pt-archive");
  if (!existsSync(marker) || readFileSync(marker, "utf8").trim() !== target.archive) return false;
  const files = readdirSync(target.ptDest);
  const hasPsiphon = files.some((name) => name === "psiphon-tunnel-core" || name === "psiphon-tunnel-core.exe");
  const hasLyrebird = files.some((name) => name === "lyrebird" || name === "lyrebird.exe");
  return hasPsiphon && hasLyrebird;
}

function copyHelpers(extractDir, target) {
  if (target.helpers) {
    for (const item of target.helpers) {
      const found = findBinary(extractDir, item.from);
      if (!found) throw new Error(`Archive ${target.archive} did not contain pt/${item.from}`);
      const bytes = readFileSync(found);
      if (!validHeader(bytes, "elf")) {
        throw new Error(`pt/${item.from} from ${target.archive} is not a recognised ELF binary.`);
      }
      mkdirSync(path.dirname(item.to), { recursive: true });
      copyFileSync(found, item.to);
      chmodSync(item.to, 0o755);
      console.log(`[aether] installed ${path.relative(ROOT, item.to)}`);
    }
    return;
  }
  if (!target.ptDest) return;
  const ptDir = findDir(extractDir, "pt");
  if (!ptDir) throw new Error(`Archive ${target.archive} did not contain the pt/ folder`);
  const names = readdirSync(ptDir);
  const hasPsiphon = names.some((name) => name === "psiphon-tunnel-core" || name === "psiphon-tunnel-core.exe");
  const hasLyrebird = names.some((name) => name === "lyrebird" || name === "lyrebird.exe");
  if (!hasPsiphon || !hasLyrebird) {
    throw new Error(`Archive ${target.archive} is missing the Psiphon helper binaries in pt/`);
  }
  rmSync(target.ptDest, { recursive: true, force: true });
  mkdirSync(path.dirname(target.ptDest), { recursive: true });
  cpSync(ptDir, target.ptDest, { recursive: true });
  if (target.kind !== "pe") {
    for (const name of readdirSync(target.ptDest)) {
      chmodSync(path.join(target.ptDest, name), 0o755);
    }
  }
  writeFileSync(path.join(path.dirname(target.ptDest), ".aether-pt-archive"), `${target.archive}\n`);
  console.log(`[aether] helpers copied to ${path.relative(ROOT, target.ptDest)}`);
}

function findBinary(dir, name) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      const found = findBinary(full, name);
      if (found) return found;
    } else if (entry === name) {
      return full;
    }
  }
  return null;
}

function findLicensesDir(dir) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "LICENSES") return full;
      const found = findLicensesDir(full);
      if (found) return found;
    }
  }
  return null;
}

function headerHex(bytes) {
  return Buffer.from(bytes.subarray(0, 4)).toString("hex");
}

function validHeader(bytes, kind) {
  const header = headerHex(bytes);
  if (kind === "elf") return header === "7f454c46";
  if (kind === "macho") return ["cffaedfe", "cafebabe", "feedfacf", "feedface"].includes(header);
  // PE files start with MZ ("4d5a") and the next two bytes vary, so I only
  // check the prefix here.
  if (kind === "pe") return header.startsWith("4d5a");
  return false;
}

async function download(url) {
  const response = await fetch(url, {
    redirect: "follow",
    headers: { "User-Agent": "MeshVPN-build/0.1.0" },
    signal: AbortSignal.timeout(180_000),
  });
  if (!response.ok) throw new Error(`Download failed (${response.status}) for ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

let publishedSums = null;
async function expectedSha(archive) {
  if (CHECKSUMS[archive]) return CHECKSUMS[archive];
  if (!publishedSums) {
    const bytes = await download(`${RELEASE_URL}/SHA256SUMS.txt`);
    publishedSums = new Map();
    for (const line of bytes.toString("utf8").split(/\r?\n/)) {
      const match = line.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
      if (match) publishedSums.set(match[2].trim(), match[1].toLowerCase());
    }
  }
  const sha = publishedSums.get(archive);
  if (!sha) throw new Error(`No published checksum for ${archive}`);
  return sha;
}

// Windows runners tar choked on Aether's zip and PowerShell's Expand-Archive
// handed back an empty folder, so I read the zip myself with zlib. It only
// needs stored/deflated entries, which is what every Aether release uses.
export function extractZip(archivePath, extractDir) {
  const buf = readFileSync(archivePath);
  const minEocd = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minEocd; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a zip archive (no end of central directory).");
  const total = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const root = path.resolve(extractDir);
  let offset = cdOffset;
  for (let n = 0; n < total; n += 1) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) throw new Error("Broken zip central directory.");
    const method = buf.readUInt16LE(offset + 10);
    const expectedCrc = buf.readUInt32LE(offset + 16);
    const packedSize = buf.readUInt32LE(offset + 20);
    const plainSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const rawName = buf.toString("utf8", offset + 46, offset + 46 + nameLen).replace(/\\/g, "/");
    offset += 46 + nameLen + extraLen + commentLen;
    if (rawName.endsWith("/")) continue;
    const dest = path.resolve(root, rawName);
    if (dest !== root && !dest.startsWith(root + path.sep)) {
      throw new Error(`Zip entry escapes the extract folder: ${rawName}`);
    }
    if (packedSize === 0xffffffff || plainSize === 0xffffffff) throw new Error("Zip64 archives are not supported.");
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error("Broken zip local header.");
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const packed = buf.subarray(dataStart, dataStart + packedSize);
    let data;
    if (method === 0) data = packed;
    else if (method === 8) data = inflateRawSync(packed);
    else throw new Error(`Unsupported zip compression method ${method} for ${rawName}.`);
    if (data.length !== plainSize) throw new Error(`Zip size mismatch for ${rawName}.`);
    if (typeof crc32 === "function" && (crc32(data) >>> 0) !== expectedCrc) {
      throw new Error(`Zip checksum mismatch for ${rawName}.`);
    }
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, data);
  }
}

function extractArchive(archivePath, extractDir) {
  if (archivePath.toLowerCase().endsWith(".zip")) {
    extractZip(archivePath, extractDir);
    return;
  }
  const result = spawnSync("tar", ["-xf", archivePath, "-C", extractDir], { encoding: "utf8", timeout: 120_000 });
  if (result.error) throw new Error(`Could not extract ${path.basename(archivePath)}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`Could not extract ${path.basename(archivePath)}: ${(result.stderr || result.stdout || `exit ${result.status}`).trim()}`);
  }
}

function sameTarget(platform, arch) {
  return !process.env.TARGET_OS && !process.env.TARGET_ARCH && platform === process.platform && arch === process.arch;
}

async function fetchOne(target, { force, runnable, platform, arch }) {
  const label = path.relative(ROOT, target.dest);
  if (!force && existsSync(target.dest)) {
    const existing = readFileSync(target.dest);
    if (validHeader(existing, target.kind)) {
      if (runnable) {
        const check = spawnSync(target.dest, ["-v"], { encoding: "utf8", timeout: 10_000 });
        const output = `${check.stdout || ""}${check.stderr || ""}`;
        if (check.status === 0 && output.toLowerCase().includes("aether") && output.includes(VERSION)) {
          if (helperFilesPresent(target)) {
            console.log(`[aether] ${label} already reports ${VERSION}; skipping.`);
            console.log(output.trim().split("\n").slice(0, 1).join("\n"));
            return;
          }
          console.log("[aether] Psiphon helpers are missing; reinstalling.");
        }
      } else if (helperFilesPresent(target)) {
        console.log(`[aether] ${label} already present; skipping.`);
        return;
      }
    }
  }

  const expected = await expectedSha(target.archive);
  const temp = mkdtempSync(path.join(tmpdir(), "mesh-aether-"));
  try {
    console.log(`[aether] downloading ${target.archive}`);
    const archivePath = path.join(temp, target.archive);
    const bytes = await download(`${RELEASE_URL}/${target.archive}`);
    writeFileSync(archivePath, bytes);
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== expected) {
      throw new Error(`Checksum mismatch for ${target.archive}: expected ${expected}, got ${actual}`);
    }
    console.log(`[aether] ${bytes.length} bytes, sha256 ${actual} verified`);

    const extractDir = path.join(temp, "extract");
    mkdirSync(extractDir, { recursive: true });
    extractArchive(archivePath, extractDir);
    const found = findBinary(extractDir, target.binary);
    if (!found) throw new Error(`Archive ${target.archive} did not contain ${target.binary}`);
    const binaryBytes = readFileSync(found);
    if (!validHeader(binaryBytes, target.kind)) {
      throw new Error(`${target.binary} from ${target.archive} is not a recognised executable (header ${headerHex(binaryBytes)}).`);
    }
    mkdirSync(path.dirname(target.dest), { recursive: true });
    copyFileSync(found, target.dest);
    if (target.kind !== "pe") chmodSync(target.dest, 0o755);
    console.log(`[aether] installed ${label}`);

    const licensesDir = findLicensesDir(extractDir);
    if (licensesDir) {
      mkdirSync(path.dirname(target.licenses), { recursive: true });
      cpSync(licensesDir, target.licenses, { recursive: true, force: true });
      console.log(`[aether] licenses copied to ${path.relative(ROOT, target.licenses)}`);
    } else {
      console.warn(`[aether] warning: no LICENSES folder in ${target.archive}`);
    }

    copyHelpers(extractDir, target);

    if (runnable) {
      const check = spawnSync(target.dest, ["-v"], { encoding: "utf8", timeout: 15_000 });
      const output = `${check.stdout || ""}${check.stderr || ""}`;
      if (check.status !== 0 || !output.toLowerCase().includes("aether") || !output.includes(VERSION)) {
        throw new Error(`Aether did not start correctly: ${output.trim() || `exit ${check.status}`}`);
      }
      console.log(output.trim().split("\n").slice(0, 1).join("\n"));
    } else if (platform) {
      console.log(`[aether] cross-target ${platform}-${arch}; skipped running it on ${process.platform}-${process.arch}.`);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.android) {
    for (const abi of args.abis) {
      await fetchOne(androidTarget(abi), { force: args.force, runnable: false });
    }
    return;
  }
  const target = desktopTarget(args.platform, args.arch);
  await fetchOne(target, {
    force: args.force,
    runnable: sameTarget(args.platform, args.arch),
    platform: args.platform,
    arch: args.arch,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[aether] ${err?.message || err}`);
    process.exit(1);
  });
}

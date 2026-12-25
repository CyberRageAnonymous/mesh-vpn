#!/usr/bin/env node
// Fetches the official sing-box CLI for the target platform into resources/bin.
// Usage: node scripts/fetch-core.mjs [--platform linux|darwin|win32] [--arch x64|arm64] [--force]

import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = process.env.SING_BOX_VERSION || "1.14.11";

function parseArgs(argv) {
  const out = { platform: process.env.TARGET_OS || process.platform, arch: process.env.TARGET_ARCH || process.arch, force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--force") out.force = true;
    else if (arg === "--platform" || arg === "--os") out.platform = argv[++i];
    else if (arg === "--arch") out.arch = argv[++i];
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/fetch-core.mjs [--platform linux|darwin|win32] [--arch x64|arm64] [--force]");
      process.exit(0);
    }
  }
  const platformAliases = { windows: "win32", macos: "darwin", mac: "darwin", linux: "linux", darwin: "darwin", win32: "win32" };
  const archAliases = { x64: "x64", amd64: "x64", arm64: "arm64", aarch64: "arm64", ia32: "ia32", x86: "ia32" };
  out.platform = platformAliases[String(out.platform).toLowerCase()];
  out.arch = archAliases[String(out.arch).toLowerCase()];
  if (!out.platform) throw new Error(`Unsupported platform: ${out.platform}`);
  if (!out.arch) throw new Error(`Unsupported arch: ${out.arch}`);
  return out;
}

function assetFor(platform, arch) {
  const archName = arch === "x64" ? "amd64" : arch === "ia32" ? "386" : arch;
  if (platform === "linux") {
    if (!["x64", "arm64"].includes(arch)) throw new Error(`No sing-box build for linux ${arch}`);
    return { name: `sing-box-${VERSION}-linux-${archName}.tar.gz`, binary: "sing-box" };
  }
  if (platform === "darwin") {
    if (!["x64", "arm64"].includes(arch)) throw new Error(`No sing-box build for darwin ${arch}`);
    return { name: `sing-box-${VERSION}-darwin-${archName}.tar.gz`, binary: "sing-box" };
  }
  if (platform === "win32") {
    if (!["x64", "arm64", "ia32"].includes(arch)) throw new Error(`No sing-box build for win32 ${arch}`);
    return { name: `sing-box-${VERSION}-windows-${archName}.zip`, binary: "sing-box.exe" };
  }
  throw new Error(`Unsupported platform: ${platform}`);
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

async function download(url, dest) {
  const response = await fetch(url, {
    redirect: "follow",
    headers: { "User-Agent": "MeshVPN-build/0.1.0" },
    signal: AbortSignal.timeout(180_000),
  });
  if (!response.ok) throw new Error(`Download failed (${response.status}) for ${url}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  writeFileSync(dest, bytes);
  return bytes;
}

async function main() {
  const { platform, arch, force } = parseArgs(process.argv.slice(2));
  const { name, binary } = assetFor(platform, arch);
  const binDir = process.env.MESH_CORE_DIR || path.join(ROOT, "resources", "bin");
  const outFile = path.join(binDir, binary);
  mkdirSync(binDir, { recursive: true });
  const sameTarget = platform === process.platform && arch === process.arch;

  if (sameTarget && !force && existsSync(outFile)) {
    const check = spawnSync(outFile, ["version"], { encoding: "utf8", timeout: 10_000 });
    if (check.status === 0 && `${check.stdout || ""}${check.stderr || ""}`.includes(VERSION)) {
      console.log(`[core] ${path.relative(ROOT, outFile)} already reports ${VERSION}; skipping.`);
      console.log((check.stdout || "").split("\n").slice(0, 2).join("\n"));
      return;
    }
  }

  const url = `https://github.com/SagerNet/sing-box/releases/download/v${VERSION}/${name}`;
  const temp = mkdtempSync(path.join(tmpdir(), "mesh-core-"));
  try {
    const archivePath = path.join(temp, name);
    console.log(`[core] downloading ${name}`);
    const bytes = await download(url, archivePath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    console.log(`[core] ${bytes.length} bytes, sha256 ${sha256}`);

    const extractDir = path.join(temp, "extract");
    mkdirSync(extractDir, { recursive: true });
    // bsdtar on Windows 10+ and tar on Linux/macOS both handle zip and tar.gz.
    const extracted = spawnSync("tar", ["-xf", archivePath, "-C", extractDir], { encoding: "utf8", timeout: 120_000 });
    if (extracted.status !== 0) {
      throw new Error(`Could not extract ${name}: ${(extracted.stderr || extracted.stdout || "").trim()}`);
    }
    const found = findBinary(extractDir, binary);
    if (!found) throw new Error(`Archive ${name} did not contain ${binary}`);
    copyFileSync(found, outFile);
    if (platform !== "win32") chmodSync(outFile, 0o755);
    console.log(`[core] installed ${path.relative(ROOT, outFile)}`);

    if (!sameTarget) {
      // I sometimes package arm64 macOS on an Intel runner, so the downloaded
      // core can't execute on this host. Still check it is a real binary.
      const header = readFileSync(outFile).subarray(0, 4).toString("hex");
      if (header !== "cffaedfe" && header !== "cafebabe" && header !== "7f454c46" && header !== "4d5a") {
        throw new Error(`Downloaded core for ${platform}-${arch} is not a recognised executable.`);
      }
      console.log(`[core] cross-target ${platform}-${arch}; skipped running it on ${process.platform}-${process.arch}.`);
    } else {
      const versionCheck = spawnSync(outFile, ["version"], { encoding: "utf8", timeout: 15_000 });
      if (versionCheck.status !== 0 || !`${versionCheck.stdout || ""}${versionCheck.stderr || ""}`.includes(VERSION)) {
        throw new Error(`Downloaded core did not start correctly: ${(versionCheck.stderr || versionCheck.stdout || "").trim()}`);
      }
      console.log((versionCheck.stdout || "").split("\n").slice(0, 2).join("\n"));
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`[core] ${err?.message || err}`);
  process.exit(1);
});

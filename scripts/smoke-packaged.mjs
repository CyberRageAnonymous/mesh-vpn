#!/usr/bin/env node
// Boots the packaged build in smoke mode (see electron/main.cjs) and checks it
// comes up, answers getState over the real IPC path and exits 0 with the
// MESH_SMOKE_OK marker. I run this right after electron-builder so a package
// that won't start fails the job before anything is uploaded.
//
// Usage: node scripts/smoke-packaged.mjs
//   Linux has no display on the runner, so wrap it: xvfb-run -a node scripts/smoke-packaged.mjs
//   Override the binary with MESH_SMOKE_BIN=/path/to/app if I ever need to.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE = path.join(ROOT, "release");
const TIMEOUT_MS = Number(process.env.MESH_SMOKE_TIMEOUT_MS || 120000);

// electron-builder names the binary from electron-builder.yml, so read the
// couple of fields I need instead of hardcoding them again here.
function builderField(key) {
  try {
    const text = fs.readFileSync(path.join(ROOT, "electron-builder.yml"), "utf8");
    const match = text.match(new RegExp(`^[ \\t]*${key}:[ \\t]*(.+)$`, "m"));
    if (match) return match[1].trim().replace(/^["']|["']$/g, "");
  } catch {
    // Fall back to the defaults below.
  }
  return "";
}

const PRODUCT = builderField("productName") || "Mesh VPN";
const EXECUTABLE = builderField("executableName") || PRODUCT;

function entries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

// linux-unpacked/mesh-vpn: I skip the AppImage on purpose, it wants FUSE.
function findLinuxBinary() {
  for (const entry of entries(RELEASE)) {
    if (!entry.isDirectory() || !entry.name.endsWith("-unpacked")) continue;
    const candidate = path.join(RELEASE, entry.name, EXECUTABLE);
    if (fs.existsSync(candidate)) return candidate;
  }
  return "";
}

// win-unpacked/<product>.exe, and never the NSIS uninstaller.
function findWindowsBinary() {
  for (const entry of entries(RELEASE)) {
    if (!entry.isDirectory() || !entry.name.startsWith("win")) continue;
    const dir = path.join(RELEASE, entry.name);
    const wanted = path.join(dir, `${PRODUCT}.exe`);
    if (fs.existsSync(wanted)) return wanted;
    const exes = entries(dir).filter(
      (file) => file.isFile() && file.name.toLowerCase().endsWith(".exe") && !/unins/i.test(file.name)
    );
    const match =
      exes.find((file) => file.name.toLowerCase().includes("mesh")) || (exes.length === 1 ? exes[0] : null);
    if (match) return path.join(dir, match.name);
  }
  return "";
}

// mac / mac-arm64 / mac-universal all hold a <product>.app; I launch the
// binary inside the bundle directly so I get a real exit code (open -n would
// detach). Ad-hoc signed builds run fine this way on a fresh runner.
function findMacBinary() {
  for (const entry of entries(RELEASE)) {
    if (!entry.isDirectory() || !entry.name.startsWith("mac")) continue;
    const app = entries(path.join(RELEASE, entry.name)).find(
      (file) => file.isDirectory() && file.name.endsWith(".app")
    );
    if (!app) continue;
    const macosDir = path.join(RELEASE, entry.name, app.name, "Contents", "MacOS");
    const binaries = entries(macosDir).filter((file) => file.isFile() && !file.name.startsWith("."));
    const wanted = binaries.find((file) => file.name === PRODUCT) || binaries[0];
    if (wanted) return path.join(macosDir, wanted.name);
  }
  return "";
}

function findBinary() {
  if (process.env.MESH_SMOKE_BIN) return process.env.MESH_SMOKE_BIN;
  if (process.platform === "linux") return findLinuxBinary();
  if (process.platform === "win32") return findWindowsBinary();
  if (process.platform === "darwin") return findMacBinary();
  return "";
}

function main() {
  if (process.platform === "linux" && !process.env.DISPLAY) {
    console.error("[smoke] no DISPLAY on Linux, wrap me: xvfb-run -a node scripts/smoke-packaged.mjs");
    process.exitCode = 1;
    return;
  }

  const binary = findBinary();
  if (!binary || !fs.existsSync(binary)) {
    console.error(`[smoke] no packaged build under ${RELEASE}, run electron-builder first`);
    process.exitCode = 1;
    return;
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-smoke-run-"));
  const markerPath = path.join(workDir, "MESH_SMOKE_OK");
  const logPath = path.join(RELEASE, `smoke-${process.platform}-${process.arch}.log`);

  const env = {
    ...process.env,
    MESH_SMOKE_TEST: "1",
    MESH_NO_AUTOCONNECT: "1",
    MESH_DATA_DIR: path.join(workDir, "data"),
    MESH_SMOKE_MARKER: markerPath,
  };
  // The packaged build must load its own dist, never a dev server.
  delete env.MESH_DEV_URL;

  const args = [];
  if (process.platform === "linux") {
    // xvfb boxes have no GPU and the setuid sandbox is not set up in CI.
    args.push("--no-sandbox", "--disable-gpu");
  }

  console.log(`[smoke] launching ${binary}`);
  let output = "";
  const keep = (chunk) => {
    output += chunk;
    if (output.length > 200000) output = output.slice(-100000);
    process.stdout.write(chunk);
  };

  const child = spawn(binary, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);

  let spawnError = null;
  let timedOut = false;
  child.on("error", (err) => {
    spawnError = err;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    console.error(`[smoke] still running after ${TIMEOUT_MS}ms, killing it`);
    child.kill();
  }, TIMEOUT_MS);

  child.on("close", (code, signal) => {
    clearTimeout(timer);
    try {
      fs.writeFileSync(logPath, output);
    } catch {
      // A missing log is not worth failing over.
    }

    const markerOk = fs.existsSync(markerPath) || output.includes("MESH_SMOKE_OK");
    console.log(`[smoke] exit=${code === null ? "none" : code} signal=${signal || "-"} marker=${markerOk}`);

    if (spawnError) {
      console.error(`[smoke] could not launch: ${spawnError.message}`);
      process.exitCode = 1;
    } else if (timedOut) {
      console.error(`[smoke] timed out after ${TIMEOUT_MS}ms (log: ${logPath})`);
      process.exitCode = 1;
    } else if (code !== 0 || !markerOk) {
      console.error(`[smoke] smoke test failed, see ${logPath}`);
      process.exitCode = 1;
    } else {
      console.log("[smoke] packaged app smoke test passed");
    }
  });
}

main();

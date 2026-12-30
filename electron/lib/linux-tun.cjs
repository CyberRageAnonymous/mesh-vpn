// Linux TUN needs CAP_NET_ADMIN, which I can't get as a normal user. I keep a
// copy of sing-box in the app data dir with the cap set once via pkexec, and
// track the source hash so an app update refreshes it.

const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const TUN_CAPABILITY = "cap_net_admin+ep";
const ELEVATE_TIMEOUT_MS = 180000;
const SETCAP_CANDIDATES = ["/usr/sbin/setcap", "/sbin/setcap", "/usr/bin/setcap"];
const PKEXEC_CANDIDATES = ["/usr/bin/pkexec"];
const ADMIN_ERROR = "Tunnel needs admin rights once. Approve the prompt or use proxy-only mode.";

function tunBinaryPath(dataDir) {
  return path.join(dataDir, "bin", "sing-box");
}

function canElevate(platform = process.platform, getuid = process.getuid) {
  if (platform !== "linux" || typeof getuid !== "function") return false;
  try {
    return getuid() !== 0;
  } catch {
    return false;
  }
}

function sourceHash(source) {
  return crypto.createHash("sha256").update(fs.readFileSync(source)).digest("hex");
}

// Cheap check I run before starting the engine: dest and marker both there, and
// the marker still matches the bundled binary.
function preparedBinary(source, dataDir) {
  try {
    const dest = tunBinaryPath(dataDir);
    const marker = `${dest}.src`;
    if (!fs.statSync(dest).isFile() || !fs.statSync(marker).isFile()) return null;
    const expected = sourceHash(source);
    const actual = fs.readFileSync(marker, "utf8").trim();
    return actual === expected ? dest : null;
  } catch {
    return null;
  }
}

function firstExisting(candidates, fallback) {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return fallback;
}

// pkexec runs setcap as root; the user gets up to three minutes to type their
// password before I give up.
function runElevated(program, args, signal = null) {
  return new Promise((resolve, reject) => {
    const pkexec = firstExisting(PKEXEC_CANDIDATES, "pkexec");
    if (signal?.aborted) {
      reject(new Error("TUN permission setup cancelled."));
      return;
    }
    let child;
    try {
      child = spawn(pkexec, [program, ...args], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (done) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      done();
    };
    const onAbort = () => {
      try { child.kill(); } catch { /* already dead */ }
      finish(() => reject(new Error("TUN permission setup cancelled.")));
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already dead */ }
      finish(() => reject(new Error("TUN permission setup timed out.")));
    }, ELEVATE_TIMEOUT_MS);
    signal?.addEventListener?.("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (err) => finish(() => reject(err)));
    child.on("close", (status) => finish(() => resolve({ status, stdout, stderr })));
  });
}

function copyBinary(dest, bytes) {
  const binDir = path.dirname(dest);
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const tmp = path.join(binDir, `.sing-box-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, bytes, { mode: 0o755 });
    fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, dest);
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    throw new Error("Could not prepare the TUN helper. Check disk space and try again.");
  }
}

async function prepareTunBinary({ source, dataDir, signal = null }, deps = {}) {
  const dest = tunBinaryPath(dataDir);
  const marker = `${dest}.src`;
  // Hash the original bytes up front; the marker has to describe what I copied.
  let bytes;
  try {
    bytes = fs.readFileSync(source);
  } catch {
    throw new Error("Could not read the tunnel helper for TUN setup.");
  }
  const hash = crypto.createHash("sha256").update(bytes).digest("hex");
  copyBinary(dest, bytes);

  // Drop the old marker before asking for elevation, so a cancelled prompt
  // never leaves a stale "ready" state behind.
  try {
    fs.unlinkSync(marker);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }

  const setcap = firstExisting(SETCAP_CANDIDATES, "setcap");
  const runner = deps.runElevated ?? runElevated;
  const result = await runner(setcap, [TUN_CAPABILITY, dest], signal);
  if (signal?.aborted) throw new Error("TUN permission setup cancelled.");
  if (result?.status !== 0) {
    const err = new Error(ADMIN_ERROR);
    // Keep raw pkexec/setcap output off the UI; the engine writes it to logs.
    err.detail = `${result?.stderr || ""}${result?.stdout || ""}`.trim();
    throw err;
  }

  try {
    fs.writeFileSync(marker, hash, { mode: 0o600 });
    fs.chmodSync(marker, 0o600);
  } catch {
    throw new Error("Could not save TUN setup state. Check disk space and try again.");
  }
  return dest;
}

module.exports = {
  TUN_CAPABILITY,
  tunBinaryPath,
  canElevate,
  preparedBinary,
  prepareTunBinary,
};

// Checks for the one-time pkexec TUN setup. I always inject runElevated here,
// so these tests never pop a polkit prompt or touch real capabilities.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  TUN_CAPABILITY,
  tunBinaryPath,
  canElevate,
  preparedBinary,
  prepareTunBinary,
} = require("../lib/linux-tun.cjs");

const FAKE_CORE = Buffer.from("#!/bin/sh\necho sing-box fake core\n");

function tmpDir(t, prefix = "mesh-tun-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSource(t, bytes = FAKE_CORE) {
  const dir = tmpDir(t, "mesh-tun-src-");
  const source = path.join(dir, "sing-box");
  fs.writeFileSync(source, bytes);
  return { source, dir };
}

function okElevated(calls) {
  return async (program, args) => {
    calls.push({ program, args });
    return { status: 0, stdout: "", stderr: "" };
  };
}

test("tunBinaryPath puts sing-box in bin/ under the data dir", () => {
  assert.equal(tunBinaryPath("/tmp/mesh-data"), path.join("/tmp/mesh-data", "bin", "sing-box"));
  assert.equal(TUN_CAPABILITY, "cap_net_admin+ep");
});

test("canElevate only allows non-root Linux with a working getuid", () => {
  assert.equal(canElevate("darwin", () => 501), false);
  assert.equal(canElevate("win32", () => 501), false);
  assert.equal(canElevate("linux", () => 0), false);
  assert.equal(canElevate("linux", null), false);
  assert.equal(canElevate("linux", () => { throw new Error("no getuid"); }), false);
  assert.equal(canElevate("linux", () => 1000), true);
});

test("preparedBinary tracks the source hash and missing files", async (t) => {
  const { source } = makeSource(t);
  const dataDir = tmpDir(t, "mesh-tun-data-");
  const dest = tunBinaryPath(dataDir);
  const calls = [];

  assert.equal(preparedBinary(source, dataDir), null);

  const prepared = await prepareTunBinary({ source, dataDir }, { runElevated: okElevated(calls) });
  assert.equal(prepared, dest);
  assert.equal(preparedBinary(source, dataDir), dest);

  // An app update changes the bundled bytes, so the marker no longer matches.
  fs.writeFileSync(source, Buffer.concat([FAKE_CORE, Buffer.from("v2\n")]));
  assert.equal(preparedBinary(source, dataDir), null);

  fs.writeFileSync(source, FAKE_CORE);
  assert.equal(preparedBinary(source, dataDir), dest);

  fs.unlinkSync(`${dest}.src`);
  assert.equal(preparedBinary(source, dataDir), null);

  await prepareTunBinary({ source, dataDir }, { runElevated: okElevated(calls) });
  fs.unlinkSync(dest);
  assert.equal(preparedBinary(source, dataDir), null);

  // Unreadable/missing source shouldn't blow up either.
  assert.equal(preparedBinary(path.join(dataDir, "missing"), dataDir), null);
});

test("prepareTunBinary copies bytes, chmods, elevates and writes the marker", async (t) => {
  const { source } = makeSource(t);
  const dataDir = tmpDir(t, "mesh-tun-data-");
  const dest = tunBinaryPath(dataDir);
  const calls = [];

  const result = await prepareTunBinary({ source, dataDir }, { runElevated: okElevated(calls) });
  assert.equal(result, dest);
  assert.deepEqual(fs.readFileSync(dest), FAKE_CORE);
  if (process.platform !== "win32") {
    // Windows has no POSIX mode bits to check here.
    assert.equal(fs.statSync(dest).mode & 0o777, 0o755);
    assert.equal(fs.statSync(path.dirname(dest)).mode & 0o777, 0o700);
  }

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [TUN_CAPABILITY, dest]);
  assert.equal(path.basename(calls[0].program), "setcap");

  const hash = crypto.createHash("sha256").update(FAKE_CORE).digest("hex");
  assert.equal(fs.readFileSync(`${dest}.src`, "utf8"), hash);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(`${dest}.src`).mode & 0o777, 0o600);
  }
});

test("prepareTunBinary surfaces denied elevation and drops the marker", async (t) => {
  const { source } = makeSource(t);
  const dataDir = tmpDir(t, "mesh-tun-data-");
  const dest = tunBinaryPath(dataDir);
  const calls = [];

  await prepareTunBinary({ source, dataDir }, { runElevated: okElevated(calls) });
  assert.ok(fs.existsSync(`${dest}.src`));

  await assert.rejects(
    prepareTunBinary({ source, dataDir }, {
      runElevated: async () => ({
        status: 126,
        stdout: "",
        stderr: "\u001b[31mError:\u001b[0m polkit authentication failed, sorry\n",
      }),
    }),
    (err) => {
      assert.equal(err.message, "Tunnel needs admin rights once. Approve the prompt or use proxy-only mode.");
      assert.match(err.detail, /polkit authentication failed/);
      return true;
    },
  );
  assert.equal(fs.existsSync(`${dest}.src`), false);
  assert.equal(preparedBinary(source, dataDir), null);
  assert.equal(calls.length, 1);
});

test("prepareTunBinary handles null status and rejects on missing source", async (t) => {
  const { source } = makeSource(t);
  const dataDir = tmpDir(t, "mesh-tun-data-");

  await assert.rejects(
    prepareTunBinary({ source, dataDir }, {
      runElevated: async () => ({ status: null, stdout: "", stderr: "" }),
    }),
    /Tunnel needs admin rights once\. Approve the prompt or use proxy-only mode\./,
  );
  assert.equal(fs.existsSync(`${tunBinaryPath(dataDir)}.src`), false);

  await assert.rejects(
    prepareTunBinary({ source: path.join(dataDir, "no-such-core"), dataDir }, {
      runElevated: okElevated([]),
    }),
    /Could not read the tunnel helper for TUN setup\./,
  );
});

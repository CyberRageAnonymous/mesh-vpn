const test = require("node:test");
const assert = require("node:assert/strict");
const { redact, cleanError, classifyError, ERRORS } = require("../lib/redact.cjs");

const UUID = "11111111-2222-3333-4444-555555555555";

test("ERRORS constants match the short public messages", () => {
  assert.equal(Object.isFrozen(ERRORS), true);
  assert.deepEqual(ERRORS, {
    admin: "Tunnel needs admin rights once. Approve the prompt or use proxy-only mode.",
    warpMissing: "WARP engine is missing. Reinstall Mesh VPN or add a relay.",
    psiphonMissing: "WARP helper is missing. Reinstall Mesh VPN or pick NL, GB, FI, US or IR.",
    warpUnreachable: "Could not reach WARP. Try again or pick another exit.",
    noTraffic: "The tunnel started but no traffic passed through it.",
    engineStopped: "Engine stopped unexpectedly.",
    warpStopped: "WARP engine stopped unexpectedly.",
    relayUnreachable: "Relay unreachable. Try another relay.",
    timeout: "Connection timed out. Try again.",
    startFailed: "Could not start the tunnel. Check the logs for details.",
  });
});

test("redact strips ANSI, UUIDs, share links, URLs, secret assignments and long opaque strings", () => {
  assert.equal(redact(null), "");
  assert.equal(redact(undefined), "");
  assert.equal(redact("\u001b[31merror\u001b[0m"), "error");

  const text = `user ${UUID} token=${"abc123secret"} vless://${UUID}@edge.example.workers.dev:443?security=tls`;
  const safe = redact(text);
  assert.equal(safe, "user <uuid> token=<redacted> vless://<redacted>");
  assert.equal(safe.includes(UUID), false);
  assert.equal(safe.includes("edge.example.workers.dev"), false);
  assert.equal(safe.includes("abc123secret"), false);

  assert.equal(redact("GET https://sub.example.com/list?token=12345"), "GET <url>");
  assert.equal(redact("SUB_TOKEN: my-token-value"), "SUB_TOKEN: <redacted>");
  assert.equal(redact("api_key=12345 password: pw authorization=Bearer"), "api_key=<redacted> password: <redacted> authorization=<redacted>");
  assert.equal(redact("blob " + "A".repeat(40) + " done"), "blob <redacted> done");
});

test("cleanError collapses lines and control chars, trims and truncates", () => {
  assert.equal(cleanError(""), "Something went wrong.");
  assert.equal(cleanError(null), "Something went wrong.");
  assert.equal(cleanError("  \n\t  "), "Something went wrong.");

  assert.equal(
    cleanError("\u001b[31mFATAL\u001b[0m: bad\r\n\u0007line\t here  \n"),
    "FATAL: bad line here"
  );
  assert.equal(cleanError("Short clean error."), "Short clean error.");

  const long = "first line, second line, third line, fourth line";
  const clipped = cleanError(long, 20);
  assert.equal(clipped, "first line, secon...");
  assert.equal(clipped.length, 20);
  assert.equal(clipped.includes("\n"), false);

  // Trailing separators before the ellipsis are cut cleanly.
  assert.equal(cleanError("aa, bb, cc, dd, ee", 10), "aa, bb...");
});

test("classifyError maps raw engine and Aether stderr tails to short public messages", () => {
  assert.equal(
    classifyError("\u001b[31mFATAL\u001b[0m [0000] TUNSETIFF: operation not permitted\npermission denied"),
    ERRORS.admin
  );
  assert.equal(
    classifyError("level=error setcap cap_net_admin+ep failed: operation not permitted", { warp: true }),
    ERRORS.admin
  );
  assert.equal(classifyError("Aether WARP engine is missing. Reinstall Mesh VPN or add a relay."), ERRORS.warpMissing);
  assert.equal(classifyError("WARP engine is missing. Reinstall Mesh VPN or add a relay."), ERRORS.warpMissing);
  assert.equal(
    classifyError("Aether Psiphon helper is missing. Reinstall Mesh VPN or use NL, GB, FI, US or IR."),
    ERRORS.psiphonMissing
  );
  assert.equal(classifyError("WARP helper is missing. Reinstall Mesh VPN or pick NL, GB, FI, US or IR."), ERRORS.psiphonMissing);
  assert.equal(
    classifyError("Aether WARP exited in GB instead of NL."),
    "WARP exited in GB instead of NL."
  );
  assert.equal(
    classifyError("Aether WARP exited in an unknown country instead of NL."),
    "WARP exited in an unknown country instead of NL."
  );
  assert.equal(classifyError("The tunnel started but no traffic passed through it."), ERRORS.noTraffic);
  assert.equal(classifyError("Engine stopped unexpectedly."), ERRORS.engineStopped);
  assert.equal(classifyError("WARP engine stopped unexpectedly.", { warp: true }), ERRORS.warpStopped);
  assert.equal(classifyError("Aether WARP did not start in time. Try again.", { warp: true }), ERRORS.warpUnreachable);
  assert.equal(classifyError("Tunnel did not become ready in time."), "Tunnel did not become ready in time.");
  assert.equal(classifyError("[2026-12-30] level=error readiness timeout"), ERRORS.timeout);
  assert.equal(classifyError("Could not start the tunnel: core died"), ERRORS.startFailed);
});

test("classifyError maps raw timeouts and log garbage without leaking secrets", () => {
  const timeout = `[2026-12-30] level=error dial tcp ${UUID} i/o timeout token=${"secretvalue"}`;
  assert.equal(classifyError(timeout), ERRORS.timeout);
  assert.equal(classifyError(timeout, { warp: true }), ERRORS.warpUnreachable);

  const garbage = "[2026-12-30] level=warn FATAL unexpected core state 0xdeadbeef signing secret=abcdef";
  assert.equal(classifyError(garbage), ERRORS.relayUnreachable);
  assert.equal(classifyError(garbage, { warp: true }), ERRORS.warpUnreachable);

  const short = `Add a relay first. Visit https://example.com/help?token=${UUID}`;
  const result = classifyError(short);
  assert.equal(result, "Add a relay first. Visit <url>");
  assert.equal(result.includes(UUID), false);
});

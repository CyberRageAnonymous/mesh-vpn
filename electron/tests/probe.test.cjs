"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const tls = require("node:tls");
const { spawnSync } = require("node:child_process");

const { parseTrace, socksProbe, DEFAULT_TIMEOUT_MS } = require("../lib/probe.cjs");

const TRACE_HOST = "www.cloudflare.com";
const TRACE_PORT = 443;
const SOCKS_OK = Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);

const FULL_TRACE = [
  "fl=1234:567",
  "h=www.cloudflare.com",
  "ip=1.2.3.4",
  "ts=1700000000.000000",
  "visit_scheme=https",
  "colo=FRA",
  "loc=DE",
  "tls=TLSv1.3",
  "http=http/2",
  "warp=off",
  "",
].join("\n");

function generateTestCert() {
  let dir = null;
  try {
    const version = spawnSync("openssl", ["version"], { encoding: "utf8" });
    if (version.error || version.status !== 0) return null;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-probe-tls-"));
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");
    const result = spawnSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "rsa:2048", "-nodes",
        "-keyout", keyPath, "-out", certPath, "-days", "1",
        "-subj", `/CN=${TRACE_HOST}`,
        "-addext", `subjectAltName=DNS:${TRACE_HOST}`,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    if (result.status !== 0) {
      fs.rmSync(dir, { recursive: true, force: true });
      return null;
    }
    const key = fs.readFileSync(keyPath, "utf8");
    const cert = fs.readFileSync(certPath, "utf8");
    return { dir, key, cert, secureContext: tls.createSecureContext({ key, cert }) };
  } catch {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    return null;
  }
}

function httpResponse(status, body, { chunked = false, contentLength = false } = {}) {
  const head = [
    `HTTP/1.1 ${status}`,
    chunked ? "Transfer-Encoding: chunked" : null,
    contentLength ? `Content-Length: ${Buffer.byteLength(body)}` : null,
    "Connection: close",
    "",
    "",
  ].filter((line) => line !== null).join("\r\n");

  if (!chunked) return head + body;
  const raw = Buffer.from(body);
  const parts = [head];
  const chunkSize = Math.max(1, Math.ceil(raw.length / 3));
  for (let i = 0; i < raw.length; i += chunkSize) {
    const piece = raw.subarray(i, i + chunkSize);
    parts.push(`${piece.length.toString(16)}\r\n`, piece, "\r\n");
  }
  parts.push("0\r\n\r\n");
  return parts;
}

// Minimal SOCKS5 handshake server. With tlsContext it upgrades the socket in
// place after the CONNECT reply, like WARP's local proxy does.
async function startFakeSocks(t, opts = {}) {
  const sockets = new Set();
  const secureSockets = new Set();
  const requests = [];
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let state = "greeting";
    let buf = Buffer.alloc(0);

    function upgradeToTls() {
      if (!opts.tlsContext) return;
      const secure = new tls.TLSSocket(socket, {
        isServer: true,
        secureContext: opts.tlsContext,
      });
      secureSockets.add(secure);
      secure.on("close", () => secureSockets.delete(secure));
      secure.on("error", () => {});
      let requestText = "";
      secure.on("data", (chunk) => {
        requestText += chunk.toString("latin1");
        if (requestText.includes("\r\n\r\n")) {
          requests.push({ kind: "http", text: requestText });
          const out = typeof opts.httpResponse === "function"
            ? opts.httpResponse(requestText)
            : opts.httpResponse;
          const parts = Array.isArray(out) ? out : [out];
          for (const part of parts) secure.write(part);
          secure.end();
        }
      });
    }

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (state === "greeting") {
        if (buf.length < 3) return;
        requests.push({ kind: "greeting", bytes: buf.subarray(0, 3) });
        buf = buf.subarray(3);
        state = "connect";
        if (opts.greetingReply === "close") { socket.destroy(); return; }
        if (opts.greetingReply === "hang") return;
        socket.write(opts.greetingReply ?? Buffer.from([0x05, 0x00]));
        if (opts.closeAfterGreeting) { socket.destroy(); return; }
      }
      if (state === "connect") {
        if (buf.length < 5) return;
        if (buf[0] !== 0x05 || buf[3] !== 0x03) { socket.destroy(); return; }
        const hostLen = buf[4];
        const total = 5 + hostLen + 2;
        if (buf.length < total) return;
        const host = buf.toString("ascii", 5, 5 + hostLen);
        const port = buf.readUInt16BE(total - 2);
        const extra = buf.subarray(total);
        buf = Buffer.alloc(0);
        requests.push({ kind: "connect", host, port });
        state = "tunnel";
        socket.removeAllListeners("data");
        if (opts.connectReply === "close") { socket.destroy(); return; }
        if (opts.connectReply === "hang") return;
        socket.write(opts.connectReply ?? SOCKS_OK);
        if (opts.closeAfterConnectReply) { socket.destroy(); return; }
        if (extra.length) socket.unshift(extra);
        upgradeToTls();
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
    server.listen(0, "127.0.0.1");
  });

  t.after(() => new Promise((resolve) => {
    for (const s of secureSockets) s.destroy();
    for (const s of sockets) s.destroy();
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));

  return { port: server.address().port, requests };
}

function assertHandshake(requests) {
  assert.deepEqual(
    requests.find((r) => r.kind === "greeting")?.bytes,
    Buffer.from([0x05, 0x01, 0x00]),
  );
  const connect = requests.find((r) => r.kind === "connect");
  assert.equal(connect?.host, TRACE_HOST);
  assert.equal(connect?.port, TRACE_PORT);
  const http = requests.find((r) => r.kind === "http")?.text ?? "";
  assert.match(http, /^GET \/cdn-cgi\/trace HTTP\/1\.1\r\n/);
  assert.match(http, /Host: www\.cloudflare\.com\r\n/i);
  assert.match(http, /Connection: close\r\n/i);
}

test("parseTrace extracts loc and colo from Cloudflare trace text", () => {
  assert.deepEqual(parseTrace(FULL_TRACE), { loc: "DE", colo: "FRA" });
  assert.equal(DEFAULT_TIMEOUT_MS, 6000);
});

test("parseTrace accepts fields at the start of the text", () => {
  assert.deepEqual(parseTrace("loc=US\ncolo=SJC\nip=1.2.3.4\n"), { loc: "US", colo: "SJC" });
  assert.deepEqual(parseTrace("colo=LHR"), { loc: null, colo: "LHR" });
  assert.deepEqual(parseTrace("loc=JP"), { loc: "JP", colo: null });
});

test("parseTrace keeps colo when loc is missing or unknown", () => {
  assert.deepEqual(parseTrace("ip=1.2.3.4\ncolo=FRA\n"), { loc: null, colo: "FRA" });
  assert.deepEqual(parseTrace("loc=XX\ncolo=FRA\n"), { loc: null, colo: "FRA" });
  assert.deepEqual(parseTrace("loc=T1\ncolo=LHR\n"), { loc: null, colo: "LHR" });
  assert.deepEqual(parseTrace("loc=de\ncolo=FRA\n"), { loc: null, colo: "FRA" });
  assert.deepEqual(parseTrace("loc=DEU\ncolo=FRA\n"), { loc: null, colo: "FRA" });
});

test("parseTrace keeps loc when colo is missing or invalid", () => {
  assert.deepEqual(parseTrace("loc=DE\n"), { loc: "DE", colo: null });
  assert.deepEqual(parseTrace("loc=DE\ncolo=FR\n"), { loc: "DE", colo: null });
  assert.deepEqual(parseTrace("loc=DE\ncolo=FRA1\n"), { loc: "DE", colo: null });
  assert.deepEqual(parseTrace("loc=DE\ncolo=fra\n"), { loc: "DE", colo: null });
});

test("parseTrace returns null when both fields are unusable or input is empty", () => {
  assert.equal(parseTrace("loc=XX\ncolo=bad"), null);
  assert.equal(parseTrace("loc=T1\ncolo=1234"), null);
  assert.equal(parseTrace("xloc=DE\nxcolo=FRA"), null);
  assert.equal(parseTrace("nothing useful here"), null);
  assert.equal(parseTrace(""), null);
  assert.equal(parseTrace(undefined), null);
  assert.equal(parseTrace(null), null);
});

test("socksProbe rejects invalid port arguments", async () => {
  for (const port of [0, -1, 70000, "abc", "", undefined, null, 12.5, NaN]) {
    await assert.rejects(() => socksProbe(port, { timeoutMs: 200 }), /valid SOCKS port/);
  }
});

test("socksProbe rejects a refused no-auth greeting", async (t) => {
  for (const greetingReply of [Buffer.from([0x05, 0x02]), Buffer.from([0x04, 0x00])]) {
    const { port, requests } = await startFakeSocks(t, { greetingReply });
    await assert.rejects(() => socksProbe(port, { timeoutMs: 1000 }), /refused the no-auth greeting/);
    assert.equal(requests.filter((r) => r.kind === "greeting").length, 1);
  }
});

test("socksProbe rejects nonzero SOCKS CONNECT replies and unknown address types", async (t) => {
  const status = await startFakeSocks(t, {
    connectReply: Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]),
  });
  await assert.rejects(() => socksProbe(status.port, { timeoutMs: 1000 }), /CONNECT failed \(5\)/);

  const badAtyp = await startFakeSocks(t, {
    connectReply: Buffer.from([0x05, 0x00, 0x00, 0x09]),
  });
  await assert.rejects(() => socksProbe(badAtyp.port, { timeoutMs: 1000 }), /unknown SOCKS address type/);
});

test("socksProbe rejects early connection closes", async (t) => {
  const beforeGreeting = await startFakeSocks(t, { greetingReply: "close" });
  await assert.rejects(
    () => socksProbe(beforeGreeting.port, { timeoutMs: 2000 }),
    /closed early/,
  );

  const beforeConnect = await startFakeSocks(t, { closeAfterGreeting: true });
  await assert.rejects(
    () => socksProbe(beforeConnect.port, { timeoutMs: 2000 }),
    /closed early/,
  );

  const beforeTls = await startFakeSocks(t, { closeAfterConnectReply: true });
  await assert.rejects(() => socksProbe(beforeTls.port, { timeoutMs: 2000 }));
});

test("socksProbe rejects when the server accepts but never replies", async (t) => {
  const noGreeting = await startFakeSocks(t, { greetingReply: "hang" });
  await assert.rejects(() => socksProbe(noGreeting.port, { timeoutMs: 150 }), /timed out/);

  const noConnect = await startFakeSocks(t, { connectReply: "hang" });
  await assert.rejects(() => socksProbe(noConnect.port, { timeoutMs: 150 }), /timed out/);
});

test("socksProbe TLS success and HTTP response handling", async (t) => {
  const cert = generateTestCert();
  t.after(() => {
    if (cert) fs.rmSync(cert.dir, { recursive: true, force: true });
  });
  if (!cert) {
    t.skip("openssl unavailable; skipping TLS success subtests");
    return;
  }

  const options = { ca: cert.cert, timeoutMs: 2000 };

  await t.test("content-length response returns country, colo and pingMs", async (t) => {
    const body = FULL_TRACE;
    const { port, requests } = await startFakeSocks(t, {
      tlsContext: cert.secureContext,
      httpResponse: httpResponse("200 OK", body, { contentLength: true }),
    });
    const result = await socksProbe(port, options);
    assert.equal(result.country, "DE");
    assert.equal(result.colo, "FRA");
    assert.equal(typeof result.pingMs, "number");
    assert.ok(Number.isFinite(result.pingMs) && result.pingMs >= 0);
    assertHandshake(requests);
  });

  await t.test("close-delimited response split across writes", async (t) => {
    const body = Buffer.from(FULL_TRACE);
    const parts = [
      httpResponse("200 OK", ""),
      body.subarray(0, 20),
      body.subarray(20),
    ];
    const { port, requests } = await startFakeSocks(t, {
      tlsContext: cert.secureContext,
      httpResponse: parts,
    });
    const result = await socksProbe(port, options);
    assert.equal(result.country, "DE");
    assert.equal(result.colo, "FRA");
    assert.ok(Number.isFinite(result.pingMs) && result.pingMs >= 0);
    assertHandshake(requests);
  });

  await t.test("chunked transfer-encoding response", async (t) => {
    const { port, requests } = await startFakeSocks(t, {
      tlsContext: cert.secureContext,
      httpResponse: httpResponse("200 OK", FULL_TRACE, { chunked: true }),
    });
    const result = await socksProbe(port, options);
    assert.equal(result.country, "DE");
    assert.equal(result.colo, "FRA");
    assert.ok(Number.isFinite(result.pingMs) && result.pingMs >= 0);
    assertHandshake(requests);
  });

  await t.test("skips domain and IPv6 bound addresses in SOCKS reply", async (t) => {
    const domainReply = Buffer.concat([
      Buffer.from([0x05, 0x00, 0x00, 0x03, 0x04]),
      Buffer.from("warp"),
      Buffer.from([0x01, 0xbb]),
    ]);
    const first = await startFakeSocks(t, {
      tlsContext: cert.secureContext,
      connectReply: domainReply,
      httpResponse: httpResponse("200 OK", "ip=1.2.3.4\nloc=US\ncolo=SJC\n", { contentLength: true }),
    });
    const firstResult = await socksProbe(first.port, options);
    assert.equal(firstResult.country, "US");
    assert.equal(firstResult.colo, "SJC");
    assertHandshake(first.requests);

    const ipv6Reply = Buffer.concat([
      Buffer.from([0x05, 0x00, 0x00, 0x04]),
      Buffer.alloc(16, 0x42),
      Buffer.from([0x01, 0xbb]),
    ]);
    const second = await startFakeSocks(t, {
      tlsContext: cert.secureContext,
      connectReply: ipv6Reply,
      httpResponse: httpResponse("200 OK", "loc=NL\ncolo=AMS\n"),
    });
    const secondResult = await socksProbe(second.port, options);
    assert.equal(secondResult.country, "NL");
    assert.equal(secondResult.colo, "AMS");
    assertHandshake(second.requests);
  });

  await t.test("non-200 HTTP response rejects", async (t) => {
    const { port } = await startFakeSocks(t, {
      tlsContext: cert.secureContext,
      httpResponse: httpResponse("503 Service Unavailable", "upstream down", { contentLength: true }),
    });
    await assert.rejects(() => socksProbe(port, options), /trace returned HTTP 503/);
  });

  await t.test("bad HTTP status line rejects", async (t) => {
    const { port } = await startFakeSocks(t, {
      tlsContext: cert.secureContext,
      httpResponse: "NOT-HTTP\r\n\r\nloc=DE\ncolo=FRA\n",
    });
    await assert.rejects(() => socksProbe(port, options), /bad trace response/);
  });

  await t.test("truncated content-length response rejects", async (t) => {
    const { port } = await startFakeSocks(t, {
      tlsContext: cert.secureContext,
      httpResponse: [
        "HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\n",
        "loc=DE\ncolo=FRA\n",
      ],
    });
    await assert.rejects(() => socksProbe(port, options), /truncated trace response/);
  });
});

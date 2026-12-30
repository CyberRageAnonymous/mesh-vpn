"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const tls = require("node:tls");
const { spawnSync } = require("node:child_process");

const {
  parseTrace,
  socksProbe,
  DEFAULT_TIMEOUT_MS,
  TRACE_IP,
  TRACE_SERVERNAME,
  FALLBACK_HOST,
  CONNECTIVITY_HOST,
} = require("../lib/probe.cjs");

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
        "-subj", `/CN=${TRACE_SERVERNAME}`,
        "-addext", `subjectAltName=DNS:${TRACE_SERVERNAME},DNS:${FALLBACK_HOST},DNS:${CONNECTIVITY_HOST}`,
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
          requests.push({ kind: "http", text: requestText, servername: secure.servername });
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
        if (buf[0] !== 0x05) { socket.destroy(); return; }
        const atyp = buf[3];
        let total;
        let host;
        if (atyp === 0x01) {
          if (buf.length < 10) return;
          total = 10;
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
        } else if (atyp === 0x03) {
          const hostLen = buf[4];
          total = 5 + hostLen + 2;
          if (buf.length < total) return;
          host = buf.toString("ascii", 5, 5 + hostLen);
        } else if (atyp === 0x04) {
          if (buf.length < 22) return;
          total = 22;
          host = buf.toString("hex", 4, 20);
        } else {
          socket.destroy();
          return;
        }
        const port = buf.readUInt16BE(total - 2);
        const extra = buf.subarray(total);
        buf = Buffer.alloc(0);
        requests.push({ kind: "connect", host, port, atyp });
        state = "tunnel";
        socket.removeAllListeners("data");
        // An exit that blocks 1.1.1.1: answer the IP CONNECT with SOCKS
        // "host unreachable" so the probe has to try its fallback target.
        if (opts.failIpConnect && atyp === 0x01) {
          socket.write(Buffer.from([0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }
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

function assertHandshake(requests, options = {}) {
  const host = options.host ?? TRACE_IP;
  const hostHeader = options.hostHeader ?? TRACE_SERVERNAME;
  const sni = options.sni ?? TRACE_SERVERNAME;
  const connectCount = options.connectCount ?? 1;
  assert.deepEqual(
    requests.find((r) => r.kind === "greeting")?.bytes,
    Buffer.from([0x05, 0x01, 0x00]),
  );
  const connects = requests.filter((r) => r.kind === "connect");
  assert.equal(connects.length, connectCount);
  const expectedAtyp = host === TRACE_IP ? 0x01 : 0x03;
  assert.ok(
    connects.some((c) => c.host === host && c.port === TRACE_PORT && c.atyp === expectedAtyp),
    `expected a CONNECT to ${host}:${TRACE_PORT}, got ${JSON.stringify(connects)}`,
  );
  const http = requests.find((r) => r.kind === "http");
  const text = http?.text ?? "";
  assert.match(text, /^GET \/cdn-cgi\/trace HTTP\/1\.1\r\n/);
  assert.match(text, new RegExp(`Host: ${hostHeader.replace(/\./g, "\\.")}\r\n`));
  assert.match(text, /Connection: close\r\n/i);
  assert.equal(http?.servername, sni);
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
    // A failure before the CONNECT is target-independent: no fallback attempt.
    assert.equal(requests.filter((r) => r.kind === "connect").length, 0);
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

test("socksProbe prefers the 1.1.1.1 target and falls back to the domain target", async (t) => {
  const cert = generateTestCert();
  t.after(() => {
    if (cert) fs.rmSync(cert.dir, { recursive: true, force: true });
  });
  if (!cert) {
    t.skip("openssl unavailable; skipping fallback subtests");
    return;
  }
  const options = { ca: cert.cert, timeoutMs: 3000 };

  // An exit that blocks 1.1.1.1 refuses the IP CONNECT, so the probe retries
  // with the original domain target and still gets a real trace.
  const blocked = await startFakeSocks(t, {
    tlsContext: cert.secureContext,
    failIpConnect: true,
    httpResponse: httpResponse("200 OK", FULL_TRACE, { contentLength: true }),
  });
  const result = await socksProbe(blocked.port, options);
  assert.equal(result.country, "DE");
  assert.equal(result.colo, "FRA");
  assert.deepEqual(
    blocked.requests.filter((r) => r.kind === "connect").map((c) => [c.host, c.atyp]),
    [[TRACE_IP, 0x01], [FALLBACK_HOST, 0x03]],
  );
  assertHandshake(blocked.requests, {
    host: FALLBACK_HOST,
    hostHeader: FALLBACK_HOST,
    sni: FALLBACK_HOST,
    connectCount: 2,
  });

  // A budget too small for the slow path reports the first failure instead of
  // starting a second attempt it could never finish.
  const tiny = await startFakeSocks(t, { failIpConnect: true });
  await assert.rejects(() => socksProbe(tiny.port, { timeoutMs: 300 }), /CONNECT failed \(4\)/);
  assert.equal(tiny.requests.filter((r) => r.kind === "connect").length, 1);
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


  await t.test("connectivity mode dials Google by name and accepts a 204", async (t) => {
    const { port, requests } = await startFakeSocks(t, {
      tlsContext: cert.secureContext,
      httpResponse: httpResponse("204 No Content", "", { contentLength: true }),
    });
    const result = await socksProbe(port, { mode: "connectivity", ca: cert.cert, timeoutMs: 3000 });
    assert.equal(result.country, null);
    assert.equal(result.colo, null);
    assert.equal(typeof result.pingMs, "number");
    assert.ok(Number.isFinite(result.pingMs) && result.pingMs >= 0);
    const connects = requests.filter((r) => r.kind === "connect");
    assert.deepEqual(connects.map((c) => [c.host, c.port, c.atyp]), [[CONNECTIVITY_HOST, TRACE_PORT, 0x03]]);
    const http = requests.find((r) => r.kind === "http");
    assert.match(http.text, /^GET \/generate_204 HTTP\/1\.1\r\n/);
    assert.match(http.text, new RegExp(`Host: ${CONNECTIVITY_HOST.replace(/\./g, "\\.")}\r\n`));
    assert.equal(http.servername, CONNECTIVITY_HOST);
  });

  await t.test("connectivity mode accepts a 200 and rejects other statuses", async (t) => {
    const ok = await startFakeSocks(t, {
      tlsContext: cert.secureContext,
      httpResponse: httpResponse("200 OK", "", { contentLength: true }),
    });
    const result = await socksProbe(ok.port, { mode: "connectivity", ca: cert.cert, timeoutMs: 3000 });
    assert.equal(result.country, null);
    assert.equal(result.colo, null);

    const bad = await startFakeSocks(t, {
      tlsContext: cert.secureContext,
      httpResponse: httpResponse("403 Forbidden", "nope", { contentLength: true }),
    });
    await assert.rejects(
      () => socksProbe(bad.port, { mode: "connectivity", ca: cert.cert, timeoutMs: 3000 }),
      /connectivity check returned HTTP 403/,
    );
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

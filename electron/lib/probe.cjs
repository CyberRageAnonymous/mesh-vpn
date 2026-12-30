// Sends a Cloudflare trace request through a SOCKS port. Round trip is
// the ping; loc/colo in the body say where traffic exits.

const net = require("node:net");
const tls = require("node:tls");

// The fast path talks to 1.1.1.1 by IP, so nothing has to resolve inside the
// tunnel: a domain CONNECT would make sing-box open a fresh DoH connection
// through the proxy just to learn where the trace host lives. 1.1.1.1 serves
// /cdn-cgi/trace under the cloudflare-dns.com certificate, so the TLS SNI and
// the Host header stay real Cloudflare names and the answer still carries
// loc and colo.
const TRACE_IP = "1.1.1.1";
const TRACE_PORT = 443;
const TRACE_SERVERNAME = "cloudflare-dns.com";
// Some exits block 1.1.1.1 outright. Those get the original domain CONNECT,
// which costs a remote DNS lookup through the tunnel but always resolves.
const FALLBACK_HOST = "www.cloudflare.com";

const DEFAULT_TIMEOUT_MS = 6000;
// Only swap targets while there is real budget left, so a dead tunnel still
// fails in about one attempt's time instead of paying for both targets.
const MIN_FALLBACK_MS = 500;
const USER_AGENT = "MeshVPN/0.1.0";

const TARGETS = [
  { kind: "trace", ip: [1, 1, 1, 1], host: TRACE_IP, servername: TRACE_SERVERNAME },
  { kind: "trace", ip: null, host: FALLBACK_HOST, servername: FALLBACK_HOST },
];
// The Cloudflare Worker relay can't dial Cloudflare IPs, so trace probes fail
// there no matter what. For relays I check a real Google 204 through the
// tunnel instead; country is not needed for a relay.
const CONNECTIVITY_HOST = "www.google.com";
const CONNECTIVITY_TARGETS = [
  { kind: "connectivity", ip: null, host: CONNECTIVITY_HOST, servername: CONNECTIVITY_HOST },
];

function field(text, name) {
  const match = new RegExp(`(?:^|\\n)${name}=([^\\s\\r]+)`).exec(text);
  return match ? match[1] : null;
}

// loc and colo each work alone. loc=XX can still leave a good colo, and the
// other way around; return null only when both are missing.
function parseTrace(text) {
  const body = String(text ?? "");
  const rawLoc = field(body, "loc");
  const rawColo = field(body, "colo");
  const loc = rawLoc && /^[A-Z]{2}$/.test(rawLoc) && rawLoc !== "XX" ? rawLoc : null;
  const colo = rawColo && /^[A-Z]{3}$/.test(rawColo) ? rawColo : null;
  return loc || colo ? { loc, colo } : null;
}

function decodeChunked(buffer) {
  const parts = [];
  let offset = 0;
  for (;;) {
    const lineEnd = buffer.indexOf("\r\n", offset);
    if (lineEnd === -1) return null;
    const sizeText = buffer.toString("ascii", offset, lineEnd).split(";")[0].trim();
    const size = Number.parseInt(sizeText, 16);
    if (!Number.isFinite(size) || size < 0) throw new Error("Bad chunked trace response.");
    if (size === 0) return Buffer.concat(parts);
    const dataStart = lineEnd + 2;
    if (buffer.length < dataStart + size + 2) return null;
    parts.push(buffer.subarray(dataStart, dataStart + size));
    offset = dataStart + size + 2;
  }
}

function connectRequest(target) {
  const portBytes = Buffer.from([(TRACE_PORT >> 8) & 0xff, TRACE_PORT & 0xff]);
  if (target.ip) {
    return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01, ...target.ip]), portBytes]);
  }
  const host = Buffer.from(target.host, "utf8");
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]), host, portBytes]);
}

// One attempt against one target. Resolves with the trace, or rejects with
// { error, sentConnect } so the caller can decide whether the fallback target
// is worth trying inside the remaining budget. `timeoutMs` is the shared
// deadline's remaining time, not a fresh budget.
function runAttempt(port, target, timeoutMs, options) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let socket = null;
    let tlsSocket = null;
    let settled = false;
    let stage = "connect";
    let sentConnect = false;
    let buffer = Buffer.alloc(0);
    const chunks = [];
    // Stage marks are only collected when the caller asks for them, so the
    // normal probe path costs nothing extra.
    const marks = {};
    const mark = (name) => {
      if (options.stages) marks[name] = Date.now() - startedAt;
    };

    const timer = setTimeout(() => fail(new Error("WARP probe timed out.")), timeoutMs);
    timer.unref?.();

    function cleanup() {
      clearTimeout(timer);
      try { tlsSocket?.destroy(); } catch { /* already gone */ }
      if (tlsSocket !== socket) {
        try { socket?.destroy(); } catch { /* already gone */ }
      }
    }

    function fail(err) {
      if (settled) return;
      settled = true;
      cleanup();
      reject({
        error: err instanceof Error ? err : new Error(String(err || "WARP probe failed.")),
        sentConnect,
      });
    }

    function succeed(value) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    }

    function completeBody(ended) {
      if (!chunks.length) return ended ? fail(new Error("WARP probe got no trace response.")) : undefined;
      const raw = Buffer.concat(chunks);
      const headerEnd = raw.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        if (ended) fail(new Error("WARP probe got a truncated trace response."));
        return undefined;
      }
      const head = raw.toString("ascii", 0, headerEnd);
      const status = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(head);
      if (!status) return fail(new Error("WARP probe got a bad trace response."));
      if (target.kind === "connectivity") {
        if (status[1] !== "204" && status[1] !== "200") {
          return fail(new Error(`WARP probe connectivity check returned HTTP ${status[1]}.`));
        }
        return succeed({
          pingMs: Math.max(0, Math.round(Date.now() - startedAt)),
          country: null,
          colo: null,
        });
      }
      if (status[1] !== "200") return fail(new Error(`WARP probe trace returned HTTP ${status[1]}.`));

      const afterHead = raw.subarray(headerEnd + 4);
      let body = null;
      if (/^transfer-encoding:\s*.*chunked/im.test(head)) {
        try {
          body = decodeChunked(afterHead);
        } catch (err) {
          return fail(err);
        }
        if (!body && ended) return fail(new Error("WARP probe got a truncated trace response."));
      } else {
        const lengthMatch = /^content-length:\s*(\d+)\s*$/im.exec(head);
        if (lengthMatch) {
          const length = Number(lengthMatch[1]);
          if (afterHead.length >= length) body = afterHead.subarray(0, length);
          else if (ended) return fail(new Error("WARP probe got a truncated trace response."));
        } else if (ended) {
          body = afterHead;
        }
      }
      if (!body) return undefined;

      const parsed = parseTrace(body.toString("utf8"));
      const result = {
        pingMs: Math.max(0, Math.round(Date.now() - startedAt)),
        country: parsed?.loc ?? null,
        colo: parsed?.colo ?? null,
      };
      if (options.stages) result.stages = { ...marks };
      return succeed(result);
    }

    function upgradeToTls(extra) {
      stage = "tls";
      socket.removeAllListeners("data");
      // Anything past the SOCKS reply belongs to TLS. I put it back before the
      // upgrade so the handshake never loses those first bytes.
      const leftover = extra && extra.length ? Buffer.from(extra) : null;
      if (leftover) socket.unshift(leftover);
      try {
        const tlsOptions = { socket, servername: target.servername };
        if (options.ca) tlsOptions.ca = options.ca;
        tlsSocket = tls.connect(tlsOptions);
      } catch (err) {
        return fail(err);
      }
      tlsSocket.once("error", fail);
      tlsSocket.on("secureConnect", () => {
        mark("tls");
        const path = target.kind === "connectivity" ? "/generate_204" : "/cdn-cgi/trace";
        tlsSocket.write(
          `GET ${path} HTTP/1.1\r\nHost: ${target.servername}\r\nUser-Agent: ${USER_AGENT}\r\nConnection: close\r\n\r\n`,
        );
      });
      tlsSocket.on("data", (data) => {
        chunks.push(data);
        completeBody(false);
      });
      tlsSocket.on("end", () => completeBody(true));
      tlsSocket.on("close", () => {
        if (!settled) completeBody(true);
      });
      return undefined;
    }

    function handleConnectReply() {
      if (buffer.length < 4) return;
      if (buffer[0] !== 0x05) return fail(new Error("WARP probe got a bad SOCKS reply."));
      if (buffer[1] !== 0x00) return fail(new Error(`WARP SOCKS CONNECT failed (${buffer[1]}).`));
      const atyp = buffer[3];
      let addrLength;
      if (atyp === 0x01) addrLength = 4;
      else if (atyp === 0x03) {
        if (buffer.length < 5) return;
        addrLength = 1 + buffer[4];
      } else if (atyp === 0x04) addrLength = 16;
      else return fail(new Error("WARP probe got an unknown SOCKS address type."));
      const total = 4 + addrLength + 2;
      if (buffer.length < total) return;
      const extra = buffer.subarray(total);
      buffer = Buffer.alloc(0);
      mark("dial");
      upgradeToTls(extra);
    }

    socket = net.connect({ host: "127.0.0.1", port });
    socket.once("error", (err) => {
      if (stage !== "tls" && err && err.code === "ECONNRESET") {
        fail(new Error("WARP probe connection closed early."));
        return;
      }
      fail(err);
    });
    socket.on("close", () => {
      if (settled || stage === "tls") return;
      fail(new Error("WARP probe connection closed early."));
    });
    socket.once("connect", () => {
      stage = "greeting";
      mark("connect");
      socket.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    socket.on("data", (chunk) => {
      if (settled) return;
      try {
        buffer = Buffer.concat([buffer, chunk]);
        if (stage === "greeting") {
          if (buffer.length < 2) return;
          if (buffer[0] !== 0x05 || buffer[1] !== 0x00) {
            fail(new Error("WARP SOCKS server refused the no-auth greeting."));
            return;
          }
          buffer = Buffer.from(buffer.subarray(2));
          stage = "connectReply";
          mark("greeting");
          sentConnect = true;
          socket.write(connectRequest(target));
          if (buffer.length) handleConnectReply();
          return;
        }
        if (stage === "connectReply") handleConnectReply();
      } catch (err) {
        fail(err);
      }
    });
  });
}

function socksProbe(socksPort, options = {}) {
  const port = Number(socksPort);
  const requested = Number(options.timeoutMs ?? options.timeout ?? DEFAULT_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(requested) && requested > 0 ? requested : DEFAULT_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      reject(new Error("WARP probe needs a valid SOCKS port."));
      return;
    }

    // Both targets share one deadline: the fallback is a safety net, not a
    // second full-length attempt.
    const targets = options.mode === "connectivity" ? CONNECTIVITY_TARGETS : TARGETS;
    const deadline = Date.now() + timeoutMs;
    let index = 0;
    let lastError = null;

    const runNext = () => {
      const target = targets[index];
      index += 1;
      const remaining = deadline - Date.now();
      if (!target || remaining <= 0) {
        reject(lastError || new Error("WARP probe timed out."));
        return;
      }
      runAttempt(port, target, remaining, options).then(resolve, ({ error, sentConnect }) => {
        lastError = error;
        // A failure before the CONNECT went out (bad greeting, dead SOCKS
        // port) is target-independent, and a tiny budget cannot finish the
        // slow path anyway; in both cases the first error is the real one.
        const budgetLeft = deadline - Date.now();
        if (index < targets.length && sentConnect && budgetLeft >= MIN_FALLBACK_MS) {
          runNext();
        } else {
          reject(error);
        }
      });
    };

    runNext();
  });
}

module.exports = {
  parseTrace,
  socksProbe,
  DEFAULT_TIMEOUT_MS,
  TRACE_IP,
  TRACE_PORT,
  TRACE_SERVERNAME,
  FALLBACK_HOST,
  CONNECTIVITY_HOST,
  MIN_FALLBACK_MS,
};

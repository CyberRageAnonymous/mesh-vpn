// Direct VLESS-over-WS handshake check against a local wrangler dev.
// I use it to verify the [0, 0] response header and clean 1008 rejections.

import assert from "node:assert/strict";

const port = Number(process.env.WRANGLER_PORT || 8787);
const wsPath = process.env.WS_PATH || "/mesh";
const uuid = process.env.UUID || "11111111-2222-3333-4444-555555555555";
const badUuid = process.env.BAD_UUID || "00000000-0000-0000-0000-000000000000";

function uuidBytes(value) {
  return Uint8Array.from(value.replace(/-/g, "").match(/.{2}/g).map((h) => parseInt(h, 16)));
}

function makeVlessRequest({ id, command = 1, port = 80, domain = "example.com", payload }) {
  const host = new TextEncoder().encode(domain);
  const out = new Uint8Array(1 + 16 + 1 + 1 + 2 + 1 + 1 + host.length + payload.length);
  let o = 0;
  out[o++] = 0; // version
  out.set(uuidBytes(id), o); o += 16;
  out[o++] = 0; // addons length
  out[o++] = command;
  out[o++] = (port >> 8) & 0xff;
  out[o++] = port & 0xff;
  out[o++] = 2; // domain address type
  out[o++] = host.length;
  out.set(host, o); o += host.length;
  out.set(payload, o);
  return out;
}

function openSocket() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
    ws.binaryType = "arraybuffer";
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("error", (e) => reject(e), { once: true });
  });
}

function waitForClose(ws) {
  return new Promise((resolve) => {
    ws.addEventListener("close", (e) => resolve(e.code), { once: true });
  });
}

// 1. Valid TCP request: first two bytes must be [0, 0], followed by HTTP response.
{
  const ws = await openSocket();
  const payload = new TextEncoder().encode("GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n");
  const data = makeVlessRequest({ id: uuid, payload });
  const collected = await new Promise((resolve, reject) => {
    const chunks = [];
    const timer = setTimeout(() => reject(new Error("timed out waiting for remote response")), 15000);
    ws.addEventListener("message", (e) => {
      chunks.push(new Uint8Array(e.data));
      const total = chunks.reduce((n, c) => n + c.length, 0);
      const merged = new Uint8Array(total);
      let o = 0;
      for (const c of chunks) { merged.set(c, o); o += c.length; }
      if (new TextDecoder().decode(merged).includes("HTTP/1.1 ")) {
        clearTimeout(timer);
        ws.close();
        resolve(merged);
      }
    });
    ws.addEventListener("error", (e) => { clearTimeout(timer); reject(e); });
    ws.send(data);
  });

  assert.deepEqual(Array.from(collected.slice(0, 2)), [0, 0], "VLESS response header must be [0, 0]");
  const text = new TextDecoder().decode(collected.slice(2));
  assert.ok(text.startsWith("HTTP/1.1 "), "expected HTTP response after VLESS header");
  console.log(`[handshake] VLESS response header: [${Array.from(collected.slice(0, 2)).join(", ")}]`);
  console.log(`[handshake] first remote bytes: ${text.slice(0, 60).replace(/\r\n/g, " ")}`);
}

// 2. Unknown UUID: close 1008.
{
  const ws = await openSocket();
  const closed = waitForClose(ws);
  const payload = new TextEncoder().encode("GET / HTTP/1.1\r\nHost: example.com\r\n\r\n");
  ws.send(makeVlessRequest({ id: badUuid, payload }));
  const code = await closed;
  assert.equal(code, 1008, "unknown UUID must close with 1008");
  console.log("[handshake] unknown UUID close code: 1008");
}

// 3. UDP command: close 1008.
{
  const ws = await openSocket();
  const closed = waitForClose(ws);
  ws.send(makeVlessRequest({ id: uuid, command: 2, port: 53, domain: "1.1.1.1", payload: new Uint8Array([1]) }));
  const code = await closed;
  assert.equal(code, 1008, "UDP command must close with 1008");
  console.log("[handshake] UDP command close code: 1008");
}

// 4. Bad version: close 1008.
{
  const ws = await openSocket();
  const closed = waitForClose(ws);
  const bad = makeVlessRequest({ id: uuid, payload: new Uint8Array([0]) });
  bad[0] = 9;
  ws.send(bad);
  const code = await closed;
  assert.equal(code, 1008, "bad version must close with 1008");
  console.log("[handshake] bad version close code: 1008");
}

// 5. Oversized first frame: close 1008, no outbound socket opened.
{
  const ws = await openSocket();
  const closed = waitForClose(ws);
  ws.send(new Uint8Array(9000).fill(0));
  const code = await closed;
  assert.equal(code, 1008, "oversized header must close with 1008");
  console.log("[handshake] oversized header close code: 1008");
}

console.log("[handshake] all checks passed");

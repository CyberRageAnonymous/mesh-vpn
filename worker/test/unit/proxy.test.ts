import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const connectMock = vi.fn();
vi.mock("cloudflare:sockets", () => ({ connect: (...args: unknown[]) => connectMock(...args) }));

import { handleVlessWebSocket, pumpWebSocketToRemote } from "../../src/proxy";

const UUID = "11111111-2222-3333-4444-555555555555";

class FakeWebSocket extends EventTarget {
  sent: Uint8Array[] = [];
  closes: Array<{ code: number; reason: string }> = [];

  accept(): void {}

  send(data: unknown): void {
    const view = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data as ArrayBuffer);
    this.sent.push(new Uint8Array(view));
  }

  close(code = 1000, reason = ""): void {
    this.closes.push({ code, reason });
    this.dispatchEvent(new Event("close"));
  }

  emitMessage(data: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: data as ArrayBuffer }));
  }
}

let activeServer: FakeWebSocket;

function makeFakeSocket(remoteChunks: Uint8Array[] = []) {
  const chunks: number[][] = [];
  const events: string[] = [];
  let releaseFirst: () => void = () => {};
  const firstWrite = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let writes = 0;
  const writer = {
    async write(chunk: Uint8Array) {
      writes += 1;
      events.push(`write:${writes}`);
      chunks.push(Array.from(chunk));
      if (writes === 1) await firstWrite;
    },
    async close() {
      events.push("close");
    },
    releaseLock() {
      events.push("releaseLock");
    },
  };
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of remoteChunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  const socket = {
    readable,
    writable: { getWriter: () => writer },
    close: () => {
      events.push("socket.close");
    },
  };
  return { socket: socket as unknown as Socket, chunks, events, releaseFirst };
}

function makeVlessRequest(address: string, payload: Uint8Array, command = 1): Uint8Array {
  const uuid = Uint8Array.from(UUID.replace(/-/g, "").match(/.{2}/g)!.map((h) => parseInt(h, 16)));
  const host = new TextEncoder().encode(address);
  const out = new Uint8Array(1 + 16 + 1 + 1 + 2 + 1 + 1 + host.length + payload.length);
  let o = 0;
  out[o++] = 0;
  out.set(uuid, o); o += 16;
  out[o++] = 0;
  out[o++] = command;
  out[o++] = 1; out[o++] = 187; // 443
  out[o++] = 2;
  out[o++] = host.length;
  out.set(host, o); o += host.length;
  out.set(payload, o);
  return out;
}

describe("pumpWebSocketToRemote", () => {
  it("keeps frames that arrive while the first payload write is pending", async () => {
    const ws = new FakeWebSocket();
    const { socket, chunks, releaseFirst } = makeFakeSocket();

    const pump = pumpWebSocketToRemote(ws as unknown as WebSocket, socket, new Uint8Array([1, 2, 3]));
    // Second frame shows up immediately, before the first write resolves.
    ws.emitMessage(new Uint8Array([4, 5, 6]).buffer);
    releaseFirst();
    await Promise.resolve();
    await Promise.resolve();

    expect(chunks).toEqual([
      [1, 2, 3],
      [4, 5, 6],
    ]);

    ws.dispatchEvent(new Event("close"));
    await pump;
  });

  it("flushes every queued write in order before closing on half-close", async () => {
    const ws = new FakeWebSocket();
    const { socket, chunks, events, releaseFirst } = makeFakeSocket();

    const pump = pumpWebSocketToRemote(ws as unknown as WebSocket, socket, new Uint8Array([1]));
    ws.emitMessage(new Uint8Array([2]).buffer);
    ws.emitMessage(new Uint8Array([3]).buffer);
    ws.emitMessage(new Uint8Array([4]).buffer);
    // Client is done writing while the first write is still blocked.
    ws.dispatchEvent(new Event("close"));
    releaseFirst();
    await pump;

    expect(chunks).toEqual([[1], [2], [3], [4]]);
    expect(events).toEqual(["write:1", "write:2", "write:3", "write:4", "close"]);
  });

  it("closes with 1009 and stops queuing once the buffer cap is exceeded", async () => {
    const ws = new FakeWebSocket();
    const { socket, chunks, events, releaseFirst } = makeFakeSocket();

    const pump = pumpWebSocketToRemote(ws as unknown as WebSocket, socket, new Uint8Array([1]));
    // The remote write stalls while the client keeps pushing big frames.
    ws.emitMessage(new Uint8Array(3 * 1024 * 1024).buffer);
    ws.emitMessage(new Uint8Array(3 * 1024 * 1024).buffer);

    expect(ws.closes).toEqual([{ code: 1009, reason: "queue too large" }]);

    // Once closed, further frames are ignored: no second close, no more bytes held.
    ws.emitMessage(new Uint8Array(1024).buffer);
    expect(ws.closes).toHaveLength(1);

    releaseFirst();
    await expect(pump).rejects.toThrow("queue too large");

    // The buffered backlog was dropped and the writer still shut down cleanly.
    expect(chunks).toEqual([[1]]);
    expect(events).toEqual(["write:1", "close"]);
  });
});

describe("handleVlessWebSocket", () => {
  beforeEach(() => {
    connectMock.mockReset();
    activeServer = undefined as unknown as FakeWebSocket;
    vi.stubGlobal("WebSocketPair", class {
      constructor() {
        activeServer = new FakeWebSocket();
        return [{}, activeServer];
      }
    });
    // Node's global Response rejects 101; Workers returns one for WS upgrades.
    vi.stubGlobal("Response", class {
      status: number;
      constructor(_body: unknown, init?: { status?: number }) {
        this.status = init?.status ?? 200;
      }
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function handshake() {
    const request = new Request("https://edge.example.workers.dev/mesh", {
      headers: { Upgrade: "websocket" },
    });
    const response = handleVlessWebSocket(request, { UUID: UUID, WS_PATH: "/mesh" });
    expect(response.status).toBe(101);
    return activeServer;
  }

  it("reassembles a VLESS header split across WS frames and forwards all payload bytes", async () => {
    const payload = new Uint8Array([0x16, 0x03, 0x01, 0x00, 0x20, 1, 2, 3, 4, 5]);
    const req = makeVlessRequest("www.google.com", payload);
    const { socket, chunks, releaseFirst } = makeFakeSocket([new Uint8Array([0x03, 0x00])]);
    connectMock.mockReturnValue(socket);

    const server = handshake();
    const headerEnd = req.length - payload.length;
    // Split inside the UUID, inside the address, and then the payload frame.
    server.emitMessage(req.slice(0, 10).buffer as ArrayBuffer);
    expect(connectMock).not.toHaveBeenCalled();
    server.emitMessage(req.slice(10, headerEnd - 2).buffer as ArrayBuffer);
    expect(connectMock).not.toHaveBeenCalled();
    server.emitMessage(req.slice(headerEnd - 2).buffer as ArrayBuffer);
    releaseFirst();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(connectMock).toHaveBeenCalledWith({ hostname: "www.google.com", port: 443 });
    expect(chunks).toEqual([Array.from(payload)]);
    expect(Array.from(server.sent[0])).toEqual([0, 0, 3, 0]);
  });

  it("accepts a first frame larger than 8192 bytes when only the header is small", async () => {
    const payload = new Uint8Array(12000).fill(0xab);
    const req = makeVlessRequest("www.google.com", payload);
    const { socket, chunks, releaseFirst } = makeFakeSocket();
    connectMock.mockReturnValue(socket);

    const server = handshake();
    server.emitMessage(req.buffer as ArrayBuffer);
    releaseFirst();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(connectMock).toHaveBeenCalledWith({ hostname: "www.google.com", port: 443 });
    expect(chunks).toEqual([Array.from(payload)]);
  });

  it("rejects a bad UUID with 1008 even when the header arrives split", () => {
    const req = makeVlessRequest("www.google.com", new Uint8Array([7]));
    req[1] ^= 0xff;
    const server = handshake();
    server.emitMessage(req.slice(0, 8).buffer);
    server.emitMessage(req.slice(8).buffer);
    expect(connectMock).not.toHaveBeenCalled();
    expect(server.closes.at(-1)?.code).toBe(1008);
  });

  it("rejects UDP command with 1008 when the header arrives split", () => {
    const req = makeVlessRequest("8.8.8.8", new Uint8Array([7]), 2);
    const server = handshake();
    server.emitMessage(req.slice(0, 12).buffer);
    server.emitMessage(req.slice(12).buffer);
    expect(connectMock).not.toHaveBeenCalled();
    expect(server.closes.at(-1)?.code).toBe(1008);
  });
});

import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:sockets", () => ({ connect: vi.fn() }));

import { pumpWebSocketToRemote } from "../../src/proxy";

class FakeWebSocket extends EventTarget {
  close(): void {}
}

function makeFakeSocket() {
  const chunks: number[][] = [];
  let releaseFirst: () => void = () => {};
  const firstWrite = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let writes = 0;
  const writer = {
    write(chunk: Uint8Array) {
      chunks.push(Array.from(chunk));
      writes += 1;
      return writes === 1 ? firstWrite : Promise.resolve();
    },
    close: async () => {},
    releaseLock: () => {},
  };
  const socket = {
    readable: new ReadableStream(),
    writable: { getWriter: () => writer },
    close: () => {},
  };
  return { socket: socket as unknown as Socket, chunks, releaseFirst };
}

describe("pumpWebSocketToRemote", () => {
  it("keeps frames that arrive while the first payload write is pending", async () => {
    const ws = new FakeWebSocket();
    const { socket, chunks, releaseFirst } = makeFakeSocket();

    const pump = pumpWebSocketToRemote(ws as unknown as WebSocket, socket, new Uint8Array([1, 2, 3]));
    // Second frame shows up immediately, before the first write resolves.
    ws.dispatchEvent(new MessageEvent("message", { data: new Uint8Array([4, 5, 6]).buffer }));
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
});

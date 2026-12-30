import { connect } from "cloudflare:sockets";
import {
  isAllowedUuid,
  makeVlessResponseHeader,
  parseUuidList,
  parseVlessHeader,
  VlessIncompleteHeaderError,
  VlessParseError,
} from "./vless";
import type { Env } from "./config";

const MAX_HEADER_BYTES = 8192;
// A single WS frame can carry the VLESS header plus a large TLS ClientHello
// (ECH / post-quantum key shares). Cap the reassembly buffer, not the payload.
const MAX_INITIAL_BUFFER = MAX_HEADER_BYTES + 65536;
// A fast client can outrun a slow remote. I hold at most this much queued
// before I drop the connection, so a stalled site can't eat my isolate memory.
const MAX_QUEUE_BYTES = 4 * 1024 * 1024;

interface WsPair {
  0: WebSocket;
  1: WebSocket;
}

function getAllowedUuids(env: Env): Set<string> {
  const allowed = new Set<string>();
  for (const id of parseUuidList(env.UUIDS)) allowed.add(id);
  for (const id of parseUuidList(env.UUID)) allowed.add(id);
  return allowed;
}

function closeQuietly(ws: WebSocket, code = 1000, reason = ""): void {
  try {
    ws.close(code, reason);
  } catch {
    // already closed
  }
}

function safeCloseSocket(socket: Socket): void {
  try {
    socket.close();
  } catch {
    // ignore
  }
}

function toBinaryChunk(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) {
    if (data.byteLength === 0) return null;
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (view.byteLength === 0) return null;
    return view;
  }
  // Text frames are not part of VLESS over WS; ignore.
  return null;
}

async function pumpRemoteToWebSocket(
  socket: Socket,
  ws: WebSocket,
  sendHeaderFirst: boolean,
): Promise<void> {
  const reader = socket.readable.getReader();
  let headerSent = !sendHeaderFirst;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (!headerSent) {
        // Prefix the VLESS response header to the first chunk.
        const header = makeVlessResponseHeader();
        const merged = new Uint8Array(header.byteLength + value.byteLength);
        merged.set(header, 0);
        merged.set(value, header.byteLength);
        ws.send(merged);
        headerSent = true;
      } else {
        ws.send(value);
      }
    }

    if (!headerSent) {
      // Remote closed before sending data; still send the response header so the client
      // can finish the handshake.
      ws.send(makeVlessResponseHeader());
    }
  } finally {
    reader.releaseLock();
  }
}

export async function pumpWebSocketToRemote(
  ws: WebSocket,
  socket: Socket,
  firstPayload: Uint8Array,
  pending: Uint8Array[] = [],
): Promise<void> {
  const writer = socket.writable.getWriter();
  const queue: Uint8Array[] = [];
  let queuedBytes = 0;
  const enqueue = (chunk: Uint8Array) => {
    queue.push(chunk);
    queuedBytes += chunk.byteLength;
  };
  if (firstPayload.byteLength > 0) enqueue(firstPayload);
  for (const chunk of pending) {
    if (chunk.byteLength > 0) enqueue(chunk);
  }
  let ended = false;
  let errored = false;
  let overflow = false;
  let wake: (() => void) | null = null;

  const signal = () => {
    const fn = wake;
    wake = null;
    fn?.();
  };

  // Register the listener before writing the first chunk. sing-box can send
  // the VLESS header and the payload in separate frames, and even one big TLS
  // ClientHello can arrive split across frames.
  const onMessage = (event: Event) => {
    // Once the pump is closing or the client is being dropped, frames are
    // ignored so nothing can grow the queue after the fact.
    if (ended || overflow) return;
    const chunk = toBinaryChunk((event as MessageEvent).data);
    if (!chunk) return;
    if (queuedBytes + chunk.byteLength > MAX_QUEUE_BYTES) {
      // The client is outrunning the remote. I close with 1009 and drop
      // whatever is still buffered instead of buffering without limit.
      overflow = true;
      ended = true;
      queue.length = 0;
      queuedBytes = 0;
      closeQuietly(ws, 1009, "queue too large");
      signal();
      return;
    }
    enqueue(chunk);
    signal();
  };

  const onClose = () => {
    ended = true;
    signal();
  };

  const onError = () => {
    ended = true;
    errored = true;
    signal();
  };

  ws.addEventListener("message", onMessage);
  ws.addEventListener("close", onClose);
  ws.addEventListener("error", onError);

  try {
    while (true) {
      // Await each write in order so stream backpressure reaches the client
      // and every queued byte is flushed before close(), even on half-close.
      while (queue.length > 0) {
        const chunk = queue.shift()!;
        queuedBytes -= chunk.byteLength;
        await writer.write(chunk);
      }
      if (ended) break;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
    if (errored) throw new Error("websocket error");
    if (overflow) throw new Error("queue too large");
  } finally {
    ws.removeEventListener("message", onMessage);
    ws.removeEventListener("close", onClose);
    ws.removeEventListener("error", onError);
    try {
      await writer.close();
    } catch {
      try {
        writer.releaseLock();
      } catch {
        // ignore
      }
    }
  }
}

export function handleVlessWebSocket(request: Request, env: Env): Response {
  const upgrade = request.headers.get("Upgrade");
  if (!upgrade || upgrade.toLowerCase() !== "websocket") {
    return new Response("not found", { status: 404 });
  }

  const pair = new WebSocketPair() as unknown as WsPair;
  const client = pair[0];
  const server = pair[1];
  server.accept();

  const allowed = getAllowedUuids(env);

  let socket: Socket | null = null;
  let stage: "header" | "proxy" = "header";
  let closed = false;
  const headerParts: Uint8Array[] = [];
  let headerBytes = 0;

  const fail = (code = 1008, reason = "") => {
    if (closed) return;
    closed = true;
    if (socket) safeCloseSocket(socket);
    closeQuietly(server, code, reason);
  };

  server.addEventListener("message", (event: MessageEvent) => {
    if (stage !== "header" || closed) return;

    const chunk = toBinaryChunk(event.data);
    if (!chunk) {
      fail(1003, "unsupported message");
      return;
    }
    headerParts.push(chunk);
    headerBytes += chunk.byteLength;
    if (headerBytes > MAX_INITIAL_BUFFER) {
      fail(1009, "header too large");
      return;
    }

    let merged = new Uint8Array(headerBytes);
    let offset = 0;
    for (const part of headerParts) {
      merged.set(part, offset);
      offset += part.byteLength;
    }

    let req;
    try {
      req = parseVlessHeader(merged);
    } catch (err) {
      if (err instanceof VlessIncompleteHeaderError) {
        if (headerBytes > MAX_HEADER_BYTES) fail(1009, "header too large");
        return;
      }
      if (err instanceof VlessParseError) {
        fail(1008, "bad request");
        return;
      }
      fail(1011, "error");
      return;
    }

    stage = "proxy";
    headerParts.length = 0;
    try {
      if (!isAllowedUuid(req.uuid, allowed)) {
        // Do not open any outbound socket for unknown users.
        fail(1008, "unauthorized");
        return;
      }

      if (req.command === 2) {
        // UDP associate not supported on Workers TCP sockets.
        fail(1008, "udp not supported");
        return;
      }
      if (req.command !== 1) {
        fail(1008, "unsupported command");
        return;
      }

      socket = connect({ hostname: req.address, port: req.port });

      // Pipe both directions. If either side fails, close everything.
      const remoteToWs = pumpRemoteToWebSocket(socket, server, true)
        .then(() => {
          closeQuietly(server, 1000);
        })
        .catch(() => {
          fail(1011, "proxy error");
        });

      const wsToRemote = pumpWebSocketToRemote(server, socket, req.payload).catch(() => {
        if (socket) safeCloseSocket(socket);
      });

      // When WS->remote ends (after flushing queued writes), make sure we don't
      // leak the socket. A WS close must not kill the socket before the writes
      // that were already queued have drained.
      wsToRemote.finally(() => {
        if (socket) safeCloseSocket(socket);
      });

      // Also handle remote->ws completion.
      void remoteToWs;
    } catch {
      fail(1011, "error");
    }
  });

  server.addEventListener("close", () => {
    closed = true;
  });

  server.addEventListener("error", () => {
    if (socket) safeCloseSocket(socket);
    closed = true;
  });

  return new Response(null, { status: 101, webSocket: client as unknown as WebSocket });
}

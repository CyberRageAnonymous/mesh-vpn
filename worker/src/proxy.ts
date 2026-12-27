import { connect } from "cloudflare:sockets";
import { isAllowedUuid, makeVlessResponseHeader, parseUuidList, parseVlessHeader, VlessParseError } from "./vless";
import type { Env } from "./config";

const MAX_HEADER_BYTES = 8192;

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
): Promise<void> {
  const writer = socket.writable.getWriter();
  let closed = false;

  const closeWriter = async () => {
    if (closed) return;
    closed = true;
    try {
      await writer.close();
    } catch {
      try {
        writer.releaseLock();
      } catch {
        // ignore
      }
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let cleanup = () => {};

      const settle = (done: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        done();
      };

      // Register the listener before writing the first chunk. sing-box can
      // send the VLESS header and the payload in separate frames, and even
      // one big TLS ClientHello can arrive split across frames. If I wait on
      // the first write first, those frames land before the listener exists
      // and get dropped, so big sites (Google, Cloudflare) just hang.
      const onMessage = (event: Event) => {
        const data = (event as MessageEvent).data;
        let chunk: Uint8Array | null = null;
        if (data instanceof ArrayBuffer) {
          if (data.byteLength === 0) return;
          chunk = new Uint8Array(data);
        } else if (ArrayBuffer.isView(data)) {
          const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          if (view.byteLength === 0) return;
          chunk = view;
        } else {
          // Text frames are not part of VLESS over WS; ignore.
          return;
        }
        writer.write(chunk).catch((err) => settle(() => reject(err)));
      };

      const onClose = () => {
        settle(() => resolve());
      };

      const onError = () => {
        settle(() => reject(new Error("websocket error")));
      };

      cleanup = () => {
        ws.removeEventListener("message", onMessage);
        ws.removeEventListener("close", onClose);
        ws.removeEventListener("error", onError);
      };

      ws.addEventListener("message", onMessage);
      ws.addEventListener("close", onClose);
      ws.addEventListener("error", onError);

      if (firstPayload.byteLength > 0) {
        writer.write(firstPayload).catch((err) => settle(() => reject(err)));
      }
    });
  } finally {
    await closeWriter();
  }
}

function toArrayBuffer(data: unknown): ArrayBuffer | null {
  if (data instanceof ArrayBuffer) return data;
  if (ArrayBuffer.isView(data)) {
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  }
  return null;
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

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (socket) safeCloseSocket(socket);
    closeQuietly(server, 1000);
  };

  const fail = (code = 1008, reason = "") => {
    if (closed) return;
    closed = true;
    if (socket) safeCloseSocket(socket);
    closeQuietly(server, code, reason);
  };

  server.addEventListener("message", async (event: MessageEvent) => {
    if (stage !== "header" || closed) return;
    stage = "proxy";

    try {
      const raw = toArrayBuffer(event.data);
      if (!raw) {
        fail(1003, "unsupported message");
        return;
      }
      if (raw.byteLength > MAX_HEADER_BYTES) {
        fail(1009, "header too large");
        return;
      }

      const req = parseVlessHeader(raw);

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

      // When WS->remote ends, make sure we don't leak the socket.
      wsToRemote.finally(() => {
        if (socket) {
          try {
            socket.close();
          } catch {
            // ignore
          }
        }
      });

      // Also handle remote->ws completion.
      void remoteToWs;
    } catch (err) {
      if (err instanceof VlessParseError) {
        fail(1008, "bad request");
        return;
      }
      fail(1011, "error");
    }
  });

  server.addEventListener("close", () => {
    if (socket) safeCloseSocket(socket);
    closed = true;
  });

  server.addEventListener("error", () => {
    if (socket) safeCloseSocket(socket);
    closed = true;
  });

  return new Response(null, { status: 101, webSocket: client as unknown as WebSocket });
}

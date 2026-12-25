import type { ConnectionStatus } from "./types";

export type PillTone = "tone-ok" | "tone-warn" | "tone-error" | "tone-idle";

export function connectionMeta(status: ConnectionStatus): { label: string; tone: PillTone; helper: string } {
  switch (status) {
    case "connected":
      return { label: "Protected", tone: "tone-ok", helper: "Tap to disconnect" };
    case "connecting":
      return { label: "Connecting…", tone: "tone-warn", helper: "Tap to disconnect" };
    case "disconnecting":
      return { label: "Disconnecting…", tone: "tone-warn", helper: "One moment" };
    case "error":
      return { label: "Connection issue", tone: "tone-error", helper: "Tap to try again" };
    default:
      return { label: "Unprotected", tone: "tone-idle", helper: "Tap to connect" };
  }
}

// Fastest live relay only. The built-in WARP node has no health entry and
// never wins this race — a missing kind counts as a normal relay.
export function fastestOnlineNodeId(state: {
  nodes: { id: string; kind?: string }[];
  health: Record<string, { status: string; latencyMs: number | null }>;
}): string | null {
  let bestId: string | null = null;
  let bestMs = Infinity;
  for (const node of state.nodes) {
    if (node.kind === "warp") continue;
    const h = state.health[node.id];
    if (h && h.status === "online" && h.latencyMs !== null && h.latencyMs < bestMs) {
      bestMs = h.latencyMs;
      bestId = node.id;
    }
  }
  return bestId;
}

import { createMockHost } from "./mockHost";
import type { MeshState } from "./types";

// Host RPC bridge. Electron and Android inject window.MeshHost and reply
// through __meshResolve / __meshEvent. In a plain browser this falls back
// to mockHost.ts with the same protocol and shapes.

interface MeshHostLike {
  postMessage: (json: string) => void;
}

type EventListener = (event: unknown) => void;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: number | undefined;
}

declare global {
  interface Window {
    MeshHost?: MeshHostLike;
    __meshResolve?: (id: string, responseJson: string) => void;
    __meshEvent?: (eventJson: string) => void;
  }
}

class MeshBridge {
  private seq = 0;
  private pending = new Map<string, PendingCall>();
  private listeners = new Set<EventListener>();
  private mock: ReturnType<typeof createMockHost> | null = null;
  private installed = false;

  constructor() {
    this.install();
  }

  private install() {
    if (this.installed) return;
    this.installed = true;

    window.__meshResolve = (id, responseJson) => {
      const call = this.pending.get(id);
      if (!call) return;
      this.pending.delete(id);
      if (call.timer !== undefined) window.clearTimeout(call.timer);
      let parsed: { ok?: boolean; result?: unknown; error?: string };
      try {
        parsed = JSON.parse(responseJson) as typeof parsed;
      } catch {
        call.reject(new Error("The host sent a reply we could not read."));
        return;
      }
      if (parsed.ok) call.resolve(parsed.result);
      else call.reject(new Error(parsed.error || "The host reported an error."));
    };

    window.__meshEvent = (eventJson) => {
      let event: unknown;
      try {
        event = JSON.parse(eventJson);
      } catch {
        return;
      }
      for (const fn of this.listeners) fn(event);
    };

    if (!window.MeshHost) {
      this.mock = createMockHost((event) => {
        // Route mock events through the same global the real hosts use.
        window.__meshEvent?.(JSON.stringify(event));
      });
    }
  }

  get usingMock(): boolean {
    return this.mock !== null;
  }

  onEvent(fn: EventListener): () => void {
    this.install();
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.install();
    this.seq += 1;
    const id = String(this.seq);
    const request = { id, method, params };

    return new Promise<T>((resolve, reject) => {
      // Connects can wait on the VPN consent prompt, a Smart Route scan, the
      // pinned-then-fresh Aether fallback and the tunnel probe. Hosts push
      // state events in the meantime, so I don't call a late reply dead.
      const timer = window.setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error("The host did not answer in time. Try again."));
        }
      }, 300_000);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      if (this.mock) {
        // Small delay so button spinners are visible in the demo too.
        window.setTimeout(() => {
          const response = this.mock?.handle(method, params);
          window.__meshResolve?.(id, JSON.stringify(response ?? { ok: false, error: "Demo host unavailable." }));
        }, 60);
        return;
      }

      try {
        window.MeshHost?.postMessage(JSON.stringify(request));
      } catch {
        this.pending.delete(id);
        window.clearTimeout(timer);
        reject(new Error("Could not reach the app host."));
      }
    });
  }
}

export const bridge = new MeshBridge();

export function isMeshState(value: unknown): value is MeshState {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Partial<MeshState>;
  return Array.isArray(v.nodes) && typeof v.settings === "object" && v.settings !== null && typeof v.traffic === "object";
}

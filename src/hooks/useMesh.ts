import { useCallback, useEffect, useRef, useState } from "react";
import { bridge, isMeshState } from "../bridge";
import type {
  AddNodesParams,
  MeshState,
  Settings,
  ToastItem,
  ToastTone,
} from "../types";

// Single store for the whole app. The host owns the truth: every mutating
// RPC returns the full MeshState, and the host also broadcasts state
// events. We just keep the latest copy and hand out actions.

let toastSeq = 0;

export interface MeshActions {
  refresh: () => Promise<void>;
  connect: (nodeId?: string) => Promise<boolean>;
  disconnect: () => Promise<boolean>;
  togglePower: () => Promise<void>;
  selectNode: (nodeId: string) => Promise<boolean>;
  updateSettings: (patch: Partial<Settings>) => Promise<boolean>;
  addNodes: (params: AddNodesParams) => Promise<boolean>;
  removeNode: (nodeId: string) => Promise<boolean>;
  testNodes: () => Promise<boolean>;
  refreshSubscriptions: () => Promise<boolean>;
  resetTraffic: () => Promise<boolean>;
  clearLogs: () => Promise<boolean>;
  copyText: (text: string, successMessage?: string) => Promise<boolean>;
  openExternal: (url: string) => Promise<boolean>;
  isPending: (method: string) => boolean;
  pushToast: (message: string, tone?: ToastTone) => void;
  dismissToast: (id: string) => void;
}

export function useMesh() {
  const [state, setState] = useState<MeshState | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const toastTimers = useRef<Map<string, number>>(new Map());

  const pushToast = useCallback((message: string, tone: ToastTone = "info") => {
    toastSeq += 1;
    const id = `toast-${toastSeq}`;
    setToasts((prev) => [...prev.slice(-2), { id, message, tone }]);
    const timer = window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
      toastTimers.current.delete(id);
    }, 3200);
    toastTimers.current.set(id, timer);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
    const timer = toastTimers.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimers.current.delete(id);
    }
  }, []);

  // State lands through one scheduler: hosts fire several updates per tick
  // (connecting -> connected -> traffic), so I keep only the newest state
  // and apply it once per animation frame. States that serialize the same
  // as the last rendered one are dropped entirely — that is the churn.
  const lastStateJson = useRef<string | null>(null);
  const queuedState = useRef<MeshState | null>(null);
  const stateFrame = useRef<number | null>(null);

  const applyState = useCallback((next: MeshState) => {
    queuedState.current = next;
    if (stateFrame.current !== null) return;
    stateFrame.current = window.requestAnimationFrame(() => {
      stateFrame.current = null;
      const latest = queuedState.current;
      queuedState.current = null;
      if (!latest) return;
      const json = JSON.stringify(latest);
      if (json === lastStateJson.current) return;
      lastStateJson.current = json;
      setState(latest);
    });
  }, []);

  // Host events: state pushes and optional host toasts.
  useEffect(() => {
    const off = bridge.onEvent((event) => {
      if (typeof event !== "object" || event === null) return;
      const e = event as { type?: string; state?: MeshState; message?: string; tone?: ToastTone };
      if (e.type === "state" && isMeshState(e.state)) {
        applyState(e.state);
        setBootError(null);
      } else if (e.type === "toast" && typeof e.message === "string") {
        pushToast(e.message, e.tone ?? "info");
      }
    });
    return off;
  }, [applyState, pushToast]);

  useEffect(() => {
    const timers = toastTimers.current;
    return () => {
      timers.forEach((t) => window.clearTimeout(t));
      if (stateFrame.current !== null) window.cancelAnimationFrame(stateFrame.current);
    };
  }, []);

  const invoke = useCallback(
    async <T,>(method: string, params: Record<string, unknown> = {}): Promise<T | null> => {
      // Functional updates keep overlapping RPCs from clobbering each other.
      setPending((prev) => ({ ...prev, [method]: true }));
      try {
        const result = await bridge.call<T>(method, params);
        // Replies ride the same scheduler, so one frame renders at most once.
        if (isMeshState(result)) applyState(result);
        return result;
      } catch (err) {
        pushToast(err instanceof Error ? err.message : "Something went wrong.", "error");
        return null;
      } finally {
        setPending((prev) => {
          const next = { ...prev };
          delete next[method];
          return next;
        });
      }
    },
    [applyState, pushToast],
  );

  const refresh = useCallback(async () => {
    setBootError(null);
    const result = await invoke<MeshState>("getState");
    if (result) applyState(result);
    else setBootError("Could not load your Mesh state. Make sure the host app is running, then try again.");
  }, [applyState, invoke]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const connect = useCallback(
    async (nodeId?: string) => {
      const result = await invoke<MeshState>("connect", nodeId ? { nodeId } : {});
      return result !== null;
    },
    [invoke],
  );

  const disconnect = useCallback(async () => {
    const result = await invoke<MeshState>("disconnect");
    return result !== null;
  }, [invoke]);

  const togglePower = useCallback(async () => {
    // Guard against double taps while an RPC is in flight.
    if (pending.connect || pending.disconnect) return;
    const status = state?.status;
    if (status === "connected" || status === "connecting") {
      await disconnect();
    } else if (status === "disconnected" || status === "error") {
      if ((state?.nodes.length ?? 0) === 0) {
        pushToast("Add a relay first.", "error");
        return;
      }
      await connect();
    }
  }, [connect, disconnect, pending.connect, pending.disconnect, pushToast, state?.nodes.length, state?.status]);

  const selectNode = useCallback(
    async (nodeId: string) => {
      const result = await invoke<MeshState>("selectNode", { nodeId });
      return result !== null;
    },
    [invoke],
  );

  const updateSettings = useCallback(
    async (patch: Partial<Settings>) => {
      const result = await invoke<MeshState>("updateSettings", { patch });
      return result !== null;
    },
    [invoke],
  );

  const addNodes = useCallback(
    async (params: AddNodesParams) => {
      const result = await invoke<MeshState>("addNodes", { ...params } as unknown as Record<string, unknown>);
      return result !== null;
    },
    [invoke],
  );

  const removeNode = useCallback(
    async (nodeId: string) => {
      const result = await invoke<MeshState>("removeNode", { nodeId });
      return result !== null;
    },
    [invoke],
  );

  const testNodes = useCallback(async () => {
    const result = await invoke<MeshState>("testNodes");
    return result !== null;
  }, [invoke]);

  const refreshSubscriptions = useCallback(async () => {
    const result = await invoke<MeshState>("refreshSubscriptions");
    return result !== null;
  }, [invoke]);

  const resetTraffic = useCallback(async () => {
    const result = await invoke<MeshState>("resetTraffic");
    return result !== null;
  }, [invoke]);

  const clearLogs = useCallback(async () => {
    const result = await invoke<MeshState>("clearLogs");
    return result !== null;
  }, [invoke]);

  const copyText = useCallback(
    async (text: string, successMessage?: string) => {
      const result = await invoke<{ copied: true }>("copyText", { text });
      if (result && successMessage) pushToast(successMessage, "success");
      return result !== null;
    },
    [invoke, pushToast],
  );

  const openExternal = useCallback(
    async (url: string) => {
      const result = await invoke<{ opened: true }>("openExternal", { url });
      return result !== null;
    },
    [invoke],
  );

  const isPending = useCallback((method: string) => pending[method] === true, [pending]);

  const actions: MeshActions = {
    refresh,
    connect,
    disconnect,
    togglePower,
    selectNode,
    updateSettings,
    addNodes,
    removeNode,
    testNodes,
    refreshSubscriptions,
    resetTraffic,
    clearLogs,
    copyText,
    openExternal,
    isPending,
    pushToast,
    dismissToast,
  };

  return { state, bootError, toasts, pending, actions };
}

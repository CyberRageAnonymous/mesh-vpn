import { Copy, Eraser, LoaderCircle, Terminal } from "lucide-react";
import type { MeshState } from "../types";
import type { MeshActions } from "../hooks/useMesh";
import { Sheet } from "../components/Sheet";
import { formatClock, redactSecrets } from "../format";

export function LogsSheet({
  open,
  onClose,
  state,
  actions,
}: {
  open: boolean;
  onClose: () => void;
  state: MeshState;
  actions: MeshActions;
}) {
  const clearing = actions.isPending("clearLogs");

  const handleCopy = () => {
    const text = state.logs
      .map((entry) => `[${formatClock(entry.ts)}] ${entry.level.toUpperCase()} ${redactSecrets(entry.message)}`)
      .join("\n");
    void actions.copyText(text, "Logs copied");
  };

  const handleClear = async () => {
    const ok = await actions.clearLogs();
    if (ok) actions.pushToast("Logs cleared", "success");
  };

  return (
    <Sheet
      open={open}
      title="Logs"
      onClose={onClose}
      tall
      footer={
        <>
          <button
            type="button"
            className="btn btn-glass"
            style={{ flex: 1 }}
            onClick={handleCopy}
            disabled={state.logs.length === 0}
            aria-label="Copy logs"
          >
            <Copy size={17} strokeWidth={2.1} aria-hidden="true" /> Copy logs
          </button>
          <button
            type="button"
            className="btn btn-glass"
            onClick={() => void handleClear()}
            disabled={clearing || state.logs.length === 0}
            aria-label="Clear logs"
          >
            {clearing ? (
              <LoaderCircle className="spin" size={17} aria-hidden="true" />
            ) : (
              <Eraser size={17} strokeWidth={2.1} aria-hidden="true" />
            )}
            Clear
          </button>
        </>
      }
    >
      {state.logs.length === 0 ? (
        <div className="empty-card" style={{ boxShadow: "none", padding: "28px 12px" }}>
          <div className="path-orb" aria-hidden="true">
            <Terminal size={24} strokeWidth={1.9} />
          </div>
          <h3 className="empty-title">No logs yet</h3>
          <p className="empty-copy">When something happens, it will show up here — newest first.</p>
        </div>
      ) : (
        <div className="log-list" aria-label="Log entries">
          {state.logs.map((entry) => (
            <div key={entry.id} className="log-row">
              <span className={`log-dot ${entry.level}`} aria-hidden="true" />
              <span className="log-time">{formatClock(entry.ts)}</span>
              <span className="log-msg">{redactSecrets(entry.message)}</span>
            </div>
          ))}
        </div>
      )}
    </Sheet>
  );
}

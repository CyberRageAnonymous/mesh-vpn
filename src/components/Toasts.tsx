import { Check, Info, TriangleAlert } from "lucide-react";
import type { ToastItem } from "../types";

export function Toasts({
  toasts,
  onDismiss,
}: {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}) {
  if (toasts.length === 0) return null;
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((toast) => (
        <button
          key={toast.id}
          type="button"
          className="toast"
          onClick={() => onDismiss(toast.id)}
          aria-label={`Dismiss: ${toast.message}`}
        >
          <span className={toast.tone === "success" ? "toast-ok" : toast.tone === "error" ? "toast-err" : "toast-info"}>
            {toast.tone === "success" ? (
              <Check size={17} strokeWidth={2.6} />
            ) : toast.tone === "error" ? (
              <TriangleAlert size={17} strokeWidth={2.3} />
            ) : (
              <Info size={17} strokeWidth={2.3} />
            )}
          </span>
          <span className="toast-msg">{toast.message}</span>
        </button>
      ))}
    </div>
  );
}

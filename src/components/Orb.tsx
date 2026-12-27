import { LoaderCircle, Power } from "lucide-react";
import type { ConnectionStatus } from "../types";

/* Connect button: glass orb, aurora halo, ripple ring while live, and an
   orbiting dot while busy. */
export function ConnectOrb({
  status,
  disabled,
  onPress,
}: {
  status: ConnectionStatus;
  disabled: boolean;
  onPress: () => void;
}) {
  const isLive = status === "connected";
  const isBusy = status === "connecting" || status === "disconnecting";
  const label =
    status === "connected"
      ? "Disconnect"
      : status === "connecting"
        ? "Connecting"
        : status === "disconnecting"
          ? "Disconnecting"
          : status === "error"
            ? "Try connecting again"
            : "Connect";

  return (
    <div className={`orb-wrap${isLive ? " is-live" : ""}${isBusy ? " is-busy" : ""}`}>
      <div className="orb-glow" aria-hidden="true" />
      <div className="orb-halo" aria-hidden="true" />
      {isLive ? (
        <>
          <span className="ripple" aria-hidden="true" />
          <span className="ripple ripple-2" aria-hidden="true" />
          <span className="ripple ripple-3" aria-hidden="true" />
        </>
      ) : null}
      <div className="orb-orbit" aria-hidden="true" />
      <button
        type="button"
        className="orb-btn"
        onClick={onPress}
        disabled={disabled}
        aria-label={label}
      >
        {isBusy ? (
          <LoaderCircle className="orb-icon spin" size={58} strokeWidth={1.7} aria-hidden="true" />
        ) : (
          <Power className="orb-icon" size={58} strokeWidth={1.7} aria-hidden="true" />
        )}
        {isLive ? <span className="orb-state">ON</span> : null}
      </button>
    </div>
  );
}

import { useEffect, useState, type CSSProperties } from "react";
import { ArrowDown, ArrowUp, ChevronRight, Gauge, Plus, ShieldCheck, Terminal } from "lucide-react";
import type { MeshState } from "../types";
import type { MeshActions } from "../hooks/useMesh";
import { LogoMark } from "../components/Logo";
import { ConnectOrb } from "../components/Orb";
import { PathVisual } from "../components/PathVisual";
import { connectionMeta, fastestOnlineNodeId } from "../status";
import { formatPing, formatSpeed } from "../format";
import { countryFromColo, countryName, isCountryCode } from "../countries";
import { Flag } from "../components/Flag";

export function HomeScreen({
  state,
  actions,
  onOpenLogs,
  onOpenAdd,
  onGoMesh,
}: {
  state: MeshState;
  actions: MeshActions;
  onOpenLogs: () => void;
  onOpenAdd: () => void;
  onGoMesh: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  // The optimistic status wins for the moment after a tap, so the pill, the
  // orb and the banner answer instantly instead of after the host's reply.
  const status = actions.uiStatus;
  const isConnected = status === "connected";
  const isBusyStatus = status === "connecting" || status === "disconnecting";
  const hasNodes = state.nodes.length > 0;

  // Ticking clock only matters while connected (uptime countdown).
  useEffect(() => {
    if (!isConnected) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [isConnected]);

  const meta = connectionMeta(status);
  const smart = state.settings.smartRoute;

  const relays = state.nodes.filter((n) => n.kind !== "warp");
  const fastestId = fastestOnlineNodeId(state);
  // Connected shows the real carrier. Smart Route previews the fastest live
  // relay; otherwise the selection stands (built-in WARP by default).
  const displayNodeId =
    state.traffic.activeNodeId ??
    (smart ? fastestId ?? state.activeNodeId : state.activeNodeId) ??
    fastestId ??
    state.nodes[0]?.id ??
    null;
  const displayNode = state.nodes.find((n) => n.id === displayNodeId) ?? null;
  const displayIsWarp = displayNode?.kind === "warp";
  const pingNodeId = state.traffic.activeNodeId ?? (smart ? fastestId : state.activeNodeId) ?? displayNodeId;
  const pingNode = pingNodeId ? state.nodes.find((n) => n.id === pingNodeId) ?? null : null;
  const healthPing = pingNodeId ? (state.health[pingNodeId]?.latencyMs ?? null) : null;
  // Real tunnel ping when connected, the previewed relay's last health check
  // when idle. WARP has no health check, so it stays a dash until the tunnel
  // probe measures it.
  const ping = isConnected
    ? state.traffic.pingMs ?? (pingNode?.kind === "warp" ? null : healthPing)
    : pingNode?.kind === "warp"
      ? null
      : healthPing;
  const colo = state.traffic.colo ?? (displayNode ? state.health[displayNode.id]?.colo : null) ?? null;

  // Exit country: the code the host measured, else one derived from the colo.
  const connected = isConnected;
  const exitCountry = connected
    ? isCountryCode(state.traffic.country)
      ? state.traffic.country
      : countryFromColo(state.traffic.colo)
    : null;
  const warpTargetName = countryName(state.settings.warpCountry) ?? state.settings.warpCountry;
  // While connected show the measured exit; idle shows the chosen WARP target.
  const warpCountryText = connected && exitCountry
    ? countryName(exitCountry) ?? exitCountry
    : warpTargetName;

  // Smart Route with no live relay means WARP is what it fell back to.
  const sectionLabel = displayIsWarp
    ? smart && !fastestId
      ? "Smart route"
      : "Built-in WARP"
    : smart
      ? "Smart route"
      : "Selected relay";
  const showAutoChip = sectionLabel === "Smart route";

  // Connecting stays pressable on purpose: a second press cancels it.
  const orbDisabled = status === "disconnecting" || actions.isPending("disconnect");
  const handleOrbPress = () => {
    if (!hasNodes) {
      onOpenAdd();
      return;
    }
    void actions.togglePower();
  };

  const orbHelper = !hasNodes
    ? "Add a relay to get started"
    : relays.length === 0 && status === "disconnected"
      ? "Tap to connect with free Aether WARP"
      : meta.helper;
  const orbRoute = !hasNodes
    ? "Paste a link or import a subscription"
    : !displayNode
      ? "No relay selected"
      : displayIsWarp
        ? "Aether WARP · free, no setup"
        : smart
          ? `${displayNode.name} · via smart route`
          : displayNode.name;

  return (
    <div className="page">
      {/* Brand row. The empty right side is on purpose: native window
          controls live there on desktop. */}
      <header className="top-row rise" style={{ "--d": 0 } as CSSProperties}>
        <div className="brand-cluster">
          <LogoMark size={46} />
          <div>
            <div className="brand-name">
              MESH <span className="brand-accent">VPN</span>
            </div>
            <div className="brand-sub">Edge Network</div>
          </div>
        </div>
        <button
          type="button"
          className="icon-btn"
          onClick={onOpenLogs}
          aria-label="Open logs"
        >
          <Terminal size={19} strokeWidth={2} />
          {isConnected || isBusyStatus ? <span className="live-dot" aria-hidden="true" /> : null}
        </button>
      </header>

      <div className="orb-zone rise" style={{ "--d": 1 } as CSSProperties}>
        <div className={`status-pill ${meta.tone}`} role="status" aria-live="polite">
          {meta.tone === "tone-ok" ? (
            <ShieldCheck className="pill-check" size={17} strokeWidth={2.6} aria-hidden="true" />
          ) : (
            <span className="pill-dot" aria-hidden="true" />
          )}
          <span>{meta.label}</span>
        </div>

        <ConnectOrb status={status} disabled={orbDisabled} onPress={handleOrbPress} />

        <div>
          <div className="orb-helper">{orbHelper}</div>
          <div className="orb-route">{orbRoute}</div>
        </div>

        {status === "error" && state.traffic.error ? (
          <p className="orb-error" role="alert">{state.traffic.error}</p>
        ) : null}
      </div>

      {isConnected ? (
        <div className="connected-banner" style={{ "--d": 2 } as CSSProperties}>
          <span className="connected-icon" aria-hidden="true">
            <ShieldCheck size={24} strokeWidth={2.4} />
          </span>
          <span className="connected-copy">
            <span className="connected-title">VPN is ON</span>
            <span className="connected-sub">
              {exitCountry
                ? `Protected · exit ${countryName(exitCountry) ?? exitCountry}${colo ? ` · ${colo}` : ""}`
                : "Protected · traffic is encrypted"}
            </span>
          </span>
          <span className="connected-live" aria-hidden="true">LIVE</span>
        </div>
      ) : null}

      {hasNodes ? (
        <button
          type="button"
          className="glass sheen route-card rise"
          style={{ "--d": 2 } as CSSProperties}
          onClick={onGoMesh}
          aria-label={`${displayNode?.name ?? "Fastest live relay"}. Open the Mesh tab`}
        >
          <span className="route-main">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
              <span className="section-label">{sectionLabel}</span>
              {showAutoChip ? <span className="chip chip-auto">Auto</span> : null}
            </span>
            <span className="route-name" style={{ display: "block" }}>
              {displayNode?.name ?? "Fastest live relay"}
            </span>
            <span className="route-sub" style={{ display: "block" }}>
              {displayIsWarp
                ? `Free WARP · ${state.settings.warpCountry === "IR" ? "MASQUE" : "gool MASQUE"} · ${warpCountryText}${colo ? ` · ${colo}` : ""}`
                : `VLESS · WebSocket · TLS${colo ? ` · ${colo}` : ""}`}
            </span>
          </span>
          <span className="route-side">
            <span className="ping-badge tnum">{formatPing(ping)}</span>
            <ChevronRight size={18} aria-hidden="true" />
          </span>
        </button>
      ) : (
        <button
          type="button"
          className="glass sheen route-card rise"
          style={{ "--d": 2 } as CSSProperties}
          onClick={onOpenAdd}
          aria-label="Add your first relay"
        >
          <span className="route-main">
            <span className="section-label">Get started</span>
            <span className="route-name" style={{ display: "block" }}>Add your first relay</span>
            <span className="route-sub" style={{ display: "block" }}>
              Paste a link, import a subscription, or add one by hand.
            </span>
          </span>
          <span className="route-side">
            <span className="chip chip-auto">
              <Plus size={13} strokeWidth={2.6} aria-hidden="true" /> Add
            </span>
            <ChevronRight size={18} aria-hidden="true" />
          </span>
        </button>
      )}

      {/* Exit country is always shown, even with no relays. The flag marks
          where traffic leaves the network. */}
      <section
        className={`glass country-card rise${connected ? "" : " is-off"}`}
        style={{ "--d": 3 } as CSSProperties}
        aria-label="Exit country"
      >
        <div className="section-label">Exit country</div>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <span className="country-flag" aria-hidden="true">
            <Flag code={exitCountry} size={34} />
          </span>
          <span className="country-text">
            <span className="country-name" style={{ display: "block" }}>
              {connected
                ? exitCountry
                  ? countryName(exitCountry) ?? exitCountry
                  : "Checking location…"
                : "Not connected"}
            </span>
            <span className="country-sub" style={{ display: "block" }}>
              {connected
                ? [exitCountry, state.traffic.colo].filter(Boolean).join(" · ") ||
                  "Waiting for route details"
                : displayIsWarp
                  ? `WARP set to ${warpTargetName}`
                  : "Connect to see your exit country"}
            </span>
          </span>
        </div>
      </section>

      <section className="glass stats-strip rise" style={{ "--d": 4 } as CSSProperties} aria-label="Live traffic">
        <div className="stat-cell">
          <span className="stat-label">
            <ArrowDown className="ic-down" size={13} strokeWidth={2.6} aria-hidden="true" /> Down
          </span>
          <span className="stat-value tnum">{formatSpeed(state.traffic.downBps)}</span>
        </div>
        <div className="stat-cell">
          <span className="stat-label">
            <ArrowUp className="ic-up" size={13} strokeWidth={2.6} aria-hidden="true" /> Up
          </span>
          <span className="stat-value tnum">{formatSpeed(state.traffic.upBps)}</span>
        </div>
        <div className="stat-cell">
          <span className="stat-label">
            <Gauge className="ic-ping" size={13} strokeWidth={2.4} aria-hidden="true" /> Ping
          </span>
          <span className="stat-value tnum">{formatPing(ping)}</span>
        </div>
      </section>

      <PathVisual state={state} now={now} />
    </div>
  );
}

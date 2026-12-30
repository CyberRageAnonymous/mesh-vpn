import { useState, type CSSProperties } from "react";
import {
  Check,
  Gauge,
  Info,
  LoaderCircle,
  Plus,
  RefreshCw,
  Route,
  Rss,
  Trash2,
  Waypoints,
  X,
} from "lucide-react";
import type { AddKind, MeshNode, MeshState, NodeHealth, WarpCountry } from "../types";
import type { MeshActions } from "../hooks/useMesh";
import { Switch } from "../components/Controls";
import { Flag } from "../components/Flag";
import { WARP_COUNTRIES, countryFromColo, countryName, isCountryCode } from "../countries";
import { formatPing, nodeHue, nodeInitials, timeAgo } from "../format";

function nodeStatusText(health: NodeHealth | undefined): string {
  if (!health || health.status === "unknown") return "Not tested";
  if (health.status === "checking") return "Checking…";
  if (health.status === "offline") return "Offline";
  const parts = ["Online"];
  if (health.latencyMs !== null) parts.push(formatPing(health.latencyMs));
  if (health.colo) parts.push(health.colo);
  return parts.join(" · ");
}

function RelayCard({
  node,
  health,
  selected,
  live,
  confirming,
  removing,
  onSelect,
  onAskRemove,
  onCancelRemove,
  onConfirmRemove,
}: {
  node: MeshNode;
  health: NodeHealth | undefined;
  selected: boolean;
  live: boolean;
  confirming: boolean;
  removing: boolean;
  onSelect: () => void;
  onAskRemove: () => void;
  onCancelRemove: () => void;
  onConfirmRemove: () => void;
}) {
  const hue = nodeHue(node.id + node.name);
  const status = health?.status ?? "unknown";
  const dotClass =
    status === "online" ? "on" : status === "offline" ? "off" : status === "checking" ? "checking" : "";

  return (
    <article className={`glass node-card${selected ? " is-selected" : ""}`}>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <button
          type="button"
          className="node-main"
          onClick={onSelect}
          aria-pressed={selected}
          aria-label={selected ? `${node.name} is selected` : `Select ${node.name}`}
          style={{ flex: 1 }}
        >
          <span
            className="node-orb"
            aria-hidden="true"
            style={{
              background: `linear-gradient(140deg, hsl(${hue} 88% 64%), hsl(${(hue + 48) % 360} 82% 52%))`,
            }}
          >
            {nodeInitials(node.name)}
          </span>
          <span className="node-text">
            <span className="node-name">
              {node.name}
              {live ? <span className="live-badge">LIVE</span> : null}
            </span>
            <span className="node-addr" style={{ display: "block" }} title={node.address}>
              {node.address}:{node.port}
            </span>
            <span className="node-status">
              <span className={`status-dot ${dotClass}`} aria-hidden="true" />
              {nodeStatusText(health)}
            </span>
          </span>
          {selected ? (
            <span className="node-check" aria-hidden="true">
              <Check size={14} strokeWidth={3} />
            </span>
          ) : null}
        </button>
      </div>

      <div className="node-foot">
        <span className="proto-chip">VLESS</span>
        <span className="proto-chip">WSS</span>
        <span className="proto-chip">TLS</span>
        {confirming ? (
          <span className="node-confirm">
            Remove?
            <button type="button" className="mini-btn mini-btn-danger" onClick={onConfirmRemove} disabled={removing} aria-label={`Remove ${node.name}`}>
              {removing ? <LoaderCircle className="spin" size={14} /> : null} Yes
            </button>
            <button type="button" className="mini-btn" onClick={onCancelRemove} aria-label="Keep this relay">
              <X size={14} strokeWidth={2.6} aria-hidden="true" /> No
            </button>
          </span>
        ) : (
          <button
            type="button"
            className="node-remove"
            onClick={onAskRemove}
            aria-label={`Remove ${node.name}`}
          >
            <Trash2 size={16} strokeWidth={2} />
          </button>
        )}
      </div>
    </article>
  );
}

function WarpCard({
  node,
  selected,
  live,
  pingMs,
  country,
  selectedCountry,
  pickerDisabled,
  onSelect,
  onPickCountry,
}: {
  node: MeshNode;
  selected: boolean;
  live: boolean;
  pingMs: number | null;
  country: string | null;
  selectedCountry: WarpCountry;
  pickerDisabled: boolean;
  onSelect: () => void;
  onPickCountry: (code: WarpCountry) => void;
}) {
  // WARP stays separate from relays. It's built in, so no health probe and no
  // remove option. The tunnel probe still pings it and reports its exit when live.
  const statusText = live
    ? pingMs != null
      ? `Connected · ${formatPing(pingMs)}`
      : "Connected"
    : selected
      ? "Ready · no setup"
      : "Built in · no setup";
  const targetLabel = countryName(selectedCountry) ?? selectedCountry;
  const liveLabel = country ? countryName(country) ?? country : null;
  const shownExit = live && country ? country : selectedCountry;
  return (
    <article className={`glass node-card${selected ? " is-selected" : ""}`}>
      <button
        type="button"
        className="node-main"
        onClick={onSelect}
        aria-pressed={selected}
        aria-label={selected ? `${node.name} is selected` : `Select ${node.name}`}
      >
        <span
          className="node-orb"
          aria-hidden="true"
          style={{
            background: "linear-gradient(140deg, hsl(42 72% 58%), hsl(190 78% 52%))",
          }}
        >
          {nodeInitials(node.name)}
        </span>
        <span className="node-text">
          <span className="node-name">
            {node.name}
            {live ? <span className="live-badge">LIVE</span> : null}
          </span>
          <span className="node-addr" style={{ display: "block" }}>
            Free Cloudflare WARP · exits {live ? liveLabel ?? targetLabel : targetLabel}
          </span>
          <span className="node-status">
            <span className="status-dot on" aria-hidden="true" />
            {live && country ? (
              <span className="inline-flag">
                <Flag code={country} size={15} />
              </span>
            ) : null}
            {statusText}
          </span>
        </span>
        {selected ? (
          <span className="node-check" aria-hidden="true">
            <Check size={14} strokeWidth={3} />
          </span>
        ) : null}
      </button>

      <div className="warp-exit">
        <div className="warp-exit-head">
          <span className="warp-exit-label">Exit country</span>
          <span className="warp-exit-selected tnum">
            <Flag code={selectedCountry} size={14} />
            {selectedCountry}
          </span>
        </div>
        <div className="warp-country-grid" role="group" aria-label="Aether WARP exit country">
          {WARP_COUNTRIES.map((code) => {
            const active = code === selectedCountry;
            const liveHere = live && country === code;
            return (
              <button
                key={code}
                type="button"
                className={`warp-country-btn${active ? " is-active" : ""}${liveHere ? " is-live" : ""}`}
                aria-pressed={active}
                disabled={pickerDisabled}
                onClick={() => onPickCountry(code)}
                title={countryName(code) ?? code}
                aria-label={`${countryName(code) ?? code}${liveHere ? ", live exit" : ""}`}
              >
                <Flag code={code} size={16} />
                <span className="warp-country-text">
                  <span className="warp-country-name">{countryName(code) ?? code}</span>
                  <span className="warp-country-code tnum">
                    {code}{liveHere ? " · live" : ""}
                  </span>
                </span>
                {active ? <Check size={13} strokeWidth={3} className="warp-country-check" aria-hidden="true" /> : null}
              </button>
            );
          })}
        </div>
        <p className="warp-exit-note">
          27 exits, scroll for all. Aether exits here for real — WARP refuses any other
          country. NL, GB, FI and US use NAT64, IR uses plain MASQUE, and the rest use
          Aether's bundled Psiphon handshake.
        </p>
      </div>

      <div className="node-foot">
        <span className="proto-chip">WARP</span>
        <span className="proto-chip">{selectedCountry === "IR" ? "MASQUE" : "GOOL"}</span>
        <span className="proto-chip">BUILT IN</span>
        <span className="proto-chip">EXIT {shownExit}</span>
      </div>
    </article>
  );
}

export function MeshScreen({
  state,
  actions,
  onOpenAdd,
}: {
  state: MeshState;
  actions: MeshActions;
  onOpenAdd: (kind: AddKind) => void;
}) {
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  // WARP sits apart from my relays. I count and test relays only here.
  const relays = state.nodes.filter((n) => n.kind !== "warp");
  const warpNode = state.nodes.find((n) => n.kind === "warp") ?? null;
  const onlineCount = relays.filter((n) => state.health[n.id]?.status === "online").length;
  const anyChecking = relays.some((n) => state.health[n.id]?.status === "checking");
  const testing = actions.isPending("testNodes") || anyChecking;
  const refreshing = actions.isPending("refreshSubscriptions");
  const updating = actions.isPending("updateSettings");
  const now = Date.now();

  const handleSelect = (nodeId: string) => {
    void actions.selectNode(nodeId);
  };

  const handleRemove = async (nodeId: string, name: string) => {
    const ok = await actions.removeNode(nodeId);
    if (ok) {
      setConfirmingId(null);
      actions.pushToast(`Removed ${name}`, "success");
    }
  };

  return (
    <div className="page">
      <header className="rise" style={{ "--d": 0 } as CSSProperties}>
        <h1 className="page-title">Mesh Network</h1>
        <p className="page-sub tnum">
          {relays.length === 0
            ? "Free Aether WARP ready · no relay needed"
            : `${relays.length} relay${relays.length === 1 ? "" : "s"} · ${onlineCount} online · free WARP built in`}
        </p>
      </header>

      <section className="glass sheen smart-card rise" style={{ "--d": 1 } as CSSProperties} aria-label="Smart Route">
        <div className="smart-head">
          <div className="smart-icon" aria-hidden="true">
            <Route size={22} strokeWidth={2.1} />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="smart-title">Smart Route</div>
            <p className="smart-copy">
              Picks the fastest live relay, or falls back to free Aether WARP.
            </p>
          </div>
          <Switch
            checked={state.settings.smartRoute}
            disabled={updating}
            label="Smart Route"
            onChange={(v) => void actions.updateSettings({ smartRoute: v })}
          />
        </div>
        <div className="failover-row">
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="setting-name" style={{ fontSize: 14 }}>Auto Failover</div>
            <div className="setting-desc">If the live connection dies, move to the next relay or Aether WARP.</div>
          </div>
          <Switch
            checked={state.settings.autoFailover}
            disabled={updating}
            label="Auto Failover"
            onChange={(v) => void actions.updateSettings({ autoFailover: v })}
          />
        </div>
      </section>

      <div className="action-row rise" style={{ "--d": 2 } as CSSProperties}>
        <button
          type="button"
          className="btn btn-glass grow"
          onClick={() => void actions.testNodes()}
          disabled={testing || relays.length === 0}
          aria-label="Test relays"
        >
          {testing ? (
            <LoaderCircle className="spin" size={18} aria-hidden="true" />
          ) : (
            <Gauge size={18} strokeWidth={2.1} aria-hidden="true" />
          )}
          {testing ? "Testing…" : "Test all"}
        </button>
        {state.subscriptions.length > 0 ? (
          <button
            type="button"
            className="btn btn-glass"
            onClick={() => void actions.refreshSubscriptions()}
            disabled={refreshing}
            aria-label="Refresh subscriptions"
            style={{ paddingLeft: 14, paddingRight: 14 }}
          >
            <RefreshCw className={refreshing ? "spin" : undefined} size={18} strokeWidth={2.1} />
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-primary grow"
          onClick={() => onOpenAdd("link")}
          aria-label="Add a relay"
        >
          <Plus size={18} strokeWidth={2.6} aria-hidden="true" /> Add relay
        </button>
      </div>

      {state.nodes.length === 0 ? (
        <section className="glass empty-card rise" style={{ "--d": 3 } as CSSProperties}>
          <div className="path-orb" aria-hidden="true">
            <Waypoints size={24} strokeWidth={1.9} />
          </div>
          <h2 className="empty-title">No nodes yet</h2>
          <p className="empty-copy">
            This should not happen — free Aether WARP is built in and needs no setup. If you
            land here, add an edge relay from a link you already have, import a subscription,
            or type the details in yourself.
          </p>
          <div className="empty-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => onOpenAdd("link")}>
              Add relay
            </button>
            <button type="button" className="btn btn-glass btn-sm" onClick={() => onOpenAdd("subscription")}>
              Import subscription
            </button>
          </div>
        </section>
      ) : (
        <div className="node-list">
          {warpNode ? (
            <div className="rise" style={{ "--d": 3 } as CSSProperties}>
              <WarpCard
                node={warpNode}
                selected={state.activeNodeId === warpNode.id}
                live={state.status === "connected" && state.traffic.activeNodeId === warpNode.id}
                pingMs={state.status === "connected" && state.traffic.activeNodeId === warpNode.id ? state.traffic.pingMs : null}
                country={
                  state.status === "connected" && state.traffic.activeNodeId === warpNode.id
                    ? isCountryCode(state.traffic.country)
                      ? state.traffic.country
                      : countryFromColo(state.traffic.colo)
                    : null
                }
                selectedCountry={state.settings.warpCountry}
                pickerDisabled={
                  updating ||
                  state.status === "connecting" ||
                  state.status === "disconnecting" ||
                  actions.isPending("connect") ||
                  actions.isPending("disconnect")
                }
                onSelect={() => handleSelect(warpNode.id)}
                onPickCountry={(code) => void actions.updateSettings({ warpCountry: code })}
              />
            </div>
          ) : null}
          {relays.map((node, i) => (
            <div key={node.id} className="rise" style={{ "--d": 4 + i } as CSSProperties}>
              <RelayCard
                node={node}
                health={state.health[node.id]}
                selected={state.activeNodeId === node.id}
                live={state.status === "connected" && state.traffic.activeNodeId === node.id}
                confirming={confirmingId === node.id}
                removing={actions.isPending("removeNode")}
                onSelect={() => handleSelect(node.id)}
                onAskRemove={() => setConfirmingId(node.id)}
                onCancelRemove={() => setConfirmingId(null)}
                onConfirmRemove={() => void handleRemove(node.id, node.name)}
              />
            </div>
          ))}
        </div>
      )}

      {state.subscriptions.length > 0 ? (
        <section className="rise" style={{ "--d": 4 } as CSSProperties} aria-label="Subscriptions">
          <div className="section-label" style={{ marginBottom: 10 }}>Subscriptions</div>
          <div className="node-list">
            {state.subscriptions.map((sub) => (
              <div key={sub.id} className="glass sub-row">
                <span className="setting-icon tint-violet" style={{ width: 38, height: 38, borderRadius: 12 }} aria-hidden="true">
                  <Rss size={17} strokeWidth={2.1} />
                </span>
                <div className="setting-text">
                  <div className="setting-name" style={{ fontSize: 14 }}>{sub.name}</div>
                  <div className="setting-desc">
                    {sub.error ? sub.error : `Updated ${timeAgo(sub.lastUpdated, now)}`}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <aside className="glass note-card rise" style={{ "--d": 5 } as CSSProperties}>
        <Info size={18} strokeWidth={2.1} aria-hidden="true" style={{ color: "var(--cyan)", flex: "none", marginTop: 1 }} />
        <p className="note-text">
          Free Aether WARP, no account needed. NL, GB, FI and US go through gool with NAT64;
          the extra countries use Aether's bundled Psiphon helper for the handshake, then
          traffic goes direct. IR uses plain MASQUE and exits in Iran, like the first build.
          My edge relays carry TCP over WebSocket, so UDP falls back to TCP on a relay — calls
          and games still work, just with a little extra patience.
        </p>
      </aside>
    </div>
  );
}

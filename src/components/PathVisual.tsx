import { Globe, Smartphone, Waypoints } from "lucide-react";
import type { MeshState } from "../types";
import { formatBytes, formatUptime, platformLabel } from "../format";

/* "Your path": device → relay → open web. The dots only flow while the
   tunnel is live; otherwise the links stay quiet and dashed. */
export function PathVisual({ state, now }: { state: MeshState; now: number }) {
  const isLive = state.status === "connected";
  const liveId = state.traffic.activeNodeId ?? state.activeNodeId;
  const relay = state.nodes.find((n) => n.id === liveId) ?? state.nodes[0] ?? null;
  const relayIsWarp = relay?.kind === "warp";
  const colo = state.traffic.colo ?? (relay ? state.health[relay.id]?.colo : null) ?? null;
  const hasRelay = state.nodes.length > 0;

  const uptime = isLive ? formatUptime(state.traffic.connectedAt, now) : "—";
  const session = formatBytes(state.traffic.sessionDown + state.traffic.sessionUp);
  const total = formatBytes(state.traffic.totalDown + state.traffic.totalUp);

  return (
    <section className="glass path-card sheen rise" style={{ "--d": 4 } as React.CSSProperties} aria-label="Your path">
      <span className="section-label">Your path</span>
      <div className="path-row">
        <div className="path-node">
          <div className={`path-orb${isLive ? " is-live" : ""}`}>
            <Smartphone size={23} strokeWidth={1.9} aria-hidden="true" />
          </div>
          <div>
            <div className="path-node-label">This device</div>
            <div className="path-node-sub">{platformLabel(state.platform)}</div>
          </div>
        </div>

        <div className={`path-link${isLive ? " is-live" : ""}`} aria-hidden="true">
          <div className={`path-line${isLive ? " is-live" : ""}`} />
          {isLive
            ? [0, 1, 2].map((i) => (
                <span key={i} className="flow-dot" style={{ animationDelay: `${i * 0.77}s` }} />
              ))
            : null}
        </div>

        <div className="path-node">
          <div className={`path-orb${isLive && hasRelay ? " is-live" : ""}`}>
            <Waypoints size={23} strokeWidth={1.9} aria-hidden="true" />
          </div>
          <div>
            <div className="path-node-label">{colo ?? (relayIsWarp ? "WARP" : hasRelay ? "Edge" : "No relay")}</div>
            <div className="path-node-sub">{relay ? relay.name : "Add one below"}</div>
          </div>
        </div>

        <div className={`path-link${isLive ? " is-live" : ""}`} aria-hidden="true">
          <div className={`path-line${isLive ? " is-live" : ""}`} />
          {isLive
            ? [0, 1, 2].map((i) => (
                <span key={i} className="flow-dot" style={{ animationDelay: `${0.38 + i * 0.77}s` }} />
              ))
            : null}
        </div>

        <div className="path-node">
          <div className={`path-orb${isLive ? " is-live" : ""}`}>
            <Globe size={23} strokeWidth={1.9} aria-hidden="true" />
          </div>
          <div>
            <div className="path-node-label">Open web</div>
            <div className="path-node-sub">Internet</div>
          </div>
        </div>
      </div>

      <div className="session-row">
        <div>
          <div className="session-cell-label">Uptime</div>
          <div className="session-cell-value tnum">{uptime}</div>
        </div>
        <div>
          <div className="session-cell-label">Session</div>
          <div className="session-cell-value tnum">{session}</div>
        </div>
        <div>
          <div className="session-cell-label">Protected total</div>
          <div className="session-cell-value tnum">{total}</div>
        </div>
      </div>
    </section>
  );
}

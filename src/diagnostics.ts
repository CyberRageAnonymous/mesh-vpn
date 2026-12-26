import type { MeshState } from "./types";
import { formatBytes, formatClock, formatPing, redactSecrets } from "./format";

// Plain-text diagnostics for bug reports. No UUIDs, sub URLs or tokens in
// here; I redact them.
export function buildDiagnostics(state: MeshState): string {
  const lines: string[] = [];
  lines.push("Mesh VPN diagnostics");
  lines.push(`Version:    ${state.version}`);
  lines.push(`Platform:   ${state.platform}`);
  lines.push(`Status:     ${state.status}`);
  lines.push(`Engine:     ${state.engine.mode}${state.engine.ready ? "" : " (not ready)"}${state.engine.note ? ` — ${state.engine.note}` : ""}`);
  lines.push("");

  // I keep WARP out of the relay count below. It has no health check to report.
  const relays = state.nodes.filter((n) => n.kind !== "warp");
  const warpNode = state.nodes.find((n) => n.kind === "warp") ?? null;
  const active = state.nodes.find((n) => n.id === state.traffic.activeNodeId) ?? state.nodes.find((n) => n.id === state.activeNodeId);
  lines.push("Active node:");
  lines.push(
    active
      ? active.kind === "warp"
        ? `  ${active.name} (built in, free WARP)`
        : `  ${active.name} (${active.address}:${active.port} via ${active.path})`
      : "  none",
  );
  if (state.traffic.colo) lines.push(`  Colo: ${state.traffic.colo}`);
  if (state.traffic.pingMs !== null) lines.push(`  Ping: ${formatPing(state.traffic.pingMs)}`);
  if (state.traffic.country) lines.push(`  Exit country: ${state.traffic.country}`);
  if (state.traffic.error) lines.push(`  Error: ${redactSecrets(state.traffic.error)}`);
  lines.push("");

  lines.push("Settings:");
  lines.push(`  Theme:        ${state.settings.theme}`);
  lines.push(`  Style:        ${state.settings.style}`);
  lines.push(`  Smart Route:  ${state.settings.smartRoute ? "on" : "off"}`);
  lines.push(`  Auto Failover:${state.settings.autoFailover ? " on" : " off"}`);
  lines.push(`  Auto Connect: ${state.settings.autoConnect ? "on" : "off"}`);
  lines.push(`  Kill Switch:  ${state.settings.killSwitch ? "on" : "off"}`);
  lines.push(`  DNS:          ${state.settings.dns === "cloudflare" ? "Cloudflare (1.1.1.1)" : "Google (8.8.8.8)"}`);
  lines.push(`  WARP exit:    ${state.settings.warpCountry}`);
  lines.push("");

  lines.push("Traffic:");
  lines.push(`  Session: ${formatBytes(state.traffic.sessionDown + state.traffic.sessionUp)} (${formatBytes(state.traffic.sessionDown)} down / ${formatBytes(state.traffic.sessionUp)} up)`);
  lines.push(`  Total:   ${formatBytes(state.traffic.totalDown + state.traffic.totalUp)}`);
  lines.push("");

  lines.push(`Relays (${relays.length}):`);
  for (const node of relays) {
    const h = state.health[node.id];
    const health = h ? `${h.status}${h.latencyMs !== null ? ` · ${formatPing(h.latencyMs)}` : ""}${h.colo ? ` · ${h.colo}` : ""}` : "not tested";
    lines.push(`  ${node.name} — ${node.address}:${node.port} — ${health}`);
  }
  lines.push("");
  if (warpNode) {
    lines.push("Built-in (1):");
    lines.push(`  ${warpNode.name} — built in`);
    lines.push("");
  }

  lines.push(`Subscriptions (${state.subscriptions.length}):`);
  for (const sub of state.subscriptions) {
    lines.push(`  ${sub.name}${sub.error ? ` — error: ${redactSecrets(sub.error)}` : ""}`);
  }
  lines.push("");

  lines.push("Recent logs:");
  const recent = state.logs.slice(0, 30);
  if (recent.length === 0) lines.push("  (no logs yet)");
  for (const log of recent) {
    lines.push(`  [${formatClock(log.ts)}] ${log.level.toUpperCase()} ${redactSecrets(log.message)}`);
  }
  return lines.join("\n");
}

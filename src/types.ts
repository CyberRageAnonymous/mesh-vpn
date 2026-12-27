// State shapes; keep in sync with both hosts.

export type NodeStatus = "unknown" | "checking" | "online" | "offline";
export type ConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "disconnecting"
  | "error";
export type ThemeSetting = "system" | "dark" | "light";
// "lite" is the flat, cheap-to-paint default for weaker phones; "glass" turns
// the full Liquid Glass blur, glow and motion back on.
export type StyleSetting = "lite" | "glass";
export type DnsSetting = "cloudflare" | "google";
export type WarpCountry =
  | "NL"
  | "GB"
  | "FI"
  | "US"
  | "DE"
  | "FR"
  | "SE"
  | "PL"
  | "ES"
  | "IT"
  | "AT"
  | "CH"
  | "BE"
  | "CZ"
  | "DK"
  | "NO"
  | "RO"
  | "IE"
  | "LT"
  | "RS"
  | "CA"
  | "AU"
  | "SG"
  | "JP"
  | "IN"
  | "ID";
export type Platform = "android" | "linux" | "windows" | "macos" | "web";
export type NodeKind = "vless" | "warp";

export interface MeshNode {
  id: string;
  // "vless" = imported relay. "warp" = built-in free Aether WARP; relay
  // fields stay empty and it cannot be removed.
  kind: NodeKind;
  name: string;
  address: string;
  port: number;
  uuid: string;
  path: string;
  host: string;
  sni: string;
  fingerprint: string;
  source: "builtin" | "subscription" | "manual";
  subscriptionId?: string;
  createdAt: number;
}

export interface NodeHealth {
  nodeId: string;
  status: NodeStatus;
  latencyMs: number | null;
  colo: string | null;
  lastChecked: number | null;
  error: string | null;
}

export interface Settings {
  theme: ThemeSetting;
  style: StyleSetting;
  autoConnect: boolean;
  smartRoute: boolean;
  autoFailover: boolean;
  killSwitch: boolean;
  dns: DnsSetting;
  // Exit country I want Aether WARP to use when it connects.
  warpCountry: WarpCountry;
}

export interface TrafficStats {
  status: ConnectionStatus;
  activeNodeId: string | null;
  connectedAt: number | null;
  upBps: number;
  downBps: number;
  sessionUp: number;
  sessionDown: number;
  totalUp: number;
  totalDown: number;
  error: string | null;
  colo: string | null;
  // Real round-trip latency for the live tunnel (ms) and the exit country
  // (ISO alpha-2). Both reset when disconnected.
  pingMs: number | null;
  country: string | null;
}

export interface LogEntry {
  id: string;
  ts: number;
  level: "info" | "warn" | "error";
  message: string;
}

export interface Subscription {
  id: string;
  name: string;
  url: string;
  lastUpdated: number | null;
  error: string | null;
}

export interface MeshState {
  version: string;
  platform: Platform;
  status: ConnectionStatus;
  nodes: MeshNode[];
  health: Record<string, NodeHealth>;
  activeNodeId: string | null;
  settings: Settings;
  traffic: TrafficStats;
  subscriptions: Subscription[];
  logs: LogEntry[];
  engine: { mode: "tun" | "proxy"; ready: boolean; note: string | null };
}

export interface ManualNodeInput {
  name: string;
  address: string;
  port: number;
  uuid: string;
  path: string;
  host?: string;
  sni?: string;
}

export type AddNodesParams = {
  kind: "auto" | "link" | "subscription" | "manual";
  value?: string;
  name?: string;
  manual?: ManualNodeInput;
};

export type ToastTone = "info" | "success" | "error";

export interface ToastItem {
  id: string;
  message: string;
  tone: ToastTone;
}

export type TabId = "home" | "mesh" | "settings";
export type AddKind = "link" | "subscription" | "manual";

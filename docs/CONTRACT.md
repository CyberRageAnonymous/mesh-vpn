# Mesh VPN — internal build contract

This is the single source of truth for the UI, Electron shell, Android shell and Worker.
Keep names in sync. If something has to change, say so in the team room before editing.

## Identity

- App name: **Mesh VPN** (short brand in UI: `MESH`).
- Package / app id: `com.cyberrage.meshvpn`.
- Version: `0.1.0` (versionCode 1).
- UI language: **English only**. Dark is the default theme; Light and System also work.
- All comments, docs, release notes and the README are written like the repo owner wrote
  them. First person, short sentences, no corporate filler, no "as an AI".

## Host bridge protocol (UI ⇄ Electron / Android)

Both native hosts expose `window.MeshHost.postMessage(jsonString)` before the page loads
and call two globals that the UI installs:

- `window.__meshResolve(id, responseJson)` — resolves one RPC call.
- `window.__meshEvent(eventJson)` — pushes an event.

RPC request: `{ "id": "1", "method": "connect", "params": { ... } }`.

RPC response: `{ "ok": true, "result": ... }` or `{ "ok": false, "error": "message" }`.

Every mutating method that changes state returns the **full MeshState** unless noted.
The host also broadcasts `{ "type": "state", "state": MeshState }` on changes.

Methods:

| method | params | result |
|---|---|---|
| `getState` | `{}` | `MeshState` |
| `connect` | `{ nodeId?: string }` | `MeshState` (returns once connecting/connected; final state arrives via events) |
| `disconnect` | `{}` | `MeshState` |
| `selectNode` | `{ nodeId: string }` | `MeshState` (turns Smart Route off; no-op if already selected) |
| `updateSettings` | `{ patch: Partial<Settings> }` | `MeshState` |
| `addNodes` | `{ kind: "auto" \| "link" \| "subscription" \| "manual", value?: string, name?: string, manual?: ManualNodeInput }` | `MeshState` |
| `removeNode` | `{ nodeId: string }` | `MeshState` |
| `testNodes` | `{}` | `MeshState` |
| `refreshSubscriptions` | `{}` | `MeshState` |
| `resetTraffic` | `{}` | `MeshState` |
| `clearLogs` | `{}` | `MeshState` |
| `copyText` | `{ text: string }` | `{ copied: true }` |
| `openExternal` | `{ url: string }` | `{ opened: true }` |

Events:

- `{ "type": "state", "state": MeshState }`
- `{ "type": "toast", "message": string, "tone": "info" | "success" | "error" }` (optional)

The page must work in a plain browser too (Vite dev / screenshots): if `window.MeshHost`
is missing, use the built-in demo host (mock nodes, simulated traffic) with the exact same
protocol. Never ship fake nodes through the real host.

## State shape

```ts
type NodeStatus = "unknown" | "checking" | "online" | "offline";
type ConnectionStatus = "disconnected" | "connecting" | "connected" | "disconnecting" | "error";
type ThemeSetting = "system" | "dark" | "light";
type DnsSetting = "cloudflare" | "google";

interface MeshNode {
  id: string;                 // stable; subscription id + uuid/host/path hash is fine
  name: string;               // "Frankfurt Edge"
  address: string;            // worker hostname, e.g. mesh.example.workers.dev
  port: number;               // 443
  uuid: string;
  path: string;               // "/mesh"
  host: string;               // Host header + default SNI, usually same as address
  sni: string;
  fingerprint: string;        // "chrome"
  source: "builtin" | "subscription" | "manual";
  subscriptionId?: string;
  createdAt: number;
}

interface NodeHealth {
  nodeId: string;
  status: NodeStatus;
  latencyMs: number | null;
  colo: string | null;        // Cloudflare colo code when known, e.g. "FRA"
  lastChecked: number | null;
  error: string | null;
}

interface Settings {
  theme: ThemeSetting;
  autoConnect: boolean;       // connect on next launch if a node exists
  smartRoute: boolean;        // connect to the fastest live relay, switch automatically
  autoFailover: boolean;      // if the live relay dies, move to the next live relay
  killSwitch: boolean;        // strict TUN route; blocks traffic if tunnel dies
  dns: DnsSetting;            // cloudflare = 1.1.1.1 / google = 8.8.8.8
}

interface TrafficStats {
  status: ConnectionStatus;
  activeNodeId: string | null; // relay actually carrying traffic right now
  connectedAt: number | null;  // epoch ms
  upBps: number;
  downBps: number;
  sessionUp: number;           // bytes
  sessionDown: number;         // bytes
  totalUp: number;             // bytes, persisted
  totalDown: number;           // bytes, persisted
  error: string | null;
  colo: string | null;
}

interface LogEntry {
  id: string;
  ts: number;                  // epoch ms
  level: "info" | "warn" | "error";
  message: string;
}

interface Subscription {
  id: string;
  name: string;
  url: string;
  lastUpdated: number | null;
  error: string | null;
}

interface MeshState {
  version: string;             // "0.1.0"
  platform: "android" | "linux" | "windows" | "macos" | "web";
  status: ConnectionStatus;    // mirrors traffic.status, convenient for UI
  nodes: MeshNode[];
  health: Record<string, NodeHealth>;
  activeNodeId: string | null; // relay selected by the user / auto picker
  settings: Settings;
  traffic: TrafficStats;
  subscriptions: Subscription[];
  logs: LogEntry[];            // newest first, capped at 200
  engine: { mode: "tun" | "proxy"; ready: boolean; note: string | null };
}
```

Manual node input: `{ name, address, port, uuid, path, host?, sni? }` — missing host/sni
default to `address`; missing path defaults to `/mesh`; port defaults to `443`.

## VLESS share links

Every relay is a VLESS + WebSocket + TLS endpoint on port 443:

```
vless://<uuid>@<address>:<port>?encryption=none&security=tls&sni=<sni>&fp=chrome&type=ws&host=<host>&path=%2Fmesh#<url-encoded name>
```

- Parser must accept links with or without `fp`, `sni`, `host`, and must reject non-WS,
  non-TLS or non-VLESS links with a clear English error.
- Worker subscription endpoint (`GET /sub?token=...`) returns base64 of one link per
  line. Base64 may be standard or URL-safe, padded or not, with whitespace.
- `auto` kind detection: starts with `vless://` → link; starts with `http://` or
  `https://` → subscription; otherwise error.
- Subscription merge: replace previous nodes with the same `subscriptionId`, keep manual
  and builtin nodes. If the subscription fails, keep the old nodes and store `error`.

## Relay behavior (both hosts)

- Selecting a specific node sets `activeNodeId` and turns `settings.smartRoute` off.
- `connect`:
  1. If no nodes, error "Add a relay first."
  2. If `smartRoute` or no selection: test all relays, pick the fastest online node,
     set `activeNodeId`; if none online, error "No live relays. Try testing again."
  3. Transition `connecting` → spawn engine → `connected` when the engine is live.
  4. Failure → `error`, log tail, keep selection.
- `disconnect`: stop engine, preserve selection, status `disconnected`.
- While connected, every ~30s re-test the live relay (and alternates when Smart Route is
  on). If the live relay drops and `autoFailover` is on, connect to the next fastest online
  relay. Log the switch.
- Health test: request `https://<address>:<port>/health?probe=1` with a 6s timeout.
  `latencyMs` is the rounded round-trip time, `colo` comes from JSON (`colo`). A node is
  online only on HTTP 200 with `ok: true`.
- Engine:
  - Desktop uses `sing-box` (TUN inbound in normal mode, mixed proxy on 127.0.0.1:7890
    when `MESH_PROXY_ONLY=1`). Clash API on 127.0.0.1:9099 supplies traffic totals.
  - Android uses Xray-core (`libv2ray.aar`) + hev-socks5-tunnel in `VpnService`.
- Never log UUIDs, full subscription URLs, or tokens. Diagnostics redact them.

## Worker HTTP surface

- `GET /` → harmless glassy landing page (`200 text/html`), never hints at a proxy.
- `GET /health` → `{ "ok": true, "service": "mesh-edge", "colo": "FRA", "ts": 123, "v": "0.1.0" }`
  with `access-control-allow-origin: *`.
- `GET /sub?token=<SUB_TOKEN>` → base64 VLESS links (one per user UUID). `401` on bad token.
- `GET /ws` with WebSocket upgrade → VLESS + WS + TLS proxy. First binary message is the
  VLESS request header. VLESS UUIDs allowed from secret `UUIDS` (comma separated) or `UUID`.
  TCP only; unsupported commands close the socket cleanly. The first validation failure
  closes with code 1008. Unknown UUIDs never open a remote socket.
- Non-upgrade request to `/ws` or any other path → the landing page or 404, never a proxy.

Secrets / vars (wrangler): `UUID` or `UUIDS`, `SUB_TOKEN`, `WS_PATH` (default `/mesh`).
Subscription is served from `/sub`; the WS endpoint path is `/mesh` by default.

## Ports and files

- Desktop dev: Vite on 5173, app window 440×900 (min 380×680), frameless with a small
  desktop-only window control cluster, background `#05070f`.
- Worker dev: `wrangler dev` on 8787.
- Desktop engine local ports: mixed proxy `127.0.0.1:7890`, Clash API `127.0.0.1:9099`.
- Android local SOCKS port: random free loopback port, passed into the Xray config.
- UI entry: `dist/index.html` (Vite `base: "./"`), copied to
  `android/app/src/main/assets/www/` by `scripts/sync-android.mjs`.
- Desktop bundles UI from `dist/`; resources live in `resources/`.

## Paths / ownership

- `src/**`, `index.html`, `vite.config.ts`, `tsconfig.json` → UI teammate.
- `electron/**`, `electron-builder.yml`, `scripts/fetch-core.mjs`, desktop tests → desktop teammate.
- `android/**`, `scripts/sync-android.mjs` → Android teammate.
- `worker/**` → worker teammate.
- `package.json`, `docs/CONTRACT.md`, `resources/brand/**`, README and release files → leader.

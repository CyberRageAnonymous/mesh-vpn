# Mesh VPN internal build contract

Notes I keep in sync across the UI, Electron, Android and Worker. If I rename
something, update all four.

## Identity

- App name: **Mesh VPN** (short brand in UI: `MESH`).
- Package / app id: `com.cyberrage.meshvpn`.
- Version: `0.1.0` (versionCode 1).
- UI language: **English only**. Dark is the default color theme; Light and System also work.
  **Lite** is the default visual style (flat surfaces, no blur/glow/motion except the
  spinner, cheap on weak phones); **Liquid Glass** is opt-in via `settings.style` and uses
  soft gradients, borders and light shadows without backdrop blur or looping background
  motion. Glass motion animates only transform/opacity with smooth iOS-style easing and
  GPU hints (busy orbit dot, live ripple, live flow dots, page/sheet/toast entrances),
  with no paint-heavy transitions; decorative orb layers ignore pointer events so the
  orb stays clickable while connecting. Hosts pass the saved
  `?style=lite|glass&theme=system|dark|light` query to `index.html`, whose inline head
  script applies the saved look before first paint.
- Status labels: `Unprotected` (idle), `Connecting…`, `Connected` (green pill with shield
  check, plus a "VPN is ON" banner on Home showing exit country/colo when known),
  `Disconnecting…`, `Connection issue`. The orb shows `ON` and the Home tab gets an `ON`
  badge while connected.
- Flags come from the offline `flag-icons` sprite, except `IR`, which uses the bundled
  Lion and Sun image `src/assets/flags/ir.jpg`. The Settings X row uses the X logo.
- Comments and docs stay short and first person.

## Host bridge protocol (UI ⇄ Electron / Android)

Both native hosts expose `window.MeshHost.postMessage(jsonString)` before the page loads
and call two globals that the UI installs:

- `window.__meshResolve(id, responseJson)` resolves one RPC call.
- `window.__meshEvent(eventJson)` pushes an event.

RPC request: `{ "id": "1", "method": "connect", "params": { ... } }`.

RPC response: `{ "ok": true, "result": ... }` or `{ "ok": false, "error": "message" }`.

Every mutating method that changes state returns the **full MeshState** unless noted.
The host also broadcasts `{ "type": "state", "state": MeshState }` on changes.

Methods:

| method | params | result |
|---|---|---|
| `getState` | `{}` | `MeshState` |
| `connect` | `{ nodeId?: string }` | `MeshState` (waits for engine start + tunnel verification, so it returns `connected` or `error`; a second power press sends `disconnect` instead) |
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

The UI power button calls `disconnect` when status is `connecting` or `connected`, so
pressing Connect again cancels the attempt or disconnects promptly; a cancelled attempt
never flips back to connected. `disconnect` aborts in-flight connect/start, failover
scan and tunnel-probe attempts, stops the engine and lands in `disconnected`; monitor
probes that resolve after a stop are ignored and can never fail over or restart a
tunnel. An independent Test run can keep probing in the background, but it only updates
health and never flips connection status. A `connect` RPC that arrives while another
connect is running waits for it on desktop; Android returns the current state while a
connect is in flight. The UI sets an optimistic `connecting` or `disconnecting` status
for up to 6s (cleared as soon as host state moves on) so the button is responsive while
the host cleans up. Hosts expose `state.version` (app version), log the version at
startup and refresh `traffic.error` with a short public message.

### Error reporting

User-facing errors (`traffic.error`, toasts, RPC `error` strings) are one clean line of
at most 160 chars. Raw engine/Aether stderr tails stay in logs and `state.logs`, never in
the UI error. `electron/lib/redact.cjs` and `MeshRedact.kt` strip secrets and map raw
failures to short fixed messages (admin/TUN permission, missing WARP engine, missing
WARP helper, wrong exit country, no traffic, engine stopped, timeout, unreachable).
Logs also redact UUIDs, subscription URLs, share links and tokens. On Android, which has
no admin prompt or proxy-only mode, raw permission text maps to `Could not start the
tunnel. Check the VPN permission and try again.`. A core/TUN failure is classified before
Aether is stopped so it is never reported as an Aether exit.

Browser preview uses the demo host (mock nodes, simulated traffic) so I can work on the
UI without a tunnel. Real hosts never get fake nodes.

## State shape

```ts
type NodeStatus = "unknown" | "checking" | "online" | "offline";
type ConnectionStatus = "disconnected" | "connecting" | "connected" | "disconnecting" | "error";
type ThemeSetting = "system" | "dark" | "light";
type StyleSetting = "lite" | "glass";
type DnsSetting = "cloudflare" | "google";
type WarpCountry = "NL" | "GB" | "FI" | "US" | "DE" | "FR" | "SE" | "PL" | "ES" | "IT" | "AT" | "CH" | "BE" | "CZ" | "DK" | "NO" | "RO" | "IE" | "LT" | "RS" | "CA" | "AU" | "SG" | "JP" | "IN" | "ID";

type EngineKind = "vless" | "warp";

interface MeshNode {
  id: string;                 // stable; subscription id + uuid/host/path hash is fine
  kind: EngineKind;           // "vless" relay or "warp" built-in Aether node
  name: string;               // "Frankfurt Edge" or "Aether WARP"
  address: string;            // worker hostname, or "warp.cloudflare.com"
  port: number;               // 443
  uuid: string;               // empty for warp
  path: string;               // "/mesh"; empty for warp
  host: string;               // Host header + default SNI, usually same as address
  sni: string;
  fingerprint: string;        // "chrome"; empty for warp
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
  style: StyleSetting;        // "lite" default, or "glass" for Liquid Glass
  autoConnect: boolean;       // connect on next launch if a node exists
  smartRoute: boolean;        // connect to the fastest live relay, switch automatically
  autoFailover: boolean;      // if the live relay dies, move to the next live relay
  killSwitch: boolean;        // strict TUN route; blocks traffic if tunnel dies
  dns: DnsSetting;            // cloudflare = 1.1.1.1 / google = 8.8.8.8
  warpCountry: WarpCountry;   // Aether WARP exit country, default "NL"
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
  colo: string | null;         // Cloudflare colo code when known, e.g. "FRA" or "LHR"
  pingMs: number | null;       // real live tunnel ping; null when idle or not measured yet
  country: string | null;      // exit country code (ISO alpha-2, e.g. "GB") when known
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

Manual node input: `{ name, address, port, uuid, path, host?, sni? }`. Missing host/sni
default to `address`; missing path defaults to `/mesh`; port defaults to `443`.

Settings validation on both hosts: `theme` is `system | dark | light` (default `system`),
`style` is `lite | glass` (default `lite`), `dns` is `cloudflare | google`, and
`warpCountry` is one of `NL, GB, FI, US, IR, DE, FR, SE, PL, ES, IT, AT, CH, BE, CZ, DK, NO, RO, IE, LT, RS, CA, AU, SG, JP, IN, ID`
(default `NL`). Bad `warpCountry` errors with exactly
`Choose a supported WARP exit country.`. Old saved state without `style` loads as
`lite`; missing or invalid `warpCountry` loads as `NL` without touching saved relays.
`updateSettings` rejects bad values with a clear English error. Changing `warpCountry`
logs `Aether WARP exit country set to <CC>.`. If WARP is live, the host reconnects it to
the new country (real exit switch, not just a label); if idle or on a relay it only saves
the setting for the next WARP connect. Only settings, nodes, subscriptions, logs and
traffic totals persist; live traffic fields (`pingMs`, `country`, `colo`, status, timers)
reset on load.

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

## Built-in Aether WARP node

- Every host always keeps one built-in node first in `nodes`:
  `{ id: "aether-warp", kind: "warp", name: "Aether WARP", address: "warp.cloudflare.com",
  port: 443, uuid: "", path: "", host: "", sni: "", fingerprint: "", source: "builtin",
  createdAt: 0 }`. Old saved state without `kind` migrates to `"vless"`, and the WARP node
  is added back if missing. `activeNodeId` defaults to it when there is no valid selection.
- WARP cannot be removed (`removeNode` rejects it) and never comes from a link,
  subscription or manual form. Health checks skip `kind: "warp"`; the `health` map is not
  required to have an entry for it.
- The Aether engine is the official `CluvexStudio/Aether` CLI pinned to `v2.5.0`, fetched
  by `scripts/fetch-aether.mjs` into `resources/bin/aether[.exe]` plus its `pt/` Psiphon
  helper (`psiphon-tunnel-core[.exe]`, `lyrebird[.exe]`) and `LICENSES/` for desktop, and
  `android/app/src/main/jniLibs/<abi>/libaether.so`, `libpsiphon.so`, `liblyrebird.so`
  plus licenses under `assets/aether/LICENSES/` for Android. It is free, needs no
  account or config, and uses the MASQUE carrier to reach Cloudflare WARP. Plain
  MASQUE/WARP from Iran exits in Iran because WARP tags the session with the country of
  the address that opened it, so IR is offered with plain MASQUE (same as the first
  build) and actually exits in Iran. Foreign exits use gool (WireGuard inside MASQUE) in
  one of two ways: NL, GB, FI and US dial their WireGuard hop through a matching public
  NAT64 (`--nat64 <CC>`), and the other 22 (DE, FR, SE, PL, ES, IT, AT, CH, BE, CZ, DK,
  NO, RO, IE, LT, RS, CA, AU, SG, JP, IN and ID) use the bundled Psiphon helper for the
  HTTP/3 handshake from that country (`--handshake-via <CC>`), then carry traffic direct.
  All 27 were tested from Iran and exited in the picked country.
- Hosts run Aether as a local SOCKS5-only upstream, then route the existing tunnel core
  through it: desktop sing-box outbound `socks` -> `127.0.0.1:<aetherPort>`, Android
  Xray-core outbound `socks` -> the same loopback port behind hev-socks5-tunnel. Keep
  DNS interception, kill switch, stats and traffic accounting in the local core.
- Aether invocation (non-interactive): IR runs `--masque --turbo -4 --quick-reconnect
  --no-data-check --exit-loc IR` with no `--nat64` and no `--handshake-via`. Every other
  country runs `--gool --turbo -4 --quick-reconnect --no-data-check --exit-loc <CC>`
  then either `--nat64 <CC>` (NL/GB/FI/US) or `--handshake-via <CC> --psiphon-bin <path>`
  (the helper countries). All modes finish with `--bind 127.0.0.1:<aetherPort>
  --masque-config <dataDir>/aether/warp-masque.toml --log-level info`, where `<CC>` is
  the selected `settings.warpCountry`. On Android it also passes `--native-lib-dir
  <applicationInfo.nativeLibraryDir>` and no `--psiphon-bin`; Aether finds `libpsiphon.so`
  and `liblyrebird.so` there. Desktop finds the helper through `MESH_PSIPHON_PATH`, beside
  `aether` in `pt/`, packaged `resources/bin/pt/`, or the repo `resources/bin/pt/`.
  `--exit-loc <CC>` refuses any tunnel whose exit country is not `<CC>` (checked before
  SOCKS opens and every 60s), so a wrong exit means no SOCKS listener rather than a
  mismatched exit. In NAT64 mode `--nat64 <CC>` picks the matching inside-Iran
  NAT64 and skips Aether's slow auto-probing; in helper mode `--handshake-via <CC>` uses
  the helper for the handshake in the same country and no `--nat64` is passed.
  `--quick-reconnect` still reuses the cached MASQUE gateway. Keep `warp-masque.toml`,
  Aether's `warp-masque-lastconn.toml`, `warp-masque-gool.toml` (the gool WireGuard
  identity), and the helper's state under `aether/` between runs so later connects load
  the saved identities and cached gateway instead of registering/scanning again; the
  first connect registers the gool identity once.
- `--no-data-check` is always passed: it skips Aether's own end-to-end data-plane probes
  (about 755ms for MASQUE plus 410ms for inner WireGuard on a warm connect). The
  `--exit-loc` HTTP check still runs through the finished tunnel before the SOCKS
  listener opens, so a gateway that cannot carry traffic never serves, and the app's
  tunnel probe still has to pass before status becomes `connected`.
- Warm WARP connects skip the cached-gateway probe for IR and the NAT64 exits (never the
  Psiphon helper exits): read `peer = "<ip>:<port>"` from `warp-masque-lastconn.toml`
  (accept only a valid IPv4 or bracketed IPv6 address with port 1-65535; ignore missing,
  oversized or malformed files) and pin it only for the same exit country via the
  `aether/mesh-peer.json` sidecar. After Aether is ready for a non-Psiphon exit, rewrite
  that sidecar from the current lastconn file; never hardcode a gateway. Pass
  `--peer <ip:port> --startup-secs 6` on desktop (`8` on Android) before `--bind`.
  Desktop also trusts a `warp-masque-lastconn.toml` written within the last 30 minutes
  when the sidecar is missing, and ignores an older one. A pinned attempt has a 6.5s
  readiness limit on desktop and 12s on Android; helper countries keep the full 90s
  limit. Only an Aether-side failure (pinned process exits or times out) drops `--peer`
  and retries once with a fresh scan. Core-side failures like missing admin rights are
  not retried. Desktop restarts the engine with `usePeer: false` (new ports and config,
  logs `Saved WARP gateway did not answer, scanning fresh.`, forgets the sidecar and
  lastconn so a dead pin cannot come back, and keeps both failures in the logs while the
  UI shows the short fresh error); Android stops Aether and respawns without `--peer` on
  the same loopback port the already-written Xray config points at. `--exit-loc` stays
  unchanged, and the tunnel probe still runs after readiness.
- Start Aether and the local core together to overlap boot time. Desktop picks the free
  ports in parallel and spawns sing-box straight after Aether, with no fixed head start.
  Readiness waits for Aether's `socks5 server listening` log line (not a TCP connect,
  because Aether binds the port before the tunnel is ready) plus the core Clash
  API/process: desktop polls every 40ms and wakes early on process/log events, Android
  waits on a per-spawn latch that the Aether log reader signals (12s for a pinned peer,
  otherwise up to 90s since a helper handshake can take 30-45s). Android's controller
  start wait is 120s so the pinned-then-fresh fallback fits. Desktop auto-connect starts
  50ms after `did-finish-load`. On stop kill Aether and keep the identity files and
  helper state.
- Classify start failures from a snapshot taken before stop. Desktop stop() SIGTERMs
  Aether, so stopping first and reading the exits afterwards blames Aether for a core
  failure: that was how a sing-box `TUNSETIFF: operation not permitted` came out as
  `Aether WARP stopped before the tunnel was ready (SIGTERM)`. Snapshot core and Aether
  exit state before stop, report a core/TUN failure as the core/TUN error, map core or
  Aether early exits to the short stopped/start-failed messages instead of raw exit
  codes, and only call a readiness timeout "did not start in time". Full stderr tails
  stay in logs. A core/TUN failure never triggers the pinned-gateway fresh-scan retry
  above; only Aether-side failures do.
- If Aether exits or its listener disappears while live, treat it as an engine drop and
  follow the failover rules below. Parse Aether's exit-location log line
  (`gool exit: <ip>, <CC> via <COLO>` or `masque exit: <ip>, <CC> via <COLO>`) and set `traffic.colo` and `traffic.country` while
  WARP is live when available, ignoring exit lines whose country is not the selected
  `warpCountry`. Keep `parseColo` working for the `via <COLO>` form.
- WARP has no HTTP health entry, but it still gets a real ping. Right after the engine
  reports ready (and on each ~30s monitor tick while live) the host sends a small HTTPS
  request through the tunnel to Cloudflare's trace page by dialing `1.1.1.1:443` with TLS
  SNI and Host `cloudflare-dns.com` (`/cdn-cgi/trace`, 6s timeout) and stores the full
  round-trip time in `traffic.pingMs`. The trace body's `loc=<CC>` and `colo=<COLO>` also
  fill `traffic.country` / `traffic.colo` when present. Both hosts probe through a
  loopback mixed/SOCKS inbound that goes out through the live tunnel (desktop
  `engine.probePort`; Android Xray's local SOCKS inbound). For WARP, a probe is only
  accepted when `loc` equals `settings.warpCountry`; a different or missing country is
  not reported as connected. See Connectivity verification below.
- While WARP is live, a failed or wrong-country monitor probe keeps the last
  ping/country/colo and bumps a failure counter. Any good matching probe resets it.
  Three failed ticks in a row count as a drop: log `Aether WARP stopped passing
  traffic.`, reset the live traffic fields and follow the failover rules. On Android,
  with kill switch on, the TUN stays blocked in place instead of being closed when
  there is no failover.
- A missing Aether binary is a normal connect error, never a crash, with the short
  message `WARP engine is missing. Reinstall Mesh VPN or add a relay.`. A missing
  Psiphon helper on one of the 22 helper countries is also a normal connect error
  (`WARP helper is missing. Reinstall Mesh VPN or pick NL, GB, FI, US or IR.`); the four
  NAT64 exits and IR still work without it.

## Connectivity verification (both hosts)

- An engine reporting ready is not enough to call the tunnel connected. The host sends a
  real HTTPS request through the local tunnel inbound right after the engine starts, up
  to 3 attempts. Cloudflare Workers block outbound TCP to Cloudflare IP ranges, so relays
  cannot reach the Cloudflare trace target; WARP and relay probes are separate.
- **WARP:** fetch Cloudflare's trace (`/cdn-cgi/trace`). Both hosts dial the `1.1.1.1:443`
  IP literal with TLS SNI and HTTP Host `cloudflare-dns.com`, so no DNS lookup sits before
  TLS. Desktop falls back to a `www.cloudflare.com` domain CONNECT when an exit rejects
  the IP CONNECT, sharing the same deadline. Desktop waits 180ms between attempts with
  per-try timeouts of 3s, 4.5s and 6s; Android waits 200ms with a 6s timeout per try.
  WARP keeps the DNS pick in `settings.dns`. The probe's `loc` must equal
  `settings.warpCountry`; a wrong or missing country counts as a failed attempt (and is
  remembered as a mismatch). The result sets `traffic.pingMs`, `traffic.country` and
  `traffic.colo` (plus any Aether exit log values already seen).
- **Relays:** check `www.google.com/generate_204` through the tunnel (HTTP 200 or 204
  passes; anything else or a timeout fails). Desktop and Android relay configs always use
  Google DoH `8.8.8.8` for remote DNS, independent of `settings.dns`; desktop resolves
  `www.google.com` inside the tunnel through that DoH server and Android's Xray resolver
  uses the same Google DoH with the relay hostname pinned to local DNS. The round trip
  sets `traffic.pingMs`; relays have no country from this probe (`country` stays null and
  `colo` comes from the relay health probe when known). Relays do not use the Cloudflare
  trace targets or fallback.
- Only after a probe succeeds may the host set status `connected`, `engine.ready = true`
  and start the monitor.
- If every attempt fails, stop the engine and return a connect error. For WARP with a
  seen country mismatch the message is `WARP exited in <CC> instead of <expected>.`, or
  `WARP exited in an unknown country instead of <expected>.` when the trace had no `loc`;
  otherwise it is the exact message `The tunnel started but no traffic passed through
  it.`. Status becomes `error`, live traffic fields reset to null, and this is treated
  like an engine-start failure (no failover; keep the selected node). A relay that fails
  verification also loses its fresh health timestamp so Smart Route re-tests it next
  time.
- Desktop engines expose `probePort`: in TUN mode a hidden loopback mixed inbound on a
  free port, in proxy-only mode the existing mixed inbound port. Packaging/old fake
  engines without `probePort` just fail verification.

## Relay behavior (both hosts)

- Selecting a specific node (relay or WARP) sets `activeNodeId` and turns
  `settings.smartRoute` off.
- `connect`:
  1. If `nodeId` is given, use that node and turn Smart Route off.
  2. If `smartRoute` is on or there is no valid selection: test the VLESS relays (never
     WARP). On desktop, connect reuses relay health checked in the last 15s instead of
     re-testing it; the Test button and failover still test every relay, and a relay that
     fails tunnel verification loses its fresh timestamp so the next smart connect tests
     it again. If at least one relay is online, pick the fastest online relay. Otherwise
     pick the built-in Aether WARP node, even if there are no relays at all. Only error
     "No live relays. Try testing again." if no relay is online and WARP is absent.
  3. Transition `connecting` -> start engine (VLESS or WARP) -> `connected` when live.
  4. Failure -> `error`, log tail, keep selection.
- `disconnect`: stop engine, preserve selection, status `disconnected`.
- `testNodes`: probe only `kind: "vless"` nodes; WARP stays untouched. Logs count relays
  only.
- While connected, every ~30s re-test the live relay (and alternates when Smart Route is
  on), including a Google 204 check through the tunnel so a relay with broken DNS or
  egress is not left looking connected. On a live relay, refresh `traffic.pingMs` from
  the health probe's `latencyMs` and `traffic.colo` from its `colo`. While the live node
  is WARP, skip the HTTP relay probe and run the WARP tunnel probe above; 3 failed
  tunnel checks in a row count as a drop. If the live relay drops and `autoFailover` is
  on, connect to the next fastest online relay, or to WARP if no relay answers. If WARP
  drops and `autoFailover` is on, test relays and switch to the fastest online relay; if
  none answers, land in error. Failover still respects the 60s window / 3-drop limit.
  Log the switch.
- Real ping and exit country:
  - `traffic.pingMs` is always measured, never a placeholder. On connect it comes from
    the post-connect tunnel probe (WARP Cloudflare trace or relay Google 204); a live
    relay refreshes it from each health probe's `latencyMs`, and live WARP refreshes it
    with each successful tunnel probe. Failed WARP probes keep the previous value.
  - `traffic.country` is the ISO alpha-2 exit country. Hosts fill it for WARP from
    Aether's `gool exit`/`masque exit` line or the trace probe's `loc`, and for WARP it always matches
    the selected `warpCountry` (wrong-country live colo events are ignored). Relays may
    leave it null; the UI falls back to mapping `traffic.colo` through a built-in
    Cloudflare colo → country table (e.g. `FRA` → `DE`, `LHR` → `GB`). `traffic.pingMs`,
    `traffic.country` and `traffic.colo` reset to null whenever the tunnel disconnects,
    errors, starts connecting or switches node.
- Health test: request `https://<address>:<port>/health?probe=1` with a 6s timeout, up
  to 8 relays at once. `latencyMs` is the rounded round-trip time, `colo` comes from JSON
  (`colo`). A node is online only on a 2xx response with `ok: true`.
- Engine:
  - Desktop uses `sing-box` (TUN inbound in normal mode with MTU 1280, mixed proxy on
    127.0.0.1:7890 when `MESH_PROXY_ONLY=1`). Clash API on 127.0.0.1:9099 supplies
    traffic totals. WARP mode adds the bundled Aether process and routes the `proxy`
    outbound through its local SOCKS5 port (random free loopback port);
    `MESH_PROXY_ONLY=1` also works with WARP. TUN mode adds a hidden loopback mixed
    inbound on a free port for the tunnel probe. `route.auto_detect_interface` is on,
    and WARP TUN also sets `route.find_process` plus a first rule sending `process_name`
    `aether`/`aether.exe`, `psiphon-tunnel-core`/`psiphon-tunnel-core.exe` and
    `lyrebird`/`lyrebird.exe` to `direct`, so Aether and its bundled helper never loop
    back into the TUN. Route rules include `{ action: "hijack-dns", port: 53 }` before
    the `ip_is_private` direct rule, so router/LAN DNS is answered by the remote DoH
    server through the proxy instead of leaking. DNS uses `strategy: "ipv4_only"`;
    remote DoH is `1.1.1.1` for WARP with the Cloudflare DNS pick and `8.8.8.8` for WARP
    with Google or any relay. Relays set the VLESS outbound's `domain_resolver` to
    `local` so the relay hostname resolves outside the tunnel. On relays, sing-box
    sniffs TCP 443/853 and rejects port 443/853 traffic to the public DoH/DoT providers
    that Workers cannot reach (Cloudflare, Quad9, OpenDNS, AdGuard, NextDNS, ControlD)
    by sniffed `domain_suffix` and by `ip_cidr` so apps fall back to OS DNS while Google
    DoH stays open. After `ip_is_private`, relays add `{ network: "udp", action: "reject" }`
    because the Worker is TCP-only, WARP rejects `{ network: "udp", port: 443 }` because
    QUIC over nested Aether hangs, and every mode adds `{ ip_version: 6, action: "reject" }`
    because the TUN is IPv4-only; IPv6 literals must not leak or blackhole.
  - Linux TUN permissions: when the app isn't root and sing-box hits a TUN permission
    error on a TUN-mode connect (e.g. `TUNSETIFF: operation not permitted`), show one
    polkit/pkexec prompt, copy the bundled sing-box to `<dataDir>/bin/sing-box`
    (chmod 755), run `setcap cap_net_admin+ep` on just that copy, and store a
    `<dataDir>/bin/sing-box.src` marker holding the source sha256 so an app/core update
    prompts again. Stop the failed Aether attempt cleanly, then retry the connect
    automatically with the capable copy. The GUI never runs as root. If the prompt is
    cancelled/unavailable, or the home filesystem is mounted nosuid so the capability
    doesn't take, the UI gets the short `Tunnel needs admin rights once. Approve the
    prompt or use proxy-only mode.` message while the setup detail goes to the logs;
    `MESH_PROXY_ONLY=1` still works without elevation, a manual root run still works,
    and a binary that already has the capability needs no prompt.
  - Android uses Xray-core (`libv2ray.aar`) + hev-socks5-tunnel in `VpnService` with TUN
    MTU 1280. WARP runs `libaether.so` from `applicationInfo.nativeLibraryDir` with the
    same flags plus `--native-lib-dir <nativeLibraryDir>` (`--masque` for IR, otherwise
    `--gool`, then `--turbo -4 --quick-reconnect --no-data-check --exit-loc <CC>` and
    either `--nat64 <CC>`, `--handshake-via <CC>` or neither for IR, then
    `--native-lib-dir <nativeLibraryDir>`, `--bind 127.0.0.1:<aetherPort>
    --masque-config <filesDir>/aether/warp-masque.toml --log-level info`) and points the
    Xray `proxy` outbound at its loopback SOCKS5 port. hev starts before Aether finishes
    connecting so both overlap. Readiness uses a per-spawn latch signaled by the Aether
    log reader (12s when `--peer` is pinned, 90s otherwise); a pinned timeout stops Aether
    and respawns without `--peer` on the same loopback port. The Psiphon helper is
    packaged beside it as `libpsiphon.so` and `liblyrebird.so`. Config, identities and
    helper state live in `<filesDir>/aether/`. Xray DNS uses
    `queryStrategy: "UseIPv4"` with IP-literal DoH URLs (`https://1.1.1.1/dns-query` /
    `https://8.8.8.8/dns-query`) plus TCP fallback; relays force Google DoH and pin the
    relay hostname to `localhost` (system DNS) while WARP keeps the DNS pick. On relays
    Xray sniffs HTTP/TLS/QUIC on the SOCKS inbound and blocks the same public DoH/DoT
    domains and IPs on ports 443/853; WARP skips those rules. Xray's loopback SOCKS
    inbound is the probe target. The DNS port 53 rule sends DNS to `dns-out`; relays
    block all UDP because the Worker is TCP-only while WARP blocks UDP/443 (QUIC) and
    lets remaining UDP (calls) reach Aether's `proxy` outbound. Global IPv6 literals
    (`::/0`) are blocked for every node, not just WARP.
  - `engine.note` is `"Aether WARP (free WARP)"` while connected through WARP (plus
    `" · local proxy"` on desktop proxy-only), otherwise null or the existing proxy note.
- Never log UUIDs, full subscription URLs, or tokens. Diagnostics redact them. Also
  redact Aether log tails before they reach the log pane.

## Worker HTTP surface

- `GET /` → harmless landing page (`200 text/html`), never hints at a proxy.
- `GET /health` → `{ "ok": true, "service": "mesh-edge", "colo": "FRA", "ts": 123, "v": "0.1.0" }`
  with `access-control-allow-origin: *`.
- `GET /sub?token=<SUB_TOKEN>` → base64 VLESS links (one per user UUID). `401` on bad token.
- `GET /ws` with WebSocket upgrade → VLESS + WS + TLS proxy. The VLESS request header may
  be split across WebSocket frames; the Worker reassembles it (header cap 8 KiB, initial
  buffer cap 8 KiB + 64 KiB so a large first TLS ClientHello is fine) before opening the
  remote socket. VLESS UUIDs allowed from secret `UUIDS` (comma separated) or `UUID`.
  TCP only; unsupported commands close the socket. Invalid text frames close with 1003.
  An incomplete header past 8 KiB or a reassembly buffer past 8 KiB + 64 KiB closes with
  1009; invalid headers, unknown UUIDs, unsupported commands and the first validation
  failure close with 1008. Unknown UUIDs never open a remote socket. The WebSocket
  message listener is attached before the first payload write, and payload frames are
  queued and written to the remote socket in order with backpressure; a queue over 4 MiB
  closes with 1009 and drops the backlog, and a half-close flushes everything queued
  before closing the writer. Worker unit tests cover split headers, large first frames,
  ordered flushes and the queue cap.
  Cloudflare Workers itself blocks outbound TCP sockets to Cloudflare IP ranges, so
  Cloudflare-proxied destinations cannot be reached through the relay and fail closed;
  that is a platform limit, not something the Worker can route around.
- Non-upgrade request to `/ws` or any other path → the landing page or 404, never a proxy.

Secrets / vars (wrangler): `UUID` or `UUIDS`, `SUB_TOKEN`, `WS_PATH` (default `/mesh`).
Subscription is served from `/sub`; the WS endpoint path is `/mesh` by default.

## Ports and files

- Desktop dev: Vite on 5173, app window 440×900 (min 380×680), frameless with a small
  desktop-only window control cluster, background `#05070f`.
- Worker dev: `wrangler dev` on 8787.
- Desktop engine local ports: mixed proxy `127.0.0.1:7890`, Clash API `127.0.0.1:9099`,
  Aether SOCKS5 `127.0.0.1:<random free port>`.
- Android local SOCKS port: random free loopback port, passed into the Xray config;
  Aether SOCKS5 gets its own random free loopback port.
- Aether state lives in `<dataDir>/aether/` on desktop (`warp-masque.toml`,
  `warp-masque-lastconn.toml`, `warp-masque-gool.toml`, plus `mesh-peer.json`) and
  `<filesDir>/aether/` on Android (same files). Never delete these on disconnect; desktop
  only drops the gateway pin (`mesh-peer.json` and `warp-masque-lastconn.toml`) when a
  pinned gateway fails.
- Aether licenses ship beside the binary (`resources/bin/aether-LICENSES/` on desktop,
  `assets/aether/LICENSES/` on Android).
- UI entry: `dist/index.html` (Vite `base: "./"`), copied to
  `android/app/src/main/assets/www/` by `scripts/sync-android.mjs`. Electron and Android
  load it with `?style=lite|glass&theme=system|dark|light`; the inline head script
  resolves `system` and applies the saved style/theme before first paint, and `App.tsx`
  keeps live setting and system-theme changes in sync.
- Desktop bundles UI from `dist/`; resources live in `resources/`.

## Where things live

- UI: `src/**`, `index.html`, `vite.config.ts`, `tsconfig.json`
- Desktop: `electron/**`, `electron-builder.yml`, `scripts/fetch-core.mjs`, `scripts/fetch-aether.mjs`, desktop tests
- Android: `android/**`, `scripts/sync-android.mjs`
- Worker: `worker/**`
- Shared: `package.json`, `docs/CONTRACT.md`, `resources/brand/**`, README and release files

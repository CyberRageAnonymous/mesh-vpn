# Mesh VPN

Mesh VPN is my free, self-hosted VPN project. It ships with a built-in free Cloudflare WARP mode (Aether) that needs no account or config, and you can also run your own relay on Cloudflare Workers (free tier) over VLESS + WebSocket + TLS on port 443. No VPS, no paid relay, no accounts inside the app.

It has the same English UI on desktop and Android: Lite is the default flat style, and Liquid Glass is there if you want soft depth and light shadows. It can test relays, pick the fastest live one, use free WARP when you've got no relays, and fail over when the tunnel dies.

![Mesh VPN](resources/brand/icon.png)

## What it does

- Free built-in **Aether WARP** node: no account, no config, no relay. It runs the official `CluvexStudio/Aether` CLI (`v2.5.0`) locally over MASQUE, with 27 exit countries picked from the WARP card in the Mesh tab. Netherlands (NL, default), United Kingdom (GB), Finland (FI) and United States (US) dial through a matching public NAT64 (`--nat64 <CC>`). Iran (IR) uses plain MASQUE and exits in Iran, same as the first build. The other 22 (DE, FR, SE, PL, ES, IT, AT, CH, BE, CZ, DK, NO, RO, IE, LT, RS, CA, AU, SG, JP, IN and ID) use the Psiphon helper bundled with Aether (`--handshake-via <CC>`) for the HTTP/3 handshake, then traffic goes direct. `--exit-loc <CC>` uses the pick in every mode, so Aether refuses any other country instead of leaking an IR exit or mislabeling a different exit. I tested all 27 from Iran and each one exited in the picked country. Changing the pick while WARP is live reconnects to the new country for real; otherwise it just saves for next time.
- Fast WARP path: the app skips Aether's interactive questions, keeps the WARP + gool identities and last gateway cache between runs, uses `--masque --turbo -4 --quick-reconnect --no-data-check --exit-loc IR` for Iran, `--gool --turbo -4 --quick-reconnect --no-data-check --exit-loc <CC>` plus `--nat64 <CC>` for the four NAT64 exits, or `--handshake-via <CC> --psiphon-bin <path>` for the 22 helper exits, and waits for Aether's own `socks5 server listening` log line instead of an early TCP connect that lied about being ready. `--no-data-check` skips Aether's own end-to-end data-plane probes; the `--exit-loc` HTTP check through the finished tunnel still runs before SOCKS opens, and the app's Cloudflare trace probe still proves the WARP tunnel carries traffic and exits in the picked country. On warm connects for IR and the NAT64 exits it reads the last gateway from `warp-masque-lastconn.toml` and passes `--peer <ip:port> --startup-secs 6` on desktop (`8` on Android), which skips the slow cached-gateway probe. It only pins that gateway for the same exit country through the `aether/mesh-peer.json` sidecar, so changing country doesn't reuse the old gateway; desktop also accepts a fresh lastconn (written within 30 minutes) when the sidecar is missing. If that pinned gateway dies or times out, the connect retries once without `--peer` and scans fresh, and desktop forgets the dead pin first. A pinned attempt gets 6.5s on desktop and 12s on Android; helper countries keep the full 90s path. The explicit NAT64 skips slow auto-probing. Helper-handshake countries took roughly 17-44s from Iran on a fresh helper state. The first connect registers the gool identity once, and nested gool adds a little latency vs plain MASQUE for the foreign exit. Relay and account-free launch got quicker too: no extra `sing-box check` process on desktop connects, health probes run 8 at a time, desktop polls readiness every 40ms, Android wakes on a latch instead of polling, auto-connect starts 50ms after the window loads instead of 500ms, and desktop picks free ports in parallel and starts sing-box straight after Aether with no fixed 300ms head start.
- Runs a VLESS + WS + TLS relay on a Cloudflare Worker (`worker/`) for when you want your own edge.
- Connects from desktop (Electron + sing-box) and Android (Xray-core via `libv2ray.aar` + `hev-socks5-tunnel.aar`). WARP is just another outbound behind the same TUN, kill switch, stats and logs.
- Imports relays from a subscription URL, a `vless://` link, or manual entry.
- Smart Route picks the fastest live relay, or falls back to Aether WARP when no relay is online. On desktop, a quick reconnect reuses relay health checked in the last 15s; the Test button and failover still test every relay, and a relay that fails tunnel verification gets re-tested next time. Auto failover moves between relays and WARP in both directions.
- Health checks hit `https://<relay-host>:443/health?probe=1` and show latency/colo when available. WARP ping, colo and exit country come from a real Cloudflare trace request through the tunnel, plus Aether's exit log when it prints one.
- Every connect proves the tunnel carries real traffic before the app says connected. WARP fetches Cloudflare's trace through the live tunnel: both hosts dial `1.1.1.1:443` with TLS SNI and Host `cloudflare-dns.com`, so no DNS lookup sits before TLS; desktop falls back to `www.cloudflare.com` inside the same time budget if an exit blocks the IP. Desktop waits 180ms between probe tries with 3s/4.5s/6s timeouts, Android waits 200ms with 6s per try. For WARP the trace's `loc` has to match the picked exit country, or connect fails with `WARP exited in <actual> instead of <expected>.`. Relays can't reach Cloudflare IPs through a Worker, so they check `www.google.com/generate_204` through the tunnel instead (HTTP 200 or 204 passes) and use Google DoH `8.8.8.8` for remote DNS; WARP keeps the DNS pick in Settings. User-facing errors are one short clean line, while raw engine output stays in the logs. If no traffic passes it stops with `The tunnel started but no traffic passed through it.` instead of hanging on a fake connected state. While WARP is live, monitor ticks probe again, wrong-country probes count as failures too, and 3 failures in a row count as a drop. Relay monitor ticks also check Google 204 through the tunnel so a relay with broken DNS or egress gets caught.
- DNS stays inside the tunnel: desktop sing-box hijacks port 53 before its private-IP direct rule, so router/LAN DNS goes to the remote DoH resolver through the proxy instead of escaping direct (that leak was what broke some Google sites on the NL exit). Desktop also asks for A records only (`strategy: "ipv4_only"`), rejects IPv6 literals and, on relays, rejects UDP/QUIC so browsers drop to TCP right away instead of hanging. Relays always use Google DoH and resolve their own hostname locally; apps with their own DoH/DoT to Cloudflare, Quad9, OpenDNS, AdGuard, NextDNS or ControlD get a fast reject so they fall back to OS DNS, while Google DoH stays open. QUIC/HTTP3 (UDP/443) is rejected for relays and WARP so Google and other apps fall back to TCP/TLS, and TUN MTU is 1280 on both hosts. Android uses the same DNS, sniffing and reject rules in Xray, sends local DNS for the relay hostname and keeps IPv6 literals blocked.
- Google and "what's my ip" sites open through relays now: desktop relays reject UDP/QUIC and IPv6 literals and ask remote DNS for A records only, and Android blocks UDP/QUIC and IPv6 literals for relays too, so browsers drop to TCP/IPv4 instead of feeding QUIC and AAAA traffic to a relay that can't carry it. On the Worker side, the proxy now attaches its WebSocket message listener before the first payload write, forwards frames in order, reassembles VLESS headers split across WebSocket frames, accepts large first payloads and flushes queued writes with backpressure before closing a half-closed socket. One relay limit I can't code around: Cloudflare Workers blocks outbound TCP to Cloudflare's own IP ranges, so a site proxied by Cloudflare (some "what's my ip" pages included) can't load through a relay; Aether WARP opens those.
- Two looks, same English layout: Lite is the default (flat, no blur/glow/motion except the spinner); Liquid Glass is opt-in in Settings with soft gradients, borders and light shadows, no backdrop blur or endless background motion. Glass motion (busy orb orbit, live ripple, flow dots, page/sheet/toast entrances) runs on transform/opacity only with smooth iOS-style easing, and the orb stays clickable while connecting so a second press cancels. Electron and Android WebView pass the saved style/theme to `index.html` before load, so launching in Glass paints Glass on the first frame instead of flashing Lite. The WebView UI stays: Android mirrors the desktop UI from the same web bundle and native engine fixes.
- Connected state is hard to miss: a green "Connected" pill with a shield check, a big green "VPN is ON" banner with the exit country and colo, a green "ON" tag on the connect orb, and an "ON" badge on the Home tab. Idle still shows "Unprotected".
- Iran's flag in the WARP picker and exit card is the Lion and Sun flag image bundled in `src/assets/flags/ir.jpg`. The X row in Settings uses the real X logo instead of an @ icon.
- Settings has links to the Telegram channel (`t.me/cyberrageofficial`) and my X account (`x.com/CyberRageAnon`) beside the GitHub source link.
- Redacts UUIDs, subscription URLs, and tokens from logs. No analytics, no telemetry.

## What it does not ship with

There are no baked-in relays and no Cloudflare credentials in this repo. `resources/default-nodes.json` is empty on purpose. Real relay use means you deploy your own Worker, then import your own subscription URL or link. The Aether binary, its bundled Psiphon helper (`pt/psiphon-tunnel-core` and `pt/lyrebird`, packaged as `libpsiphon.so` and `liblyrebird.so` on Android), and its licenses are not committed either. The fetch scripts download the pinned official release and verify its SHA-256 during builds.

## Quick start (desktop)

Requirements: Node 22+.

```bash
npm install
npm run fetch:core
npm run fetch:aether
npm run dev
```

- `npm run fetch:core` downloads the official sing-box `1.14.11` binary into `resources/bin/` for your platform.
- `npm run fetch:aether` downloads the pinned official Aether `v2.5.0` binary, its `pt/` Psiphon helper and license files into `resources/bin/` (checksum verified). Without it the app still runs relays, and picking Aether WARP shows a clear "engine is missing" error. The four NAT64 countries and IR still work if only the helper is missing; the helper countries show a clear helper error.
- `npm run dev` starts Vite. Browser preview uses the built-in demo host (`mockHost`) so the UI can be worked on without a real tunnel. The demo never ships fake nodes through the real desktop host.
- `npm start` builds the UI and launches Electron.
- `npm run build:ui` runs TypeScript checks and builds `dist/`.
- `npm run test:desktop` runs the desktop unit tests.

Aether keeps its WARP + gool identities and last working gateway in `<dataDir>/aether/` (`warp-masque.toml`, `warp-masque-lastconn.toml`, `warp-masque-gool.toml`, plus the `mesh-peer.json` gateway pin), along with the Psiphon helper's state, so disconnects and app restarts keep the fast cached reconnect path. In desktop TUN mode the sing-box route sends Aether and the helper processes (`psiphon-tunnel-core`, `lyrebird`) direct so their handshake traffic never loops back into the TUN.

Desktop packaging (output goes to `release/`):

```bash
npm run dist:linux
npm run dist:win
npm run dist:mac
```

Linux targets AppImage + tar.gz. Windows targets NSIS. macOS targets dmg + zip (arm64 and x64, both packaged on Intel runners). Packaging uses `electron-builder.yml` and bundles `dist/`, `electron/`, `resources/bin` (sing-box + Aether + `pt/` Psiphon helper + licenses) and `resources/default-nodes.json`.

If you need a local proxy-only run instead of TUN, set `MESH_PROXY_ONLY=1` before starting. Normal mode uses a TUN route. WARP works in both modes.

## GitHub Actions builds

I don't build on my laptop. `Build` runs on every push and pull request, and `Desktop builds` runs on pushes to `main`, `test` and `test-*`, pull requests and `workflow_dispatch`. Both upload artifacts:

- `Build` tests the desktop app and worker, builds the Android debug APK with Aether WARP inside, and uploads it as `mesh-vpn-debug-apk`.
- `Desktop builds` packages `mesh-vpn-linux-x64` (AppImage + tar.gz), `mesh-vpn-windows-x64` (NSIS setup exe), `mesh-vpn-macos-arm64` (dmg + zip), and `mesh-vpn-macos-x64` (dmg + zip), each with the matching sing-box + Aether binaries bundled. After packaging, CI boots the unpacked Linux, Windows and macOS x64 builds in a throwaway profile and checks the real preload/IPC `getState` round trip before uploading anything, without starting a tunnel. The arm64 Mac build is cross-packaged on the Intel runner, so CI checks the bundle exists and `lipo` reports arm64.

Download them from the Artifacts section of the run. These are unsigned test builds: Windows SmartScreen will warn, and the macOS app is only ad-hoc signed, so right-click -> Open the first time. If macOS still refuses to launch it, clear the quarantine flag:

```bash
xattr -dr com.apple.quarantine "/Applications/Mesh VPN.app"
```

TUN mode needs admin/root on Windows and macOS. On Linux you don't run the app as root: the first TUN connect asks once for the admin password (polkit) and gives a copy of sing-box in the app data dir `CAP_NET_ADMIN`, then retries by itself. Cancel the prompt or have your home filesystem mounted nosuid (capabilities don't apply there) and you get the short `Tunnel needs admin rights once. Approve the prompt or use proxy-only mode.` error while the setup detail stays in the logs. `MESH_PROXY_ONLY=1` works without elevation on all three.

## Android

Requirements:

- JDK 17+ (I use a newer JDK locally; Gradle 9.5.1 is configured by the wrapper)
- Android SDK with platform 37.0 (`platforms;android-37.0`) and build-tools 37.0.0
- `ANDROID_HOME` set, or `android/local.properties` pointing at your SDK

Build:

```bash
npm install
npm run fetch:aether:android
npm run build:ui
npm run sync:android
cd android
./gradlew assembleDebug
```

The APK lands at `android/app/build/outputs/apk/debug/app-debug.apk`.

Notes:

- `npm run fetch:aether:android` drops the pinned Aether `v2.5.0` binary into `android/app/src/main/jniLibs/{arm64-v8a,armeabi-v7a,x86_64}/libaether.so`, with the Psiphon helper beside it as `libpsiphon.so` and `liblyrebird.so`, plus licenses in `assets/aether/LICENSES/`. CI runs this automatically. The binaries are gitignored, so a fresh local checkout needs the fetch step first. It adds a lot to the debug APK (about 190 MB of native libs across the three ABIs before compression), so the debug APK is big.
- On Android, Aether runs from `nativeLibraryDir` as `libaether.so` with `--no-data-check --native-lib-dir <nativeLibraryDir>` and `--exit-loc <CC>`; IR uses plain `--masque`, the four NAT64 exits add `--nat64 <CC>`, and the 22 helper exits add `--handshake-via <CC>`. It serves a local SOCKS5 port only when the exit matches the picked country, and Xray's `proxy` outbound points at it. If `libpsiphon.so` or `liblyrebird.so` is missing, the helper countries show a clear helper error and NL, GB, FI, US and IR still work. The state files (`warp-masque.toml`, `warp-masque-lastconn.toml`, `warp-masque-gool.toml`, `mesh-peer.json`) and the helper's state live in the app's private `files/aether/` folder.
- `npm run sync:android` copies `dist/` into `android/app/src/main/assets/www/` (the WebView loads the same UI bundle).
- Android uses a `VpnService`-based tunnel. The first connect asks for VPN permission. You need an emulator or a physical device. The Aether path execs the bundled native binary, so test that on your device before relying on it.
- The engine is Xray-core (`libv2ray.aar`) plus `hev-socks5-tunnel.aar` in `android/app/libs/`.
- Release build: `./gradlew assembleRelease`. It signs with debug if no release keystore is configured. To sign a real release, set `MESH_KEYSTORE`, `MESH_KEYSTORE_PASSWORD`, `MESH_KEY_ALIAS`, and `MESH_KEY_PASSWORD` (or matching Gradle properties).

## Worker setup

The relay lives in `worker/`. Full step-by-step deploy is in [docs/DEPLOY.md](docs/DEPLOY.md).

Short version:

```bash
cd worker
npm install
npx wrangler login
npx wrangler secret put UUID
npx wrangler secret put SUB_TOKEN
npm run deploy
```

After deploy, Wrangler prints your `workers.dev` URL. Your subscription URL is:

```text
https://<your-worker-host>/sub?token=<SUB_TOKEN>
```

Import that URL in Mesh VPN with Add relay -> Subscription. You can also paste a `vless://` link or enter details manually. If you deployed an earlier copy of the Worker, run `npm run deploy` again to pick up the split-header and ordered-flush relay fixes.

## Where relays come from

- **Subscription**: the app fetches the URL, decodes base64 VLESS links, and merges nodes by subscription.
- **Link**: paste one `vless://` link.
- **Manual**: enter host, port, UUID, path, SNI/host values.
- **Auto** in the add flow detects `vless://` as a link and `http(s)://` as a subscription.

The Worker subscription endpoint (`GET /sub?token=...`) returns base64 text with one VLESS link per line. A bad token returns 401. If a subscription refresh fails, the app keeps the old nodes and stores the error.

## Privacy

- UUIDs, subscription URLs, tokens, and Aether log tails are redacted from logs/diagnostics.
- No analytics and no telemetry.
- Your relay is your own Cloudflare Worker account. Aether WARP registers a free anonymous WARP device identity stored only on your device.

## Project layout

```text
.
|-- src/                  # React UI (Vite)
|-- electron/             # Desktop shell, sing-box engine, RPC/controller, tests
|-- android/              # Android app (WebView + VpnService + Xray/hev-socks5)
|-- worker/               # Cloudflare Worker relay (VLESS + WS + TLS, /sub, /health)
|-- scripts/              # fetch-core.mjs, fetch-aether.mjs, sync-android.mjs
|-- resources/            # icons/brand + default-nodes.json + downloaded bin/
|-- docs/                 # contract, deploy guide, release notes
`-- .github/workflows/    # CI
```

## Tests

| Command | What it covers | Current result |
|---|---|---|
| `npm run build:ui` | TypeScript check + Vite production build | passes locally |
| `npm run test:desktop` | Desktop node parsing, engine config, controller, probe, store, redaction, Linux TUN setup | 138 tests pass |
| `cd worker && npm test` | Worker unit tests (config, landing, sub, vless header parsing, split-frame pumping, queue cap) | 32 tests pass |
| `cd worker && npm run test:e2e` | Real wrangler dev + sing-box end-to-end (needs `resources/bin/sing-box`) | passes locally when core is present |
| `cd worker && npm run typecheck` | Worker TypeScript check | passes locally |

## License

GPL-3.0. See [LICENSE](LICENSE).

The bundled Aether engine is AGPL-3.0 from [CluvexStudio/Aether](https://github.com/CluvexStudio/Aether). Its license and third-party notices ship next to the binary (`resources/bin/aether-LICENSES/` on desktop, `assets/aether/LICENSES/` in the Android app).

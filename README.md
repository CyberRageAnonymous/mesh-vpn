# Mesh VPN

Mesh VPN is my free, self-hosted VPN project. You run your own relay on Cloudflare Workers (free tier), and the app connects to it over VLESS + WebSocket + TLS on port 443. No VPS, no paid relay, no accounts inside the app.

It has the same Liquid Glass UI on desktop and Android. The app can test relays, pick the fastest one, and fail over automatically when the live relay drops.

![Mesh VPN](resources/brand/icon.png)

## What it does

- Runs a VLESS + WS + TLS relay on a Cloudflare Worker (`worker/`).
- Connects from desktop (Electron + sing-box) and Android (Xray-core via `libv2ray.aar` + `hev-socks5-tunnel.aar`).
- Imports relays from a subscription URL, a `vless://` link, or manual entry.
- Smart Route picks the fastest live relay. Auto failover moves the session if the current relay dies.
- Health checks hit `https://<relay-host>:443/health?probe=1` and show latency/colo when available.
- Redacts UUIDs, subscription URLs, and tokens from logs. No analytics, no telemetry.

## What it does not ship with

There are no baked-in relays and no Cloudflare credentials in this repo. `resources/default-nodes.json` is empty on purpose. Real use means you deploy your own Worker, then import your own subscription URL or link.

## Quick start (desktop)

Requirements: Node 22+.

```bash
npm install
npm run fetch:core
npm run dev
```

- `npm run fetch:core` downloads the official sing-box `1.14.11` binary into `resources/bin/` for your platform.
- `npm run dev` starts Vite. Browser preview uses the built-in demo host (`mockHost`) so the UI can be worked on without a real tunnel. The demo never ships fake nodes through the real desktop host.
- `npm start` builds the UI and launches Electron.
- `npm run build:ui` runs TypeScript checks and builds `dist/`.
- `npm run test:desktop` runs the desktop unit tests.

Desktop packaging (output goes to `release/`):

```bash
npm run dist:linux
npm run dist:win
npm run dist:mac
```

Linux targets AppImage + tar.gz. Windows targets NSIS. macOS targets dmg + zip (arm64 via `macos-latest`, x64 via `macos-15-intel`). Packaging uses `electron-builder.yml` and bundles `dist/`, `electron/`, and `resources/bin` + `resources/default-nodes.json`.

If you need a local proxy-only run instead of TUN, set `MESH_PROXY_ONLY=1` before starting. Normal mode uses a TUN route.

## GitHub Actions builds

I don't build on my laptop. Every push to `main` runs two workflows and uploads artifacts:

- `Build` tests the desktop app and worker, and uploads the Android debug APK as `mesh-vpn-debug-apk`.
- `Desktop builds` packages `mesh-vpn-linux-x64` (AppImage + tar.gz), `mesh-vpn-windows-x64` (NSIS setup exe), `mesh-vpn-macos-arm64` (dmg + zip), and `mesh-vpn-macos-x64` (dmg + zip).

Download them from the Artifacts section of the run. These are unsigned test builds: Windows SmartScreen will warn, and the macOS app is only ad-hoc signed, so right-click -> Open the first time. If macOS still refuses to launch it, clear the quarantine flag:

```bash
xattr -dr com.apple.quarantine "/Applications/Mesh VPN.app"
```

TUN mode needs admin/root on Windows, macOS, and Linux; `MESH_PROXY_ONLY=1` works without elevation.

## Android

Requirements:

- JDK 17+ (I use a newer JDK locally; Gradle 9.5.1 is configured by the wrapper)
- Android SDK with platform 37.0 (`platforms;android-37.0`) and build-tools 37.0.0
- `ANDROID_HOME` set, or `android/local.properties` pointing at your SDK

Build:

```bash
npm install
npm run build:ui
npm run sync:android
cd android
./gradlew assembleDebug
```

The APK lands at `android/app/build/outputs/apk/debug/app-debug.apk`.

Notes:

- `npm run sync:android` copies `dist/` into `android/app/src/main/assets/www/` (the WebView loads the same UI bundle).
- Android uses a `VpnService`-based tunnel. The first connect asks for VPN permission. You need an emulator or a physical device.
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

Import that URL in Mesh VPN with Add relay -> Subscription. You can also paste a `vless://` link or enter details manually.

## Where relays come from

- **Subscription**: the app fetches the URL, decodes base64 VLESS links, and merges nodes by subscription.
- **Link**: paste one `vless://` link.
- **Manual**: enter host, port, UUID, path, SNI/host values.
- **Auto** in the add flow detects `vless://` as a link and `http(s)://` as a subscription.

The Worker subscription endpoint (`GET /sub?token=...`) returns base64 text with one VLESS link per line. A bad token returns 401. If a subscription refresh fails, the app keeps the old nodes and stores the error.

## Privacy

- UUIDs, subscription URLs, and tokens are redacted from logs/diagnostics.
- No analytics and no telemetry.
- Your relay is your own Cloudflare Worker account.

## Project layout

```text
.
|-- src/                  # React UI (Vite)
|-- electron/             # Desktop shell, sing-box engine, RPC/controller, tests
|-- android/              # Android app (WebView + VpnService + Xray/hev-socks5)
|-- worker/               # Cloudflare Worker relay (VLESS + WS + TLS, /sub, /health)
|-- scripts/              # fetch-core.mjs, sync-android.mjs
|-- resources/            # icons/brand + default-nodes.json + downloaded bin/
|-- docs/                 # contract, deploy guide, release notes
`-- .github/workflows/    # CI
```

## Tests

| Command | What it covers | Current result |
|---|---|---|
| `npm run build:ui` | TypeScript check + Vite production build | passes locally |
| `npm run test:desktop` | Desktop node parsing, engine config, controller, store, redaction | 48 tests pass |
| `cd worker && npm test` | Worker unit tests (config, landing, sub, vless header parsing) | 21 tests pass |
| `cd worker && npm run test:e2e` | Real wrangler dev + sing-box end-to-end (needs `resources/bin/sing-box`) | passes locally when core is present |
| `cd worker && npm run typecheck` | Worker TypeScript check | passes locally |

## License

GPL-3.0. See [LICENSE](LICENSE).

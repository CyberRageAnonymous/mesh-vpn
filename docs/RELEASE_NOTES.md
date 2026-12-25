# Release notes

## v0.1.0 (2026-12-25)

First public cut of Mesh VPN.

What shipped:

- Desktop app (Electron + sing-box) with the Liquid Glass UI.
- Android app (WebView UI + VpnService tunnel path using `libv2ray.aar` and `hev-socks5-tunnel.aar`).
- Cloudflare Worker relay with VLESS + WebSocket + TLS, `/health`, `/sub`, and a plain landing page.
- Relay import from subscription URL, `vless://` link, or manual details.
- Smart Route, auto failover, health checks, and traffic/session stats in the UI.
- Log redaction for UUIDs, subscription URLs, and tokens.
- Desktop and worker test suites, plus UI production build.

Notes:

- No relays are bundled. You deploy your own Worker and import your own subscription/link.
- This is a 0.1.0 release, so expect rough edges. The contract in `docs/CONTRACT.md` is the source of truth for host/UI behavior.

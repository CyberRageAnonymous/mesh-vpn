# Release notes

## v0.1.0 (2026-12-25)

First public cut of Mesh VPN.

What shipped:

- Built-in free Aether WARP node: no account, link, or setup needed. It uses the pinned `CluvexStudio/Aether` v2.5.0 engine over the MASQUE carrier (gool: WireGuard inside MASQUE via NAT64) behind the same local tunnel core, so WARP exits outside Iran and `--exit-loc !IR` refuses any IR exit. The WARP + gool identities and last good gateway are kept between runs for fast reconnects.
- Smart Route now picks the fastest live relay if you have one, and falls back to Aether WARP otherwise. Auto failover moves between relays and WARP in both directions.
- Desktop app (Electron + sing-box + bundled Aether) with a calmer, lighter Liquid Glass UI.
- Android app (WebView UI + VpnService tunnel using `libv2ray.aar`, `hev-socks5-tunnel.aar`, and the bundled Aether binary).
- Cloudflare Worker relay with VLESS + WebSocket + TLS, `/health`, `/sub`, and a plain landing page.
- Relay import from subscription URL, `vless://` link, or manual details.
- Health checks and traffic/session stats for relays; WARP location comes from Aether's exit log.
- Log redaction for UUIDs, subscription URLs, tokens, and Aether log tails.
- Desktop and worker test suites, plus UI production build.

Notes:

- No relays are bundled. Aether WARP works without any, and you can still deploy your own Worker and import your subscription/link.
- The Aether binary (AGPL-3.0) is downloaded during builds and shipped with its license files, not committed to the repo.
- This is a 0.1.0 release, so expect rough edges. The contract in `docs/CONTRACT.md` is the source of truth for host/UI behavior.

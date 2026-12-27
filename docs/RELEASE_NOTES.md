# Release notes

## Unreleased

- 27 Aether WARP exit countries now: Netherlands (NL, default), United Kingdom (GB), Finland (FI) and United States (US) still use NAT64; Iran (IR) is back like the first build, using plain MASQUE so it exits in Iran; and Germany, France, Sweden, Poland, Spain, Italy, Austria, Switzerland, Belgium, Czechia, Denmark, Norway, Romania, Ireland, Lithuania, Serbia, Canada, Australia, Singapore, Japan, India and Indonesia use Aether's bundled Psiphon handshake helper. I tested all 27 from Iran and each exited in the picked country. The helper ships in desktop `resources/bin/pt/` and Android `libpsiphon.so` + `liblyrebird.so`, runs direct in TUN mode, and readiness now waits up to 90s for the slower handshake countries.
- Google and "what's my ip" sites open through relays now: desktop relays reject UDP/QUIC and IPv6 literals and ask remote DNS for A records only, and Android blocks IPv6 literals for relays too, so browsers fail over to TCP/IPv4 instead of hanging on a TCP-only relay. The Worker proxy also stopped dropping early frames: it now attaches its WebSocket message listener before the first payload write and keeps every frame in order, so frames that arrive while that first write is pending are never dropped; worker unit tests cover split frames. One limit I can't fix in code: Cloudflare Workers blocks outbound TCP to Cloudflare's own IP ranges, so a Cloudflare-proxied site (some "what's my ip" pages) still can't load through a relay; use Aether WARP for those.
- Faster connects: desktop no longer spawns `sing-box check` before every connect (it cost about a second), desktop polls readiness every 20ms, Android wakes its Aether wait from a latch instead of a 50ms poll, Android starts hev while Aether is still connecting, auto-connect starts 50ms after load instead of 500ms, and relay health tests run 8 at a time instead of 4. The helper-missing error now lists IR too, since IR doesn't need the Psiphon helper.
- Warm WARP connects skip the cached-gateway probe: for IR and the NAT64 exits the app reads the last gateway from `warp-masque-lastconn.toml` and passes `--peer <ip:port> --startup-secs 8`. I measured warm connects from Iran drop from about 4.6s to 1.9s for IR and 5.3s to 2.4s for NL. The app only pins a gateway when its `aether/mesh-peer.json` sidecar says the peer was saved for the same exit country, so switching countries doesn't reuse the old one. A pinned attempt gets 12s; if it fails or times out, the app retries once without `--peer` and scans fresh, so a dead cached gateway can't stick, and both errors stay in the log. Helper countries keep the full 90s path, and Android's start wait is 120s to cover the pinned-then-fresh fallback.
- Settings now has a Telegram channel link (`t.me/cyberrageofficial`) and an X account link (`x.com/CyberRageAnon`) right beside the GitHub source link. The X row uses the real X logo.
- Iran's flag in the WARP country picker and the exit country card is my Lion and Sun flag image (`src/assets/flags/ir.jpg`), bundled with the UI so it works offline.
- Lite is the default visual style now: flat surfaces, no blur, glow or motion, easier on weak phones. Liquid Glass is opt-in from Settings (`settings.style: "glass"`).
- Liquid Glass is much lighter now: no backdrop blur, no masked rim rings, no animated background drift, no drop-shadow filters, simpler shadows and instant page/card/sheet transitions. It keeps soft gradients, borders and depth, but idle screens no longer repaint, which fixes the lag and freezes on weaker phones.
- Connected state is obvious now: the status pill turns into a filled green "Connected" pill with a shield check, a green "VPN is ON" banner shows the exit country and colo (or "traffic is encrypted"), the orb shows "ON" with a green ring, and the Home tab gets an "ON" badge. Idle still says "Unprotected". Works in both Lite and Glass, dark and light.
- Real ping and exit country flag: after the engine starts, the app fetches Cloudflare's trace page through the tunnel before saying connected. That round trip is the ping, and the trace's `loc` / `colo` feed the flag, country and colo shown in the UI.
- No more "connected but dead": if the trace fails all retries, I stop the engine and show a clear error. While WARP is live, every monitor tick probes the tunnel again, and 3 failed ticks in a row count as a drop and follow the failover rules.
- Desktop WARP TUN fix: sing-box now binds outbound sockets to the default interface and routes Aether's own process traffic direct, so the WARP upstream no longer loops back into the TUN. TUN mode also adds a hidden loopback mixed inbound for the trace probe.
- Android Xray DNS fix: IPv4-only queries (`queryStrategy: "UseIPv4"`) and IP-literal DoH endpoints (`1.1.1.1` / `8.8.8.8`), so DNS no longer tries to resolve itself before the tunnel is up, and IPv6 literals fail fast under Aether WARP.
- Windows Aether unpack fix: PE header check now accepts normal `MZ` executables instead of only a two-byte match.
- Pick your Aether WARP exit country right on the WARP card, default Netherlands (NL). I pass `--exit-loc <CC>` plus `--nat64 <CC>` for the NAT64 exits or `--handshake-via <CC>` for the helper exits so the tunnel really exits there, and if the trace reports another country I stop and say `Aether WARP exited in <actual> instead of <expected>.` instead of showing a wrong exit. Changing the pick while WARP is live reconnects to the new country; otherwise it saves and logs `Aether WARP exit country set to <CC>.`. Monitor ticks count wrong-country probes as failed checks too. Old saved settings get NL, invalid saved values fall back to NL, and my relays stay untouched.
- Faster WARP connects: I pass the explicit `--nat64 <CC>` so Aether skips its slow NAT64 auto-probe, and wait for Aether's own `socks5 server listening` log line instead of an early TCP connect that said ready before the exit was actually up. Cached NAT64 reconnects finish in a few seconds; warm connects now reuse the last gateway with `--peer` (see above) to skip the cached-gateway probe.
- Fixed some Google sites not opening through the NL exit: desktop sing-box now hijacks port 53 before the private-IP direct rule, so router/LAN DNS goes to the remote DoH resolver over the tunnel instead of escaping direct. Android WARP now lets UDP reach Aether (QUIC, calls) while VLESS relays keep the UDP block, and its DNS 53 hijack and IPv6 block stay.

## v0.1.0 (2026-12-25)

First public cut of Mesh VPN.

What shipped:

- Built-in free Aether WARP node: no account, link, or setup needed. It uses the pinned `CluvexStudio/Aether` v2.5.0 engine over the MASQUE carrier (gool: WireGuard inside MASQUE via NAT64) behind the same local tunnel core, so WARP exits outside Iran and `--exit-loc !IR` refuses any IR exit. The WARP + gool identities and last good gateway are kept between runs for fast reconnects.
- Smart Route now picks the fastest live relay if you have one, and falls back to Aether WARP otherwise. Auto failover moves between relays and WARP in both directions.
- Desktop app: Electron + sing-box + bundled Aether, with the Liquid Glass UI.
- Android app: WebView UI + VpnService tunnel (`libv2ray.aar`, `hev-socks5-tunnel.aar`, bundled Aether).
- Cloudflare Worker relay with VLESS + WebSocket + TLS, `/health`, `/sub`, and a plain landing page.
- Relay import from subscription URL, `vless://` link, or manual details.
- Health checks and traffic/session stats for relays; WARP location comes from Aether's exit log.
- Log redaction for UUIDs, subscription URLs, tokens, and Aether log tails.
- Desktop and worker test suites, plus UI production build.

Notes:

- No relays are bundled. Aether WARP works without any, and you can still deploy your own Worker and import your subscription/link.
- The Aether binary (AGPL-3.0) is downloaded during builds and shipped with its license files, not committed to the repo.
- This is a 0.1.0 release, so expect rough edges. See `docs/CONTRACT.md` for the exact host/UI wiring.

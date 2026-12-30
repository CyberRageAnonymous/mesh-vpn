# Mesh VPN Worker

This is my Cloudflare Worker relay for Mesh VPN. It handles:

- `GET /health` for app health checks
- `GET /sub?token=...` for base64 VLESS subscription output
- WebSocket VLESS proxy on `WS_PATH` (default `/mesh`)
- a plain landing page on `/`

## Setup

Use the full guide: [../docs/DEPLOY.md](../docs/DEPLOY.md).

Quick local run:

```bash
npm install
cp .dev.vars.example .dev.vars
npm run dev
```

Checks:

```bash
npm test
npm run typecheck
npm run test:e2e
```

Deploy:

```bash
npx wrangler login
npx wrangler secret put UUID
npx wrangler secret put SUB_TOKEN
npm run deploy
```

## Relay limits and redeploys

Cloudflare blocks outbound TCP to its own IP ranges, so a relay can never reach Cloudflare-hosted sites (some "what's my ip" pages included). The apps work around it: relay connect checks go to `www.google.com/generate_204` through the tunnel and relay configs use Google DoH `8.8.8.8` for remote DNS, so Google and normal sites stay reachable.

If I deployed an older copy of this Worker, run `npm run deploy` again. The current proxy reassembles VLESS headers split across WebSocket frames, accepts a large first payload (ECH / post-quantum TLS ClientHello), attaches its WebSocket message listener before the first payload write, flushes queued writes in order with backpressure before closing a half-closed socket, and closes a client with 1009 if it queues more than 4 MiB ahead of a slow remote write. Those are exactly the things that made big sites like Google hang.

Secrets/vars are documented in `.dev.vars.example` and `wrangler.jsonc`. Never commit real UUIDs or subscription tokens.

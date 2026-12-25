# Mesh VPN Worker

This is the Cloudflare Worker relay for Mesh VPN.

It handles:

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

Secrets/vars are documented in `.dev.vars.example` and `wrangler.jsonc`. Never commit real UUIDs or subscription tokens.

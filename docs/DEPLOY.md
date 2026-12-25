# Deploy the Mesh VPN Worker

This walks through deploying the Cloudflare Worker relay from zero. It uses Cloudflare's free Workers plan. No credit card, no VPS, no domain.

The Worker gives you:

- a WebSocket VLESS endpoint at `/mesh` (or your custom path)
- a health endpoint at `/health`
- a subscription endpoint at `/sub?token=<SUB_TOKEN>`
- a plain landing page at `/` (not a proxy page)

## 1. Prerequisites

- Node 22+
- A free Cloudflare account
- `npx` (comes with Node)

You do not need to buy a domain. Cloudflare gives you a `*.workers.dev` host.

## 2. Get the code ready

From the repo root:

```bash
cd worker
npm install
```

## 3. Generate your values

You need two secrets:

- `UUID`: the VLESS user id clients must present
- `SUB_TOKEN`: the token for the subscription URL

Generate a UUID:

```bash
node -e "console.log(crypto.randomUUID())"
```

Or on Linux/macOS:

```bash
uuidgen
```

Generate a long random subscription token:

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

Or:

```bash
openssl rand -hex 24
```

Keep both values private. Anyone with the UUID can try to use the relay. Anyone with the subscription token can fetch your subscription links.

## 4. Log in to Cloudflare

```bash
npx wrangler login
```

This opens a browser and authorizes Wrangler.

## 5. Set secrets

Still inside `worker/`:

```bash
npx wrangler secret put UUID
npx wrangler secret put SUB_TOKEN
```

Paste the values when prompted.

Optional secrets/vars:

- `UUIDS`: comma-separated UUIDs if you want multiple users/devices with separate ids.
- `WS_PATH`: WebSocket path. Default is `/mesh`. If you set it, it must start with `/`.
- `PUBLIC_HOST`: set this only when the public hostname differs from the request host (for example a custom domain in front of the Worker).

`worker/wrangler.jsonc` already contains:

- worker name: `mesh-vpn-edge`
- `compatibility_date`
- `workers_dev: true`
- `WS_PATH` default: `/mesh`

Do not commit secrets. `.dev.vars` is for local dev only and is ignored by normal Wrangler practice; keep it local.

## 6. Deploy

```bash
npm run deploy
```

Wrangler prints a URL like:

```text
https://mesh-vpn-edge.<your-subdomain>.workers.dev
```

If your account does not have a `workers.dev` subdomain yet, Cloudflare will ask you to pick one (dashboard or Wrangler flow). Pick any available name.

## 7. Verify

Check health:

```bash
curl "https://<your-worker-host>/health"
```

Expected shape:

```json
{"ok":true,"service":"mesh-edge","colo":"...","ts":123,"v":"0.1.0"}
```

Check subscription (use your real token):

```bash
curl "https://<your-worker-host>/sub?token=<SUB_TOKEN>"
```

It should return a base64 string. Decoding it should give one `vless://` link per line:

```bash
curl "https://<your-worker-host>/sub?token=<SUB_TOKEN>" | base64 -d
```

Bad token check:

```bash
curl -i "https://<your-worker-host>/sub?token=wrong"
```

Expected: `401`.

The `/mesh` path is a WebSocket endpoint. A normal GET to it should not behave like a proxy. The root `/` returns a plain landing page.

## 8. Import into Mesh VPN

Open Mesh VPN and add the relay:

1. Go to Add relay (Mesh screen).
2. Pick Subscription.
3. Paste the URL:

```text
https://<your-worker-host>/sub?token=<SUB_TOKEN>
```

4. Give it a name if you want.
5. Save/import, then connect.

You can also:

- paste a decoded `vless://` link directly
- add a relay manually (address, port 443, UUID, path `/mesh`, host/SNI usually the worker host)

After connect, Mesh VPN health checks the relay with:

```text
https://<your-worker-host>:443/health?probe=1
```

## 9. Updating and rotating

To rotate the UUID or subscription token:

```bash
cd worker
npx wrangler secret put UUID
# or
npx wrangler secret put SUB_TOKEN
npm run deploy
```

After rotating `UUID`, old client links stop working until you import the new subscription/link.
After rotating `SUB_TOKEN`, old subscription URLs stop working; import the new subscription URL.

For multiple users, set `UUIDS` as a comma-separated list:

```bash
npx wrangler secret put UUIDS
```

Example value format:

```text
11111111-2222-3333-4444-555555555555,22222222-3333-4444-5555-666666666666
```

## 10. Local dev

Copy the example vars file and fill it with test values:

```bash
cd worker
cp .dev.vars.example .dev.vars
npm run dev
```

Local Worker runs on `http://127.0.0.1:8787` by default.

Checks:

```bash
npm test
npm run typecheck
npm run test:e2e
```

`test:e2e` runs a real local Wrangler dev server and a real sing-box client. It needs the desktop core downloaded at `../resources/bin/sing-box` (`npm run fetch:core` from repo root).

## Troubleshooting

- **401 from /sub**: token mismatch. Check `SUB_TOKEN` and the `token=` query value.
- **No live relays in app**: make sure `/health` returns `{"ok":true,...}` and the worker is deployed.
- **Subscription imports but connect fails**: confirm the UUID in the client matches the Worker secret. If you rotated UUID, refresh/import again.
- **Custom domain**: if the public host is different from the worker request host, set `PUBLIC_HOST` and redeploy.
- **Workers free plan limits**: Cloudflare plan limits can change. The free plan is usually enough for personal use, but check Cloudflare's current limits if you hit request errors.

## Cost and safety notes

- Free tier, no VPS, no domain required.
- Do not share your `SUB_TOKEN` or UUID publicly.
- Do not put real secrets in git. Use `wrangler secret put`.
- This project is for your own private relay. Keep it personal.

#!/usr/bin/env bash
set -euo pipefail

# Local end-to-end check: wrangler dev + sing-box VLESS client + real HTTPS fetch.
# Requires: node/npm deps installed in worker/, curl, python3, sing-box binary.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ -z "${SING_BOX:-}" ]]; then
  for candidate in \
    "$ROOT_DIR/../resources/bin/sing-box" \
    "/tmp/mesh-bin/sing-box-1.14.11-linux-amd64/sing-box"; do
    if [[ -x "$candidate" ]]; then
      SING_BOX="$candidate"
      break
    fi
  done
fi
SING_BOX="${SING_BOX:-$ROOT_DIR/../resources/bin/sing-box}"
WRANGLER_PORT="${WRANGLER_PORT:-8787}"
SOCKS_PORT="${SOCKS_PORT:-17890}"
UUID="${UUID:-11111111-2222-3333-4444-555555555555}"
BAD_UUID="${BAD_UUID:-00000000-0000-0000-0000-000000000000}"
SUB_TOKEN="${SUB_TOKEN:-test-sub-token-local}"
WS_PATH="${WS_PATH:-/mesh}"
TARGET_URL="${TARGET_URL:-https://example.com/}"
TMP_DIR="$(mktemp -d /tmp/mesh-e2e.XXXXXX)"
DEV_VARS="$ROOT_DIR/.dev.vars"

cleanup() {
  set +e
  if [[ -n "${SING_PID:-}" ]]; then kill "$SING_PID" >/dev/null 2>&1 || true; fi
  if [[ -n "${SING_BAD_PID:-}" ]]; then kill "$SING_BAD_PID" >/dev/null 2>&1 || true; fi
  if [[ -n "${WRANGLER_PID:-}" ]]; then
    # setsid puts wrangler + workerd in their own group so one kill reaches all of them.
    kill -- "-$WRANGLER_PID" >/dev/null 2>&1 || kill "$WRANGLER_PID" >/dev/null 2>&1 || true
  fi
  if [[ -f "$DEV_VARS.bak.e2e" ]]; then mv -f "$DEV_VARS.bak.e2e" "$DEV_VARS"; else rm -f "$DEV_VARS"; fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

if [[ ! -x "$SING_BOX" ]]; then
  echo "sing-box binary not found/executable at: $SING_BOX" >&2
  exit 1
fi

cd "$ROOT_DIR"

# Write a temp .dev.vars for wrangler dev (backup existing one).
if [[ -f "$DEV_VARS" ]]; then
  cp "$DEV_VARS" "$DEV_VARS.bak.e2e"
fi
cat > "$DEV_VARS" <<EOF
UUID=$UUID
SUB_TOKEN=$SUB_TOKEN
WS_PATH=$WS_PATH
EOF

echo "[e2e] starting wrangler dev on 127.0.0.1:$WRANGLER_PORT"
setsid npx wrangler dev --local --ip 127.0.0.1 --port "$WRANGLER_PORT" --config wrangler.jsonc >"$TMP_DIR/wrangler.log" 2>&1 &
WRANGLER_PID=$!

# Wait for /health
for i in $(seq 1 40); do
  if curl -fsS "http://127.0.0.1:$WRANGLER_PORT/health" >"$TMP_DIR/health.json" 2>/dev/null; then
    break
  fi
  sleep 0.5
done

if [[ ! -s "$TMP_DIR/health.json" ]]; then
  echo "[e2e] wrangler dev did not become ready" >&2
  tail -n 80 "$TMP_DIR/wrangler.log" >&2 || true
  exit 1
fi

echo "[e2e] /health response:"
cat "$TMP_DIR/health.json"
echo

echo "[e2e] /sub response (base64):"
curl -fsS "http://127.0.0.1:$WRANGLER_PORT/sub?token=$SUB_TOKEN" | tee "$TMP_DIR/sub.b64"
echo

echo "[e2e] decoded /sub:"
python3 - <<'PY' "$TMP_DIR/sub.b64"
import base64, sys
data = open(sys.argv[1]).read().strip()
# pad if needed
pad = '=' * (-len(data) % 4)
print(base64.b64decode(data + pad).decode())
PY

echo "[e2e] invalid /sub token status:"
curl -sS -o "$TMP_DIR/sub-bad.txt" -w "%{http_code}\n" "http://127.0.0.1:$WRANGLER_PORT/sub?token=wrong"

cat > "$TMP_DIR/sing-box.json" <<JSON
{
  "log": { "level": "info" },
  "inbounds": [
    {
      "type": "mixed",
      "tag": "mixed-in",
      "listen": "127.0.0.1",
      "listen_port": $SOCKS_PORT
    }
  ],
  "outbounds": [
    {
      "type": "vless",
      "tag": "proxy",
      "server": "127.0.0.1",
      "server_port": $WRANGLER_PORT,
      "uuid": "$UUID",
      "tls": { "enabled": false },
      "transport": {
        "type": "ws",
        "path": "$WS_PATH",
        "headers": { "Host": "127.0.0.1:$WRANGLER_PORT" }
      }
    },
    { "type": "direct", "tag": "direct" }
  ],
  "route": { "final": "proxy" }
}
JSON

echo "[e2e] starting sing-box"
"$SING_BOX" run -c "$TMP_DIR/sing-box.json" >"$TMP_DIR/sing-box.log" 2>&1 &
SING_PID=$!

# Wait for socks port
for i in $(seq 1 40); do
  if (echo >"/dev/tcp/127.0.0.1/$SOCKS_PORT") >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done

echo "[e2e] fetching target through proxy: $TARGET_URL"
curl --socks5-hostname "127.0.0.1:$SOCKS_PORT" -fsS --max-time 20 "$TARGET_URL" | head -c 300
echo
echo "[e2e] fetch OK"

# Negative test: bad UUID should fail to fetch.
BAD_PORT=$((SOCKS_PORT + 1))
cat > "$TMP_DIR/sing-box-bad.json" <<JSON
{
  "log": { "level": "warn" },
  "inbounds": [
    { "type": "mixed", "tag": "mixed-in", "listen": "127.0.0.1", "listen_port": $BAD_PORT }
  ],
  "outbounds": [
    {
      "type": "vless",
      "tag": "proxy",
      "server": "127.0.0.1",
      "server_port": $WRANGLER_PORT,
      "uuid": "$BAD_UUID",
      "tls": { "enabled": false },
      "transport": { "type": "ws", "path": "$WS_PATH", "headers": { "Host": "127.0.0.1:$WRANGLER_PORT" } }
    }
  ],
  "route": { "final": "proxy" }
}
JSON

echo "[e2e] starting sing-box with invalid UUID (should fail)"
"$SING_BOX" run -c "$TMP_DIR/sing-box-bad.json" >"$TMP_DIR/sing-box-bad.log" 2>&1 &
SING_BAD_PID=$!
for i in $(seq 1 40); do
  if (echo >"/dev/tcp/127.0.0.1/$BAD_PORT") >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done

set +e
curl --socks5-hostname "127.0.0.1:$BAD_PORT" -sS --max-time 10 "$TARGET_URL" -o "$TMP_DIR/bad.out" 2>"$TMP_DIR/bad.err"
BAD_STATUS=$?
set -e
if [[ $BAD_STATUS -eq 0 ]]; then
  echo "[e2e] ERROR: invalid UUID request unexpectedly succeeded" >&2
  exit 1
fi
echo "[e2e] invalid UUID request failed as expected (curl exit $BAD_STATUS)"

echo "[e2e] direct VLESS handshake checks"
UUID="$UUID" BAD_UUID="$BAD_UUID" WRANGLER_PORT="$WRANGLER_PORT" WS_PATH="$WS_PATH" \
  node "$ROOT_DIR/test/e2e-handshake.mjs"

echo "[e2e] done"

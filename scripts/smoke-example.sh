#!/usr/bin/env bash
# Runs an example against a packed SDK tarball: install, boot, /health,
# /generate and /stream. Without API keys the LLM examples answer that the key
# is missing, which is enough to show the service works.
#   scripts/smoke-example.sh <examples/NN-name> <path/to/flutchai-flutch-sdk-X.Y.Z.tgz> <graphType> [port]
set -euo pipefail

EXAMPLE="$(cd "$1" && pwd)"
TARBALL="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"
GRAPH_TYPE="$3"
PORT="${4:-3999}"

DIR="$(mktemp -d)"
LOG="$DIR/server.log"
cleanup() {
  # npm start runs tsx, which runs node: stop the whole process group
  if [ -n "${PID:-}" ]; then kill -- "-$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; fi
  rm -rf "$DIR"
}
trap cleanup EXIT

cp -R "$EXAMPLE/." "$DIR/app"
rm -rf "$DIR/app/node_modules"
cd "$DIR/app"
npm pkg set "dependencies.@flutchai/flutch-sdk=file:$TARBALL"
npm install --no-audit --no-fund

if curl -s -o /dev/null "http://localhost:$PORT/"; then
  echo "port $PORT is already taken" >&2
  exit 1
fi

PORT="$PORT" setsid npm start >"$LOG" 2>&1 &
PID=$!

for _ in $(seq 1 60); do
  if curl -sf "http://localhost:$PORT/health" >/dev/null; then break; fi
  if ! kill -0 "$PID" 2>/dev/null; then cat "$LOG"; echo "server exited" >&2; exit 1; fi
  sleep 1
done
curl -sf "http://localhost:$PORT/health" >/dev/null || { cat "$LOG"; echo "no /health" >&2; exit 1; }

BODY='{"requestId":"smoke-1","input":{"messages":[{"role":"user","content":"Hello"}]},"config":{"configurable":{"thread_id":"smoke-thread","graphSettings":{"graphType":"'"$GRAPH_TYPE"'"}}}}'

GENERATE="$(curl -s -w '\n%{http_code}' -X POST "http://localhost:$PORT/generate" -H 'Content-Type: application/json' -d "$BODY")"
STATUS="$(echo "$GENERATE" | tail -n1)"
RESULT="$(echo "$GENERATE" | sed '$d')"
echo "/generate $STATUS $RESULT"
[ "$STATUS" = "201" ] || { cat "$LOG"; exit 1; }
node -e 'const r = JSON.parse(process.argv[1]); if (!r.text) { console.error("empty text"); process.exit(1); }' "$RESULT"

STREAM="$(curl -s -N -X POST "http://localhost:$PORT/stream" -H 'Content-Type: application/json' \
  -d "${BODY/smoke-1/smoke-2}")"
echo "$STREAM" | grep -q '^event: final' || { echo "$STREAM"; cat "$LOG"; echo "no final event" >&2; exit 1; }
echo "/stream ok"

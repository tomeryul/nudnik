#!/bin/sh
# Local dev: API + static web on http://127.0.0.1:8787 (fake AI unless ANTHROPIC_API_KEY is set)
cd "$(dirname "$0")/.."
export NUDNIK_DB_URL="${NUDNIK_DB_URL:-postgres://postgres:postgres@127.0.0.1:5432/nudnik_dev}"
if [ -z "$ANTHROPIC_API_KEY" ]; then
  export NUDNIK_FAKE_AI=1
  export NUDNIK_FAKE_AI_MODULE="$(pwd)/web/parse-heuristic.js"
  export NUDNIK_FAKE_AI_MODULE="file://$NUDNIK_FAKE_AI_MODULE"
fi
exec "${DENO:-deno}" run -A dev/server.ts

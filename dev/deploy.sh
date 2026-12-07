#!/usr/bin/env bash
# Deploys the nudnik Edge Function from this checkout to Supabase, without the Supabase CLI:
# one upload to the Management API, straight from disk. It needs a personal access token
# with Edge Functions "Read and write" (nothing else) in SUPABASE_ACCESS_TOKEN.
#   SUPABASE_ACCESS_TOKEN=sbp_… ./dev/deploy.sh
# verify_jwt stays off: the function checks devices itself (the x-nudnik-key header).
# Migrations are separate: apply any new supabase/migrations/*.sql first (see README).
set -euo pipefail

REF="${SUPABASE_PROJECT_REF:-wvirgnuncvumryhuzhtd}"
SLUG=nudnik
API="https://api.supabase.com/v1/projects/$REF/functions"
DIR="$(cd "$(dirname "$0")/.." && pwd)/supabase/functions/$SLUG"
if [ -z "${SUPABASE_ACCESS_TOKEN:-}" ]; then
  echo "SUPABASE_ACCESS_TOKEN is not set: a Supabase personal access token (Edge Functions: read and write)." >&2
  exit 2
fi

files=()
cd "$DIR"
for f in *.ts deno.json deno.lock; do
  [ -f "$f" ] && files+=(-F "file=@$f;filename=$f")
done
echo "deploying $SLUG to $REF: $(( ${#files[@]} / 2 )) files" >&2

out="$(mktemp)"
trap 'rm -f "$out"' EXIT
code="$(curl -sS -o "$out" -w '%{http_code}' -X POST "$API/deploy?slug=$SLUG" \
  -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" \
  -F "metadata={\"name\":\"$SLUG\",\"entrypoint_path\":\"index.ts\",\"import_map_path\":\"deno.json\",\"verify_jwt\":false};type=application/json" \
  "${files[@]}")"
if [ "$code" -lt 200 ] || [ "$code" -ge 300 ]; then
  echo "deploy failed: HTTP $code" >&2
  cat "$out" >&2; echo >&2
  exit 1
fi

# What is live now: its version, and that it still takes requests without a JWT.
curl -sS "$API/$SLUG" -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" |
  python3 -c 'import json, sys; f = json.load(sys.stdin); print(f"live: {f[\"slug\"]} version {f[\"version\"]}, {f[\"status\"]}, verify_jwt={f[\"verify_jwt\"]}")'

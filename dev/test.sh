#!/bin/sh
# Runs the tests in tests/ against a local dev server with a fake Claude, Telegram and CallMeBot.
#   ./dev/test.sh                          all of them
#   ./dev/test.sh repeat_test share_test   just these
# Needs the local database (see README). Some tests delete the accounts in it.
cd "$(dirname "$0")/.." || exit 1
export NUDNIK_DB_URL="${NUDNIK_DB_URL:-postgres://postgres:postgres@127.0.0.1:5432/nudnik_dev}"
DENO="${DENO:-deno}"
HEALTH=http://127.0.0.1:8787/functions/v1/nudnik/health
LOG="${TMPDIR:-/tmp}/nudnik-test-server.log"

if curl -s "$HEALTH" >/dev/null 2>&1; then
  echo "Something already listens on 8787 (./dev/run.sh?). Stop it first: the tests need their own server." >&2
  exit 1
fi
NUDNIK_ALLOW_ANY_PUSH_ENDPOINT=1 NUDNIK_TELEGRAM_API=http://127.0.0.1:8798 NUDNIK_CALLMEBOT_API=http://127.0.0.1:8797 \
  NUDNIK_PUBLIC_URL=http://127.0.0.1:8787/functions/v1/nudnik ANTHROPIC_API_KEY= DENO="$DENO" ./dev/run.sh >"$LOG" 2>&1 &
server=$!
trap 'kill $server 2>/dev/null' EXIT INT TERM
for _ in $(seq 1 60); do curl -s "$HEALTH" >/dev/null 2>&1 && break; sleep 0.5; done
curl -s "$HEALTH" >/dev/null 2>&1 || { echo "The dev server didn't start; see $LOG" >&2; exit 1; }

names="$*"
[ -z "$names" ] && names=$(ls tests/*_test.ts | xargs -n1 basename | sed 's/\.ts$//')
fail=0
for n in $names; do
  out=$(timeout 300 "$DENO" run -A "tests/$n.ts" 2>&1)
  code=$?
  bad=$(printf "%s\n" "$out" | grep -c "^✘")
  good=$(printf "%s\n" "$out" | grep -c "^✔")
  if [ $code -ne 0 ] || [ "$bad" -gt 0 ]; then
    fail=1
    echo "FAIL $n (exit $code, $good passed, $bad failed)"
    printf "%s\n" "$out" | grep -E "^✘|rror" | head -15
  else
    echo "ok   $n ($good checks)"
  fi
done
exit $fail

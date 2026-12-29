#!/usr/bin/env bash
# PRT-T04-2 re-run: fresh postgres volume, `docker compose up -d --wait postgres`,
# then connect over TCP at once (what a restore step or the gateway does).
# Usage: hc-race.sh <worktree> <label> [rounds]
# Compose project prt1217-t04-hc, loopback port 36450 (T4 range), removed after each round.
set -euo pipefail
WT="${1:?worktree}"
LABEL="${2:?label}"
ROUNDS="${3:-5}"
ENVF=/tmp/prt1217-t04-prod.env
P=prt1217-t04-hc
OVR=()
# HC_RACE_OVERRIDE: extra compose file (e.g. hc-race-cpu.yml, postgres at 0.2 CPU as in the T4 lane).
[[ -z "${HC_RACE_OVERRIDE:-}" ]] || OVR=(-f "$HC_RACE_OVERRIDE")
dc() { docker compose -p "$P" --env-file "$ENVF" -f "$WT/docker-compose.yml" ${OVR[@]+"${OVR[@]}"} "$@"; }
pw="$(sed -n 's/^POSTGRES_PASSWORD=//p' "$ENVF")"
echo "# ${LABEL} (override: ${HC_RACE_OVERRIDE:-none}): $(git -C "$WT" rev-parse --short HEAD) healthcheck: $(dc config 2>/dev/null | sed -n '/^  postgres:/,/^  [a-z]/p' | grep -A3 'healthcheck:' | grep -o 'pg_isready[^"]*' | head -1)"
fail=0
for r in $(seq 1 "$ROUNDS"); do
  dc down -v >/dev/null 2>&1 || true
  dc up -d --wait postgres >/dev/null 2>&1
  t="$(date -u +%T.%3N)"
  if out="$(PGPASSWORD="$pw" psql "postgresql://postgres@127.0.0.1:36450/proctira" -XAtc 'select 1' 2>&1)"; then
    echo "round ${r} ${t}: healthy -> TCP connect OK"
  else
    fail=$((fail + 1))
    echo "round ${r} ${t}: healthy -> TCP connect FAILED: $(echo "$out" | tail -1)"
  fi
done
dc down -v >/dev/null 2>&1 || true
echo "${LABEL}: ${fail} of ${ROUNDS} rounds refused TCP right after compose reported healthy"

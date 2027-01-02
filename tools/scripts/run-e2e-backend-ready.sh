#!/usr/bin/env bash
# G-401 — Backend-ready Playwright harness (local + CI).
#
# Spins api-gateway (and relies on Playwright webServer for @proctira/web unless
# PLAYWRIGHT_BASE_URL is already set), exports E2E_BACKEND_READY=1, and runs a
# SMALL write-smoke subset. Does not require live IdP / Keycloak secrets: live
# write specs that use HS256 cookies (JWT_SECRET) can run against the in-process
# gateway. Specs that call loginAsTenantAdmin still need seeded admin users.
#
# Usage:
#   DATABASE_URL=postgresql://... bash tools/scripts/run-e2e-backend-ready.sh
#   bash tools/scripts/run-e2e-backend-ready.sh --skip-stack   # docs/skip summary only
#   E2E_ALLOW_SKIP=1 bash tools/scripts/run-e2e-backend-ready.sh    # local: skip summary if no DB
#
# Environment (required for a real live pass):
#   DATABASE_URL     Postgres (after prisma migrate deploy + apply-sql.sh)
#   REDIS_URL        Optional; idempotency falls back when unset
#   JWT_SECRET       Must match createSignedJwt (default: gateway dev secret)
#   E2E_GATEWAY_URL  Default http://127.0.0.1:3000
#   PLAYWRIGHT_BASE_URL  Optional; when unset Playwright starts web on :3001
#
# Optional:
#   E2E_SPECS        Space-separated spec paths relative to apps/web
#                    (default: health write smoke + health/scholarships a11y smoke)
#   E2E_ALLOW_SKIP   PRC-L389: the harness is fail-closed by default — a missing
#                    DATABASE_URL, missing psql or unhealthy gateway exits 1.
#                    Set E2E_ALLOW_SKIP=1 (local scaffolding only) to print the
#                    skip summary and exit 0 instead.
#   E2E_REQUIRE_LIVE If 1, always fail closed (overrides E2E_ALLOW_SKIP)
#   E2E_GATEWAY_HOST Bind address for the harness gateway (default 127.0.0.1)
#   E2E_SKIP_STACK   If 1 (or --skip-stack), print skip summary and exit 0
#   FEES_STAFF_SANDBOX_PAYMENTS  Default true: the E2E web server accepts
#                    sandbox fee payments (parent fees Pay form, PRC-M484).
#                    Set to false to test the fail-closed path.
#   WEB_DEMO_SURFACES  Default true: the E2E web server shows the demo /
#                    placeholder screens (data-warehouse field mapping, GIS
#                    map) that are hidden by default (PRC-L038, PRC-L424), so
#                    the specs that cover them keep running.
#   PLAYWRIGHT_SHARD Optional i/n (for example 2/4). Passed as --shard so CI
#                    can split the same spec list. Every shard still receives
#                    the full E2E_SPECS list; Playwright selects the slice.
#   E2E_WEB_MAX_OLD_SPACE_MB  Optional V8 heap limit (MB) for the Playwright run
#                    and the `next dev` server it starts (--max-old-space-size).
#                    Unset keeps Next's default of half of RAM.
#   E2E_PLAYWRIGHT_JSON_REPORT  Playwright JSON report path (default
#                    apps/web/test-results/e2e-backend-ready-report.json). After
#                    Playwright, assert-playwright-skips.mjs fails the run on a
#                    missing report or any skip not on
#                    tools/scripts/e2e-backend-ready-skip-allowlist.json (UAT-ENV-007).
#                    Shard mode with PLAYWRIGHT_SHARD, merged mode without.
#   E2E_PW_PROJECTS  Space-separated Playwright projects (PRT-T08-4). Default
#                    chromium, or "chromium firefox webkit" when
#                    PLAYWRIGHT_ALL_BROWSERS is set (playwright.config.ts only
#                    defines firefox and webkit then). CI sets neither.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

SKIP_STACK=0
for arg in "$@"; do
  case "$arg" in
    --skip-stack) SKIP_STACK=1 ;;
    --help|-h)
      sed -n '2,46p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

if [[ "${E2E_SKIP_STACK:-0}" == "1" ]]; then
  SKIP_STACK=1
fi

# PRC-L389: live is required unless the caller explicitly allows a skip.
LIVE_REQUIRED=1
if [[ "${E2E_ALLOW_SKIP:-0}" == "1" && "${E2E_REQUIRE_LIVE:-0}" != "1" ]]; then
  LIVE_REQUIRED=0
fi

JWT_SECRET="${JWT_SECRET:-dev-secret-change-in-production}"
GATEWAY_URL="${E2E_GATEWAY_URL:-http://127.0.0.1:3000}"
# Extract port from URL (default 3000); avoid python dependency on runners.
GATEWAY_PORT="$(printf '%s' "$GATEWAY_URL" | sed -n 's/.*:\([0-9][0-9]*\)$/\1/p')"
GATEWAY_PORT="${GATEWAY_PORT:-3000}"
WEB_PORT="${PORT:-3001}"
export JWT_SECRET
# Opt-in only: CI keeps the real password login for loginAsTenantAdmin; hosts
# without seeded password users set E2E_HS256_SESSION=1 to use the HS256 cookie.
export E2E_HS256_SESSION="${E2E_HS256_SESSION:-}"
export E2E_BACKEND_READY=1
# PRC-M484: sandbox payments are allowed only on an explicitly flagged
# non-production deployment. The harness web server is `next dev` (NODE_ENV
# development) and isSandboxPaymentEnabled() still refuses under
# NODE_ENV=production. Needed so /parent/fees saves through its Pay form.
export FEES_STAFF_SANDBOX_PAYMENTS="${FEES_STAFF_SANDBOX_PAYMENTS:-true}"
# PRC-L038 / PRC-L424: demo surfaces are off unless WEB_DEMO_SURFACES=true.
export WEB_DEMO_SURFACES="${WEB_DEMO_SURFACES:-true}"
export E2E_GATEWAY_URL="$GATEWAY_URL"
export NEXT_PUBLIC_GATEWAY_URL="${NEXT_PUBLIC_GATEWAY_URL:-$GATEWAY_URL}"
export GATEWAY_URL="${GATEWAY_URL}"
export CI="${CI:-}"

SPECS="${E2E_SPECS:-e2e/17b-health-counselling-write-smoke.spec.ts e2e/17c-module-a11y-smoke.spec.ts e2e/22-parent-portal-smoke.spec.ts}"

PW_SHARD="${PLAYWRIGHT_SHARD:-}"
if [[ -n "$PW_SHARD" && ! "$PW_SHARD" =~ ^[1-9][0-9]*/[1-9][0-9]*$ ]]; then
  echo "error: PLAYWRIGHT_SHARD must look like 1/4, got: ${PW_SHARD}" >&2
  exit 2
fi

WEB_MAX_OLD_SPACE_MB="${E2E_WEB_MAX_OLD_SPACE_MB:-}"
if [[ -n "$WEB_MAX_OLD_SPACE_MB" && ! "$WEB_MAX_OLD_SPACE_MB" =~ ^[1-9][0-9]*$ ]]; then
  echo "error: E2E_WEB_MAX_OLD_SPACE_MB must be a whole number of MB, got: ${WEB_MAX_OLD_SPACE_MB}" >&2
  exit 2
fi

print_skip_summary() {
  local reason="$1"
  cat <<EOF

======== G-401 E2E backend-ready — SKIP SUMMARY ========
Reason: ${reason}

What this job / script always expects before a live pass:
  1. Postgres up + DATABASE_URL
  2. pnpm --filter @proctira/database run prisma:migrate:deploy
  3. bash tools/scripts/apply-sql.sh
  4. Redis optional (REDIS_URL) for idempotency
  5. api-gateway on :3000 with JWT_SECRET aligned to Playwright helpers
  6. web on :3001 (or PLAYWRIGHT_BASE_URL)

What still needs seeds / secrets for FULL write journeys:
  - Seeded tenant admins (admin@tenant-a.test) for loginAsTenantAdmin specs
    (10-scholarships, 11-health full journeys, etc.)
  - Full authenticated axe matrix (a11y-axe.spec.ts) is HS256-unblocked (G-402)
    but the default harness runs the smaller 17c health/scholarships a11y smoke
  - Live IdP / Keycloak credentials are NOT required for HS256 cookie smokes

Workflow: .github/workflows/e2e-backend-ready.yml
Harness:  tools/scripts/run-e2e-backend-ready.sh
========================================================

EOF
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    {
      echo "## G-401 E2E backend-ready — skip summary"
      echo ""
      echo "**Reason:** ${reason}"
      echo ""
      echo "See \`tools/scripts/run-e2e-backend-ready.sh\` header for required env."
    } >>"$GITHUB_STEP_SUMMARY"
  fi
}

if [[ "$SKIP_STACK" -eq 1 ]]; then
  print_skip_summary "E2E_SKIP_STACK / --skip-stack set (scaffolding mode; migrate/SQL may still have run in CI)"
  exit 0
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
  if [[ "$LIVE_REQUIRED" == "1" ]]; then
    echo "error: DATABASE_URL is required (set E2E_ALLOW_SKIP=1 to skip locally)" >&2
    exit 1
  fi
  print_skip_summary "DATABASE_URL unset — cannot start Postgres-backed gateway write path"
  exit 0
fi

# G-706: the live smokes mint cookies for fixed tenant ids; with strict tenant
# FKs (APPLY_STRICT_FKS=1) and FORCE RLS on `tenants` those rows must exist.
if [[ "${E2E_SKIP_TENANT_SEED:-0}" != "1" ]]; then
  if command -v psql >/dev/null 2>&1; then
    echo "==> Seeding E2E tenant fixtures (tools/e2e/seed-e2e-tenants.sql)"
    psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -f "$ROOT/tools/e2e/seed-e2e-tenants.sql"
  else
    echo "warn: psql not on PATH — skipping E2E tenant seed (set E2E_SKIP_TENANT_SEED=1 to silence)" >&2
    if [[ "$LIVE_REQUIRED" == "1" ]]; then
      echo "error: live E2E needs psql to seed tenant fixtures" >&2
      exit 1
    fi
  fi
fi

# Institutions detail / profile live specs (16d, 16f) need the Sunrise Mayur
# Vihar directory (named classes, KPIs, schedule). apply-sql.sh does not load
# db/seeds/*.sql — apply 006 here with the migrator URL when present so RLS
# and owner privileges match CI's schema apply step.
#
# PRC-L461 / DR4-3: the demo seed is a privileged, destructive-ish fixture load
# that must never run by accident. It is now guarded by the GUC
# proctira.allow_demo_seed (the seed raises unless it is 'on') and this harness
# resolves a strict precedence before invoking psql:
#   1. E2E_SKIP_SUNRISE_SEED=1   -> skip the seed entirely (no psql).
#   2. else ALLOW_SUNRISE_DEMO_SEED=1 -> run the seed with the GUC bound via
#      PGOPTIONS so the seed's allow_demo_seed guard is satisfied.
#   3. else                      -> fail closed, naming BOTH env vars, so a
#      caller must consciously pick skip or opt-in. This stops an un-guarded
#      demo seed from silently loading on a real environment.
if [[ "${E2E_SKIP_SUNRISE_SEED:-0}" == "1" ]]; then
  echo "==> E2E_SKIP_SUNRISE_SEED=1 — skipping Sunrise demo seed"
elif [[ "${ALLOW_SUNRISE_DEMO_SEED:-0}" == "1" ]]; then
  if command -v psql >/dev/null 2>&1; then
    SUNRISE_SEED_URL="${MIGRATOR_DATABASE_URL:-$DATABASE_URL}"
    echo "==> Seeding Sunrise demo (db/seeds/006_sunrise_public_school_demo.sql, proctira.allow_demo_seed=on)"
    # PGOPTIONS binds the allow_demo_seed GUC for the whole psql connection so
    # the seed's in-file guard passes; the GUC is never persisted server-side.
    PGOPTIONS="-c proctira.allow_demo_seed=on" \
      psql "$SUNRISE_SEED_URL" -v ON_ERROR_STOP=1 -q -f "$ROOT/db/seeds/006_sunrise_public_school_demo.sql"
  else
    echo "warn: psql not on PATH — skipping Sunrise demo seed (set E2E_SKIP_SUNRISE_SEED=1 to silence)" >&2
    if [[ "$LIVE_REQUIRED" == "1" ]]; then
      echo "error: live E2E needs psql to seed Sunrise demo fixtures" >&2
      exit 1
    fi
  fi
else
  echo "error: Sunrise demo seed requires an explicit decision (PRC-L461/DR4-3):" >&2
  echo "       set E2E_SKIP_SUNRISE_SEED=1 to skip it, or" >&2
  echo "       set ALLOW_SUNRISE_DEMO_SEED=1 to load it with proctira.allow_demo_seed=on." >&2
  exit 1
fi

# A stale gateway on the port would make the health check pass against code
# that is not the checkout under test — refuse rather than report a false pass.
if curl -fsS --max-time 2 "${GATEWAY_URL}/health" >/dev/null 2>&1; then
  echo "error: something is already listening at ${GATEWAY_URL} — stop it before running the harness" >&2
  echo "       (pnpm wrappers can outlive their parent; try: pkill -f 'tsx src/server.ts')" >&2
  exit 1
fi

GATEWAY_PID=""
cleanup() {
  if [[ -n "$GATEWAY_PID" ]] && kill -0 "$GATEWAY_PID" 2>/dev/null; then
    echo "==> Stopping api-gateway (pgid $GATEWAY_PID)"
    # setsid made the gateway its own process group: signal the whole group so
    # the pnpm wrapper AND the node child go away together.
    kill -- "-$GATEWAY_PID" 2>/dev/null || kill "$GATEWAY_PID" 2>/dev/null || true
    for _ in $(seq 1 20); do
      kill -0 "$GATEWAY_PID" 2>/dev/null || break
      sleep 0.5
    done
    kill -9 -- "-$GATEWAY_PID" 2>/dev/null || true
    wait "$GATEWAY_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

# The package start contract executes dist/server.js. Build on every harness
# run so CI and local gates never start a missing or stale runtime artifact.
echo "==> Building api-gateway runtime bundle"
pnpm --filter @proctira/api-gateway build

# Every spec shares one JWT subject per tenant, and the rate limiter buckets by
# tenant:sub (not IP). With the default 100 req/min the Next.js server-side
# fan-out (page + chain verify + retention + ...) trips RATE_LIMIT_EXCEEDED
# mid-run, so raise the anonymous-tier fallback for the harness only.
echo "==> Starting api-gateway (PORT=${GATEWAY_PORT}, JWT_SECRET set)"
PORT="$GATEWAY_PORT" \
HOST="${E2E_GATEWAY_HOST:-127.0.0.1}" \
NODE_ENV=development \
SEED_DEMO_DATA="${SEED_DEMO_DATA:-1}" \
DATABASE_URL="$DATABASE_URL" \
REDIS_URL="${REDIS_URL:-}" \
JWT_SECRET="$JWT_SECRET" \
CORS_ORIGINS="http://localhost:${WEB_PORT},http://127.0.0.1:${WEB_PORT}" \
RATE_LIMIT_MAX_REQUESTS="${RATE_LIMIT_MAX_REQUESTS:-10000}" \
setsid pnpm --filter @proctira/api-gateway start >"$ROOT/.e2e-gateway.log" 2>&1 &
GATEWAY_PID=$!

echo "==> Waiting for gateway health at ${GATEWAY_URL}/health"
READY=0
for _ in $(seq 1 60); do
  if curl -fsS "${GATEWAY_URL}/health" >/dev/null 2>&1; then
    READY=1
    break
  fi
  if ! kill -0 "$GATEWAY_PID" 2>/dev/null; then
    echo "error: api-gateway exited early; last log lines:" >&2
    tail -n 80 "$ROOT/.e2e-gateway.log" >&2 || true
    break
  fi
  sleep 2
done

if [[ "$READY" -ne 1 ]]; then
  tail -n 80 "$ROOT/.e2e-gateway.log" >&2 || true
  if [[ "$LIVE_REQUIRED" == "1" ]]; then
    echo "error: gateway health check failed (set E2E_ALLOW_SKIP=1 to skip locally)" >&2
    exit 1
  fi
  print_skip_summary "api-gateway did not become healthy at ${GATEWAY_URL}/health (see .e2e-gateway.log)"
  exit 0
fi

echo "==> Gateway ready. Running Playwright subset: ${SPECS}"
# Playwright starts @proctira/web via webServer unless PLAYWRIGHT_BASE_URL is set.
# Chromium-only project keeps CI install light.
#
# continue-on-error: false equivalent — propagate Playwright exit code.
set +e
PW_WORKERS="${PLAYWRIGHT_WORKERS:-2}"
PW_GREP="${PLAYWRIGHT_GREP:-}"
PW_GREP_ARGS=()
if [[ -n "$PW_GREP" ]]; then
  PW_GREP_ARGS=(--grep "$PW_GREP")
fi
PW_SHARD_ARGS=()
if [[ -n "$PW_SHARD" ]]; then
  PW_SHARD_ARGS=(--shard="$PW_SHARD")
fi
# PRT-T08-4 projects: was a fixed --project=chromium, so PLAYWRIGHT_ALL_BROWSERS=1
# still ran Chromium only.
PW_PROJECTS_DEFAULT=chromium
if [[ -n "${PLAYWRIGHT_ALL_BROWSERS:-}" ]]; then
  PW_PROJECTS_DEFAULT="chromium firefox webkit"
fi
PW_PROJECT_ARGS=()
for project in ${E2E_PW_PROJECTS:-$PW_PROJECTS_DEFAULT}; do
  PW_PROJECT_ARGS+=(--project="$project")
done
# PRT-T08-4 end
# UAT-ENV-007: playwright.config.ts adds the JSON reporter when this is set.
# Remove a stale report first so a run that writes none fails the skip gate.
PW_JSON_REPORT="${E2E_PLAYWRIGHT_JSON_REPORT:-$ROOT/apps/web/test-results/e2e-backend-ready-report.json}"
rm -f "$PW_JSON_REPORT"
# `next dev` (Next.js 15.5) exits and restarts after any request that leaves used V8 heap
# above 80% of the heap limit (next/dist/server/lib/start-server.js). Without
# --max-old-space-size, next dev sets the limit to half of RAM, 8 GB on a 16 GB runner.
# Its heap grows with every compiled route, so the restart fired mid-shard and in-flight
# tests got ERR_CONNECTION_REFUSED or a cold recompile past the 90 s timeout (nightly
# 45196358759: 34:273, 93:214). E2E_WEB_MAX_OLD_SPACE_MB raises the limit for the
# Playwright command only; Playwright passes NODE_OPTIONS on to the webServer command.
PW_NODE_OPTIONS="${NODE_OPTIONS:-}"
if [[ -n "$WEB_MAX_OLD_SPACE_MB" ]]; then
  PW_NODE_OPTIONS="${PW_NODE_OPTIONS:+$PW_NODE_OPTIONS }--max-old-space-size=${WEB_MAX_OLD_SPACE_MB}"
  echo "==> Web server heap limit: --max-old-space-size=${WEB_MAX_OLD_SPACE_MB}"
fi
# shellcheck disable=SC2086
NODE_OPTIONS="$PW_NODE_OPTIONS" \
PLAYWRIGHT_JSON_OUTPUT_FILE="$PW_JSON_REPORT" \
  pnpm --filter @proctira/web exec playwright test ${SPECS} "${PW_PROJECT_ARGS[@]}" --workers="${PW_WORKERS}" "${PW_SHARD_ARGS[@]}" "${PW_GREP_ARGS[@]}"
PW_EXIT=$?
# An unsharded run holds every selected test, so use merged mode: it also fails
# when an allowlisted test is missing although its spec file ran (rename).
SKIP_GATE_MODE=shard
if [[ -z "$PW_SHARD" ]]; then
  SKIP_GATE_MODE=merged
fi
echo "==> Skip gate (UAT-ENV-007, mode ${SKIP_GATE_MODE}): ${PW_JSON_REPORT}"
node "$ROOT/tools/scripts/assert-playwright-skips.mjs" --mode "$SKIP_GATE_MODE" --report "$PW_JSON_REPORT"
SKIP_GATE_EXIT=$?
set -e

if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  {
    echo "## G-401 E2E backend-ready"
    echo ""
    echo "- Gateway: \`${GATEWAY_URL}\` (healthy)"
    echo "- Specs: \`${SPECS}\`"
    echo "- Shard: \`${PW_SHARD:-all}\`"
    echo "- Exit: \`${PW_EXIT}\`"
    echo "- Skip gate (UAT-ENV-007) exit: \`${SKIP_GATE_EXIT}\`"
    echo "- E2E_BACKEND_READY=1"
  } >>"$GITHUB_STEP_SUMMARY"
fi

if [[ "$PW_EXIT" -ne 0 ]]; then
  exit "$PW_EXIT"
fi
if [[ "$SKIP_GATE_EXIT" -ne 0 ]]; then
  echo "error: skip gate failed (UAT-ENV-007); see the [UAT-ENV-007] lines above" >&2
  exit 1
fi
exit 0

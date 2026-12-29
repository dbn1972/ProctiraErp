#!/usr/bin/env bash
# =============================================================================
# T2 prod-like install: lane copy of tools/scripts/prod-rehearsal/lib.sh with the
# prt1217 names (plan §1/§4). Every name is pinned; no override.
#   compose project   prt1217-t02 (datastores only; joins external prt1217-net)
#   kind cluster      prt1217 (context kind-prt1217, kubeconfig T/plan/kubeconfig)
#   namespaces        prt1217-t02 (apps), prt1217-t02-mon (monitoring)
#   releases          prt1217-t02-api-gateway, prt1217-t02-web, prt1217-t02-platform
#   host ports        127.0.0.1:36301/36302 (NodePorts 30301/30302), 36306-36308 (mon),
#                     36350-36356 (compose datastores)
# =============================================================================
set -euo pipefail

readonly T=/home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-prod-readiness-tests-2026-12-17
readonly LANE="${T}/t02-prodlike-install"
readonly WT_N=/home/ec2-user/ProctiraErp/.agents/worktrees/prt1217-t02-run
readonly WT_N1=/home/ec2-user/ProctiraErp/.agents/worktrees/prt1217-t02-n1
readonly N_SHA=77728d4b03233d0dee3072b5d53611cd418241dc
readonly N1_SHA=f0afbdaa3960145d357ec741c61f75992f29ac4c
readonly N_TAG=n-77728d4b0323
readonly N1_TAG=n1-f0afbdaa3960
readonly PR_PROJECT=prt1217-t02
readonly PR_CLUSTER=prt1217
readonly PR_CONTEXT=kind-prt1217
readonly PR_NAMESPACE=prt1217-t02
readonly PR_MON_NAMESPACE=prt1217-t02-mon
readonly PR_NET=prt1217-net
readonly PR_PG_PORT=36350
readonly PR_KC_PORT=36356
readonly PR_MINIO_PORT=36354
readonly PR_RMQ_MGMT_PORT=36353
readonly PR_GATEWAY_PORT=36301
readonly PR_WEB_PORT=36302
readonly PR_GATEWAY_NODEPORT=30301
readonly PR_WEB_NODEPORT=30302
readonly PR_INGRESS_HTTP=36303
readonly PR_INGRESS_HTTPS=36304
readonly LANE_DOMAIN=prt1217-t02.test
readonly API_HOST="api.${LANE_DOMAIN}"
readonly WEB_HOST="app.${LANE_DOMAIN}"
readonly STORE_NAME=prt1217-fake-store
readonly T02_SHARED_KEY=prt1217/t02/production/shared
readonly T02_PLATFORM_KEY=prt1217/t02/production/platform
readonly WORKERS=prt1217-worker,prt1217-worker2,prt1217-worker3
# Protected containers (brief + plan): never stop, exec into, or redeploy them.
readonly PR_PROTECTED_RE='^(proctira-staging-.*|proctira-erp-.*-1|serviceformai-.*|lanea-pg-43848|pc-back2-rmq|proctira-uatenv-.*|proctira-aitest-.*|proctira-prodrehearsal-.*)$'

export PATH="${T}/bin:${PATH}"
export KUBECONFIG="${T}/plan/kubeconfig"
SECRETS_DIR="${LANE}/secrets"
LOGS="${LANE}/logs"
EVID="${LANE}/evidence"
mkdir -p "$LOGS" "$EVID"

pr_log() { printf '[t02 %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
pr_die() {
  pr_log "FATAL: $*"
  exit 1
}
pr_is_protected() { [[ "${1:-}" =~ $PR_PROTECTED_RE ]]; }
pr_assert_target_container() {
  local name="${1:-}"
  pr_is_protected "$name" && pr_die "refusing protected container '${name}'"
  [[ "$name" == "${PR_PROJECT}"-* ]] || pr_die "refusing container '${name}' (not ${PR_PROJECT}-*)"
}
# Guard: server guard + disk floor; waits instead of skipping.
pr_guard() {
  local tries="${PR_GUARD_TRIES:-18}" i avail
  for ((i = 1; i <= tries; i++)); do
    avail="$(df --output=avail -BG / | tail -n 1 | tr -dc '0-9')"
    if ! ~/bin/server-guard.sh </dev/null >/dev/null 2>&1; then
      pr_log "server guard blocked (attempt ${i}/${tries}); waiting ${PR_GUARD_SLEEP:-300}s"
    elif ((avail < ${MIN_FREE_GB:-20})); then
      pr_log "only ${avail} GB free (< ${MIN_FREE_GB:-20}); waiting"
    else
      return 0
    fi
    sleep "${PR_GUARD_SLEEP:-300}"
  done
  pr_die "server guard / disk floor still failing after ${tries} attempts"
}
# docker compose pinned to prt1217-t02: root + production + rehearsal + lane overlay.
pr_compose() {
  local wt="${COMPOSE_WT:-$WT_N}"
  [[ -f "${SECRETS_DIR}/compose.env" ]] || pr_die "missing compose.env"
  timeout "${COMPOSE_TIMEOUT:-900}" docker compose -p "$PR_PROJECT" --project-directory "$wt" \
    -f "${wt}/docker-compose.yml" \
    -f "${wt}/infrastructure/docker/docker-compose.production.yml" \
    -f "${wt}/infrastructure/prod-rehearsal/docker-compose.prodrehearsal.yml" \
    -f "${LANE}/tooling/t02-stack.compose.yml" \
    --env-file "${SECRETS_DIR}/compose.env" "$@"
}
pr_kubectl() { timeout "${KUBECTL_TIMEOUT:-900}" kubectl --context "$PR_CONTEXT" "$@"; }
pr_secret() {
  local file="${SECRETS_DIR}/${1:?file}" key="${2:?key}"
  [[ -f "$file" ]] || pr_die "missing ${file}"
  grep -E "^${key}=" "$file" | head -n 1 | cut -d= -f2-
}
pr_record() {
  printf '%s\n' "$2" >"${EVID}/$1.json"
  pr_log "recorded evidence/$1.json"
}
pr_now_ms() { date +%s%3N; }
pr_utc() { date -u +%Y-%m-%dT%H:%M:%S.%3NZ; }
pr_wait_http() {
  local url="${1:?url}" timeout="${2:-120}" start
  start="$(date +%s)"
  until curl -fsS -o /dev/null --max-time 5 "$url"; do
    (($(date +%s) - start < timeout)) || return 1
    sleep 2
  done
}

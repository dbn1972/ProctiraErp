#!/usr/bin/env bash
# =============================================================================
# Production release rehearsal — shared guards and helpers (Track 5).
# Sourced by every tools/scripts/prod-rehearsal/*.sh script.
#
# Isolation (fixed; no override):
#   compose project   proctira-prodrehearsal
#   kind cluster      proctira-prodrehearsal (node proctira-prodrehearsal-control-plane)
#   host ports        127.0.0.1:35500-35699 (35650-35689 belong to PR (d) e2e)
#   namespace         proctira-production
# Refuses any target container that matches the protected list, and runs
# ~/bin/server-guard.sh </dev/null before heavy phases.
#
# Env:
#   REHEARSAL_DIR   evidence + secrets directory, kept outside any git tree
#                   (default ${XDG_STATE_HOME:-~/.local/state}/proctira-prodrehearsal;
#                   point it at a task folder to keep the evidence there)
#   WT_ROOT         where images.sh adds the detached N-1 / N worktrees
#                   (default ${REHEARSAL_DIR}/worktrees)
#   REPO_ROOT       worktree to run from (default: this script's repo root)
#   SERVER_GUARD    guard command (default ~/bin/server-guard.sh)
#   MIN_FREE_GB     disk floor for heavy phases (default 25)
# =============================================================================
set -euo pipefail

readonly PR_PROJECT=proctira-prodrehearsal
readonly PR_CLUSTER=proctira-prodrehearsal
readonly PR_NODE="${PR_CLUSTER}-control-plane"
readonly PR_NAMESPACE=proctira-production
readonly PR_PORT_MIN=35500
readonly PR_PORT_MAX=35699
readonly PR_PG_PORT=35500
readonly PR_GATEWAY_PORT=35600
readonly PR_WEB_PORT=35601
readonly PR_KIND_API_PORT=35690
readonly PR_GATEWAY_NODEPORT=30600
readonly PR_WEB_NODEPORT=30601
# Protected containers (BRIEF): never stop, exec into, or redeploy them.
readonly PR_PROTECTED_RE='^(proctira-staging-.*|proctira-erp-.*-1|serviceformai-.*|lanea-pg-43848|pc-back2-rmq|proctira-uatenv-.*|proctira-aitest-.*)$'

PR_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="${REPO_ROOT:-$(cd "${PR_LIB_DIR}/../../.." && pwd)}"
REHEARSAL_DIR="${REHEARSAL_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/proctira-prodrehearsal}"
WT_ROOT="${WT_ROOT:-${REHEARSAL_DIR}/worktrees}"
SECRETS_DIR="${REHEARSAL_DIR}/secrets"
SERVER_GUARD="${SERVER_GUARD:-$HOME/bin/server-guard.sh}"
MIN_FREE_GB="${MIN_FREE_GB:-25}"

pr_log() { printf '[prodrehearsal %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
pr_die() {
  pr_log "FATAL: $*"
  exit 1
}

# Refuse a compose project / kind cluster name other than the pinned one.
pr_assert_project() {
  [[ "${1:-}" == "$PR_PROJECT" ]] || pr_die "refusing compose project '${1:-}' (only ${PR_PROJECT})"
}
pr_assert_cluster() {
  [[ "${1:-}" == "$PR_CLUSTER" ]] || pr_die "refusing kind cluster '${1:-}' (only ${PR_CLUSTER})"
}

# True (0) when a container name is on the protected list.
pr_is_protected() {
  [[ "${1:-}" =~ $PR_PROTECTED_RE ]]
}

# Every container this rehearsal may touch must carry the project prefix and
# must not match the protected list.
pr_assert_target_container() {
  local name="${1:-}"
  pr_is_protected "$name" && pr_die "refusing protected container '${name}'"
  [[ "$name" == "${PR_PROJECT}"-* ]] || pr_die "refusing container '${name}' (not ${PR_PROJECT}-*)"
}

# Host ports must stay in the rehearsal block on loopback.
pr_assert_port() {
  local port="${1:-}"
  [[ "$port" =~ ^[0-9]+$ ]] || pr_die "invalid port '${port}'"
  ((port >= PR_PORT_MIN && port <= PR_PORT_MAX)) || pr_die "port ${port} outside ${PR_PORT_MIN}-${PR_PORT_MAX}"
  ((port < 35650 || port > 35689)) || pr_die "port ${port} belongs to PR (d) local e2e (35650-35689)"
}

# Heavy-phase gate: server guard + disk floor. Waits (10 min) instead of skipping.
pr_guard() {
  local tries="${PR_GUARD_TRIES:-12}" i avail
  for ((i = 1; i <= tries; i++)); do
    avail="$(df --output=avail -BG / | tail -n 1 | tr -dc '0-9')"
    if [[ -x "$SERVER_GUARD" ]] && ! "$SERVER_GUARD" </dev/null >/dev/null 2>&1; then
      pr_log "server guard blocked (attempt ${i}/${tries}); waiting 600s"
    elif ((avail < MIN_FREE_GB)); then
      pr_log "only ${avail} GB free on / (< ${MIN_FREE_GB}); waiting 600s"
    else
      return 0
    fi
    sleep "${PR_GUARD_SLEEP:-600}"
  done
  pr_die "server guard / disk floor still failing after ${tries} attempts"
}

# docker compose pinned to the rehearsal project and its three files.
pr_compose() {
  pr_assert_project "$PR_PROJECT"
  [[ -f "${SECRETS_DIR}/compose.env" ]] || pr_die "missing ${SECRETS_DIR}/compose.env (run secrets.sh)"
  docker compose -p "$PR_PROJECT" --project-directory "$REPO_ROOT" \
    -f "${REPO_ROOT}/docker-compose.yml" \
    -f "${REPO_ROOT}/infrastructure/docker/docker-compose.production.yml" \
    -f "${REPO_ROOT}/infrastructure/prod-rehearsal/docker-compose.prodrehearsal.yml" \
    --env-file "${SECRETS_DIR}/compose.env" "$@"
}

# kubectl / kind pinned to the rehearsal cluster context.
pr_kubectl() { kubectl --context "kind-${PR_CLUSTER}" "$@"; }
pr_kind() { kind "$@"; }

# Read one KEY=VALUE from a secrets env file without echoing it.
pr_secret() {
  local file="${SECRETS_DIR}/${1:?file}" key="${2:?key}"
  [[ -f "$file" ]] || pr_die "missing ${file}"
  grep -E "^${key}=" "$file" | head -n 1 | cut -d= -f2-
}

# Phase evidence: <REHEARSAL_DIR>/<phase>.json (merge-safe, written via node).
pr_record() {
  local phase="${1:?phase}" json="${2:?json}"
  mkdir -p "$REHEARSAL_DIR"
  printf '%s\n' "$json" >"${REHEARSAL_DIR}/${phase}.json"
  pr_log "recorded ${REHEARSAL_DIR}/${phase}.json"
}

pr_now_ms() { date +%s%3N; }
pr_utc() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# Wait for a URL to answer 200 (curl), up to $2 seconds.
pr_wait_http() {
  local url="${1:?url}" timeout="${2:-120}" start
  start="$(date +%s)"
  until curl -fsS -o /dev/null --max-time 5 "$url"; do
    (($(date +%s) - start < timeout)) || return 1
    sleep 2
  done
}

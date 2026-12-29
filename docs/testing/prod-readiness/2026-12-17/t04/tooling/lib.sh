#!/usr/bin/env bash
# T4 disaster-recovery lane helpers (prt1217, wf_651283c316c797a3).
# Pins every name this lane may touch (plan.md §1/§4): compose project prt1217-t04,
# namespace prt1217-t04, release prt1217-t04-api-gateway, kube context kind-prt1217,
# ports 36450-36453 and NodePort 30305 -> 127.0.0.1:36305.
set -euo pipefail

T=/home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-prod-readiness-tests-2026-12-17
L="$T/t04-disaster-recovery"
WT=/home/ec2-user/ProctiraErp/.agents/worktrees/prt1217-t04-run
SECRETS="$L/secrets"
EV="$L/evidence"
TOOL="$L/tooling"
export PATH="$T/bin:$PATH"
export KUBECONFIG="$T/plan/kubeconfig"

T4_PROJECT=prt1217-t04
T4_NS=prt1217-t04
T4_RELEASE=prt1217-t04-api-gateway
T4_CTX=kind-prt1217
T4_STORE=prt1217-t04-fake-store
T4_PG_PORT=36450
T4_PG_RESTORE_PORT=36451
T4_MINIO_PORT=36452
T4_GW_PORT=36305
T4_GW_NODEPORT=30305
T4_BUCKET=prt1217-t04-offsite
DR_IMAGE=prt1217/dr-tools:n-77728d4b0323
GW_IMAGE_REPO=prt1217/api-gateway
GW_TAG=n-77728d4b0323
PROTECTED_RE='^(proctira-staging-.*|proctira-erp-.*-1|serviceformai-.*|lanea-pg-43848|pc-back2-rmq|proctira-aitest-.*|proctira-prodrehearsal-.*|proctira-uatenv-.*)$'

log() { printf '[t04 %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
die() {
  log "FATAL: $*"
  exit 1
}
now_ms() { date +%s%3N; }
utc() { date -u +%Y-%m-%dT%H:%M:%S.%3NZ; }

# Guard before heavy commands; back off (wait and retry) while it fails.
guard() {
  local i
  for ((i = 1; i <= ${GUARD_TRIES:-30}; i++)); do
    if ~/bin/server-guard.sh </dev/null >/dev/null 2>&1; then return 0; fi
    log "server guard failed (attempt $i); waiting 60s"
    sleep 60
  done
  die "server guard still failing"
}

assert_container() {
  local n="${1:-}"
  [[ "$n" =~ $PROTECTED_RE ]] && die "refusing protected container $n"
  [[ "$n" == prt1217-t04-* || "$n" == prt1217-worker* ]] || die "refusing container $n (not prt1217-t04-*)"
}

# docker compose pinned to prt1217-t04 (never without -p: root compose is name: proctira-erp).
t4_compose() {
  [[ -f "$SECRETS/compose.env" ]] || die "missing $SECRETS/compose.env"
  T4_WT="$WT" docker compose -p "$T4_PROJECT" --project-directory "$TOOL" \
    -f "$TOOL/compose-t04.yml" \
    --env-file "$SECRETS/compose.env" "$@"
}

t4_kubectl() { kubectl --context "$T4_CTX" "$@"; }
t4_kns() { kubectl --context "$T4_CTX" -n "$T4_NS" "$@"; }

secret() {
  local f="$SECRETS/${1:?file}" k="${2:?key}"
  grep -E "^${k}=" "$f" | head -n 1 | cut -d= -f2-
}

# dr-tools container on the compose network with the S3 env file (no values in argv).
dr_run() {
  docker run --rm --cpus "${DR_CPUS:-0.2}" --network prt1217-net --env-file "$SECRETS/s3.env" -e HOME=/tmp "$@"
}

ip_of() {
  local c="prt1217-t04-$1"
  assert_container "$c"
  docker inspect -f '{{(index .NetworkSettings.Networks "prt1217-net").IPAddress}}' "$c"
}

# Selector-less Service + Endpoints in prt1217-t04 at a compose container's prt1217-net IP.
endpoint() {
  local name="$1" port="$2" ip="$3"
  t4_kns apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Service
metadata: { name: ${name} }
spec:
  ports: [{ name: tcp, port: ${port}, targetPort: ${port}, protocol: TCP }]
---
apiVersion: v1
kind: Endpoints
metadata: { name: ${name} }
subsets:
  - addresses: [{ ip: ${ip} }]
    ports: [{ name: tcp, port: ${port}, protocol: TCP }]
YAML
}

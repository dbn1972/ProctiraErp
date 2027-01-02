#!/usr/bin/env bash
# =============================================================================
# T7 observability lane library (plan §8 T7, wf_651283c316c797a3).
# Every object this lane creates or changes is named prt1217-t07*; the lane never
# addresses prt1217-t02*, prt1217-t02-mon, compose prt1217-t02 or the Keycloak
# container (plan §1 hard rule). Secret values are never printed.
# =============================================================================
set -euo pipefail
readonly T=/home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-prod-readiness-tests-2026-12-17
readonly L="${T}/t07-observability"
readonly WT=/home/ec2-user/ProctiraErp/.agents/worktrees/prt1217-t07-run
readonly W2D="${T}/wave2/t07"
readonly S="${W2D}/secrets"
readonly LS="${L}/secrets"
readonly EV="${L}/evidence"
readonly LG="${L}/logs"
readonly NS=prt1217-t07
readonly MON=prt1217-t07-mon
readonly CTX=kind-prt1217
readonly P=prt1217-t07
readonly PROM=http://127.0.0.1:36310
readonly AM=http://127.0.0.1:36311
readonly SINK=http://127.0.0.1:36312
readonly GW=http://127.0.0.1:36309
readonly RMQ_MGMT=http://127.0.0.1:36603
readonly PROTECTED_RE='^(proctira-staging-.*|proctira-erp-.*-1|serviceformai-.*|lanea-pg-43848|pc-back2-rmq|proctira-uatenv-.*|proctira-aitest-.*|proctira-prodrehearsal-.*|prt1217-t02.*)$'
export PATH="${T}/bin:${PATH}"
export KUBECONFIG="${T}/plan/kubeconfig"
mkdir -p "$EV" "$LG" "$LS"
chmod 700 "$LS"
log() { printf '[t07 %s] %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "${LG}/t07.log" >&2; }
die() {
  log "FATAL: $*"
  exit 1
}
utc() { date -u +%Y-%m-%dT%H:%M:%S.%3NZ; }
now_ms() { date +%s%3N; }
# Timeline of injections / recoveries (one JSON object per line).
mark() { printf '{"at":"%s","ms":%s,"leg":"%s","event":"%s"%s}\n' "$(utc)" "$(now_ms)" "$1" "$2" "${3:+,$3}" >>"${EV}/timeline.jsonl"; log "mark $1 $2"; }
guard() {
  local i
  for ((i = 1; i <= 18; i++)); do
    if ~/bin/server-guard.sh </dev/null >/dev/null 2>&1; then return 0; fi
    log "server guard blocked (attempt ${i}/18); waiting 300s"
    sleep 300
  done
  die "server guard still failing"
}
# kubectl limited to the lane namespaces (and the lane's own cluster-scoped names).
k() {
  local a
  for a in "$@"; do
    case "$a" in prt1217-t02* | *keycloak-1*) die "refusing kubectl arg $a" ;; esac
  done
  timeout "${KUBECTL_TIMEOUT:-600}" kubectl --context "$CTX" "$@"
}
kt() { k -n "$NS" "$@"; }
km() { k -n "$MON" "$@"; }
# docker only on prt1217-t07-* containers.
dk() {
  local verb="$1" name="$2"
  shift 2
  [[ "$name" =~ $PROTECTED_RE ]] && die "refusing protected container $name"
  [[ "$name" == prt1217-t07-* ]] || die "refusing container $name"
  timeout 300 docker "$verb" "$@" "$name"
}
sec() { grep -E "^${2}=" "${S}/${1}" | head -n 1 | cut -d= -f2-; }
rmq() { curl -s -u "$(sec compose.env RABBITMQ_DEFAULT_USER):$(sec compose.env RABBITMQ_DEFAULT_PASS)" "$@"; }
pq() { curl -sG "${PROM}/api/v1/query" --data-urlencode "query=$1"; }

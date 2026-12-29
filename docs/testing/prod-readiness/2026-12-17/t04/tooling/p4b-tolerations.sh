#!/usr/bin/env bash
# PRT-T04-3 re-run (CODE step, decision PRT-T04-D12): node loss with the fixed
# production tolerations versus the Kubernetes defaults, on the temporary
# lane-only node prt1217-worker4 (PRT-C06 shape, 0.5 CPU / 1 GiB).
# Two 1-replica Deployments of registry.k8s.io/pause:3.10 (preloaded on kind
# nodes) in namespace prt1217-t04, both preferring worker4:
#   tol-fixed    tolerations rendered from proctira-service values-production.yaml
#                on the fix branch (unreachable/not-ready, NoExecute, 30 s)
#   tol-default  no tolerations of its own (the default 300 s ones get added)
# Stop worker4, sample once a second until both replacements are Ready on
# another node (or 480 s), then delete everything T4 created.
# Writes evidence/fix/p4b-*.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
FIX_WT=/home/ec2-user/ProctiraErp/.agents/worktrees/prt1217-t04-node-tolerations
cd "$FIX_WT" # node resolves the yaml package from here
OUT="$EV/fix"
mkdir -p "$OUT"
K() { timeout 120 kubectl --context "$T4_CTX" "$@"; }
NODE=prt1217-worker4
guard
# 1. Tolerations exactly as the fixed chart renders them.
helm template t "$FIX_WT/infrastructure/helm/proctira-service" \
  -f "$FIX_WT/infrastructure/helm/proctira-service/values-production.yaml" \
  --set image.tag=x --set service.name=api-gateway \
  | node --input-type=module -e '
import { readFileSync } from "node:fs";
import { parseAllDocuments } from "yaml";
const d = parseAllDocuments(readFileSync(0, "utf8")).map((x) => x.toJS()).find((x) => x?.kind === "Deployment");
process.stdout.write(JSON.stringify(d.spec.template.spec.tolerations));
' >"$OUT/p4b-rendered-tolerations.json"
cat "$OUT/p4b-rendered-tolerations.json"
echo
# 2. Lane-only node (worker4-up.sh writes its join log to $EV/p4-worker4-join.log; keep the RUN copy).
cp "$EV/p4-worker4-join.log" "$OUT/p4b-run-join-log.bak" 2>/dev/null || true
bash "$TOOL/worker4-up.sh" >"$OUT/p4b-worker4-up.log" 2>&1
mv "$EV/p4-worker4-join.log" "$OUT/p4b-worker4-join.log"
[[ -f "$OUT/p4b-run-join-log.bak" ]] && mv "$OUT/p4b-run-join-log.bak" "$EV/p4-worker4-join.log"
K taint node "$NODE" prt-t04=only:NoExecute --overwrite
K create namespace "$T4_NS" --dry-run=client -o yaml | K apply -f -
deploy() { # <name> <tolerations json array>
  cat <<YAML | K apply -f -
apiVersion: apps/v1
kind: Deployment
metadata: { name: $1, namespace: $T4_NS, labels: { app: $1, com.proctira.prt1217: t04 } }
spec:
  replicas: 1
  selector: { matchLabels: { app: $1 } }
  template:
    metadata: { labels: { app: $1 } }
    spec:
      terminationGracePeriodSeconds: 0
      affinity:
        nodeAffinity:
          preferredDuringSchedulingIgnoredDuringExecution:
            - weight: 100
              preference: { matchExpressions: [{ key: prt-lane, operator: In, values: [t04] }] }
      tolerations: $(node -e 'const t=JSON.parse(process.argv[1]); t.push({key:"prt-t04",operator:"Equal",value:"only",effect:"NoSchedule"},{key:"prt-t04",operator:"Equal",value:"only",effect:"NoExecute"}); console.log(JSON.stringify(t))' "$2")
      containers:
        - name: pause
          image: registry.k8s.io/pause:3.10
          imagePullPolicy: Never
          resources: { requests: { cpu: 5m, memory: 8Mi }, limits: { cpu: 20m, memory: 16Mi } }
YAML
}
deploy tol-fixed "$(cat "$OUT/p4b-rendered-tolerations.json")"
deploy tol-default '[]'
K -n "$T4_NS" rollout status deploy/tol-fixed --timeout=120s
K -n "$T4_NS" rollout status deploy/tol-default --timeout=120s
K -n "$T4_NS" get pods -o wide >"$OUT/p4b-pods-before.txt"
for d in tol-fixed tol-default; do
  [[ "$(K -n "$T4_NS" get pods -l app=$d -o jsonpath='{.items[0].spec.nodeName}')" == "$NODE" ]] || die "$d not on $NODE"
done
K -n "$T4_NS" get pods -l app=tol-default -o jsonpath='{.items[0].spec.tolerations}' >"$OUT/p4b-default-pod-tolerations.json"
# 3. Node loss.
guard
stop_ms="$(now_ms)"
docker stop "$NODE" >/dev/null
log "stopped $NODE"
notready='' ; declare -A evicted=() ready=()
: >"$OUT/p4b-timeline.jsonl"
while :; do
  t=$(($(now_ms) - stop_ms))
  nstate="$(K get node "$NODE" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null || echo '?')"
  [[ -z "$notready" && "$nstate" != True ]] && notready="$t"
  pods="$(K -n "$T4_NS" get pods -o jsonpath='{range .items[*]}{.metadata.labels.app}{" "}{.spec.nodeName}{" "}{.metadata.deletionTimestamp}{" "}{.status.conditions[?(@.type=="Ready")].status}{"\n"}{end}')"
  printf '{"tMs":%s,"nodeReady":"%s","pods":%s}\n' "$t" "$nstate" "$(printf '%s' "$pods" | node -e 'console.log(JSON.stringify(require("fs").readFileSync(0,"utf8").trim().split("\n")))')" >>"$OUT/p4b-timeline.jsonl"
  for d in tol-fixed tol-default; do
    if [[ -z "${evicted[$d]:-}" ]] && grep -qE "^$d $NODE [0-9T:-]+Z" <<<"$pods"; then evicted[$d]="$t"; fi
    if [[ -z "${ready[$d]:-}" ]] && grep -qE "^$d prt1217-worker[23]?  True$" <<<"$pods"; then ready[$d]="$t"; fi
  done
  [[ -n "${ready[tol-fixed]:-}" && -n "${ready[tol-default]:-}" ]] && break
  ((t < 480000)) || { log "timeout"; break; }
  sleep 1
done
K -n "$T4_NS" get pods -o wide >"$OUT/p4b-pods-after.txt"
cat >"$OUT/p4b.json" <<JSON
{
  "leg": "PRT-T04-3 re-run: node loss, fixed 30 s tolerations vs Kubernetes default 300 s",
  "node": "$NODE",
  "stoppedAt": "$(date -u -d "@$((stop_ms / 1000))" +%Y-%m-%dT%H:%M:%SZ)",
  "nodeNotReadyMs": ${notready:-null},
  "tolFixed": { "evictedMs": ${evicted[tol-fixed]:-null}, "replacementReadyMs": ${ready[tol-fixed]:-null} },
  "tolDefault": { "evictedMs": ${evicted[tol-default]:-null}, "replacementReadyMs": ${ready[tol-default]:-null} },
  "target": "full replica count Ready <= 360 s after the node stop"
}
JSON
cat "$OUT/p4b.json"
# 4. Teardown: namespace, node, container + /var volume, bootstrap token.
K delete namespace "$T4_NS" --wait=true --timeout=120s
K delete node "$NODE"
assert_container "$NODE"
docker rm -v "$NODE" >/dev/null
for id in $(docker exec prt1217-control-plane kubeadm token list -o jsonpath='{.token}{"\t"}{.description}{"\n"}' 2>/dev/null | awk -F'\t' '$2=="prt1217-worker4"{split($1,a,"."); print a[1]}'); do
  docker exec prt1217-control-plane kubeadm token delete "$id" | sed -E 's/[a-z0-9]{6}\.[a-z0-9]{16}/<token>/g'
done
{
  echo "teardown $(date -u +%FT%TZ)"
  K get nodes
  echo "namespace $T4_NS: $(K get ns "$T4_NS" -o name 2>/dev/null || echo absent)"
  echo "containers worker4: $(docker ps -a --format '{{.Names}}' | grep -c '^prt1217-worker4$' || true)"
} | tee "$OUT/p4b-teardown.log"

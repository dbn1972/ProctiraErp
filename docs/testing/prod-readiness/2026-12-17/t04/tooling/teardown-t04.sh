#!/usr/bin/env bash
# T4 end-of-RUN teardown (plan §8 T4, PRT-C06 step 4). Only prt1217-t04* objects and the
# lane-only node prt1217-worker4. Writes evidence/teardown.log.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
K() { timeout 120 kubectl --context "$T4_CTX" "$@"; }
step() { printf '\n## %s (%s)\n' "$*" "$(utc)"; }
step "T2 Helm history (read only, for the record)"
helm --kube-context "$T4_CTX" history prt1217-t02-platform -n prt1217-t02 --max 3 2>&1 | tail -4
step "P4 workloads"
K -n "$T4_NS" delete deploy prt1217-t04-gw-w4 --wait=true
K -n "$T4_NS" delete statefulset prt1217-t04-standby --wait=true
K -n "$T4_NS" delete secret prt1217-t04-repl
step "worker4: drain, delete node, remove container + its /var volume, bootstrap token"
K drain prt1217-worker4 --ignore-daemonsets --delete-emptydir-data --timeout=120s
K delete node prt1217-worker4
assert_container prt1217-worker4
docker stop prt1217-worker4
docker rm -v prt1217-worker4
for id in $(docker exec prt1217-control-plane kubeadm token list -o jsonpath='{.token}{"\t"}{.description}{"\n"}' 2>/dev/null | awk -F'\t' '$2=="prt1217-worker4"{split($1,a,"."); print a[1]}'); do
  docker exec prt1217-control-plane kubeadm token delete "$id" | sed -E 's/[a-z0-9]{6}\.[a-z0-9]{16}/<token>/g'
done
step "postgis image loaded for the standby: remove from worker, worker2, worker3"
for n in prt1217-worker prt1217-worker2 prt1217-worker3; do
  docker exec "$n" crictl rmi docker.io/postgis/postgis:16-3.4-alpine 2>&1 | tail -1
done
step "release, namespace, lane ClusterSecretStore"
helm --kube-context "$T4_CTX" uninstall "$T4_RELEASE" -n "$T4_NS" --wait --timeout 300s
K delete namespace "$T4_NS" --wait=true --timeout=300s
K delete clustersecretstore "$T4_STORE"
step "compose prt1217-t04 (containers, volumes incl. MinIO offsite data)"
t4_compose --profile pitr --profile restore down -v --remove-orphans 2>&1 | grep -v 'not set' | tail -20
step "stats monitor"
pkill -f 'filter name=prt1217-t04' && echo "monitor stopped"
step "verification"
echo "nodes:"; K get nodes --no-headers | awk '{print $1, $2}'
echo "namespace prt1217-t04: $(K get ns "$T4_NS" --no-headers 2>&1 | head -1)"
echo "containers prt1217-t04*/worker4: $(docker ps -a --format '{{.Names}}' | grep -cE '^prt1217-(t04|worker4)')"
echo "volumes prt1217-t04*: $(docker volume ls -q | grep -c '^prt1217-t04')"
echo "listeners 36305/36450-36453: $(ss -Hltn | awk '{print $4}' | grep -cE ':(36305|3645[0-3])$')"
echo "T2 pods:"; K -n prt1217-t02 get pods -o wide --no-headers | awk '{print $1, $3, $7}'
echo "inotify max_user_instances: $(sysctl -n fs.inotify.max_user_instances)"
echo "df /: $(df -h / | tail -1)"

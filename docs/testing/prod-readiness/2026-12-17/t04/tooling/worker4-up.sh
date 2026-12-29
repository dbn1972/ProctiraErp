#!/usr/bin/env bash
# PRT-C06: temporary lane-only kind worker prt1217-worker4 (0.5 CPU / 1 GiB) for the T4
# node-loss leg. kind cannot add a node to a running cluster, so this repeats what
# `kind create` does for a worker: same image digest, labels and run flags as
# prt1217-worker3 (docker inspect), the worker's /kind/kubeadm.conf with this node's
# IP / provider-id / system-reserved and a fresh 1 h bootstrap token, kubeadm join.
# Then: label prt-lane=t04, taint prt-t04=only:NoSchedule. The token is never printed.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
NODE=prt1217-worker4
IMAGE='kindest/node:v1.32.2@sha256:f226345927d7e348497136874b6d207e0b32cc52154ad8323129352923a3142f'
CAP_KIB=1048576
MEMTOTAL_KIB="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)"
RESERVED_KIB=$((MEMTOTAL_KIB - CAP_KIB))
guard
t0="$(now_ms)"
if docker inspect "$NODE" >/dev/null 2>&1; then
  t4_kubectl get node "$NODE" >/dev/null 2>&1 && die "$NODE already joined"
  log "$NODE container exists (earlier attempt); re-running the join"
else
docker run --detach --tty --name "$NODE" --hostname "$NODE" \
  --label io.x-k8s.kind.cluster=prt1217 --label io.x-k8s.kind.role=worker \
  --net prt1217-net --restart=on-failure:1 --cgroupns=private --privileged \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt label=disable \
  --tmpfs /tmp --tmpfs /run --volume /var --volume /lib/modules:/lib/modules:ro --volume /dev/mapper:/dev/mapper \
  -e KIND_EXPERIMENTAL_CONTAINERD_SNAPSHOTTER -e container=docker \
  --cpus 0.5 --memory 1024m --memory-swap 1024m "$IMAGE" >/dev/null
fi
until docker exec "$NODE" crictl info >/dev/null 2>&1; do sleep 1; done
log "container up, containerd ready after $(($(now_ms) - t0)) ms"
IP="$(docker inspect -f '{{(index .NetworkSettings.Networks "prt1217-net").IPAddress}}' "$NODE")"
[[ "$IP" =~ ^172\.28\.17\.[0-9]+$ ]] || die "unexpected IP $IP"
TOKEN="$(docker exec prt1217-control-plane kubeadm token create --ttl 1h --description prt1217-worker4)"
[[ "$TOKEN" =~ ^[a-z0-9]{6}\.[a-z0-9]{16}$ ]] || die "bad token shape"
docker exec prt1217-worker3 cat /kind/kubeadm.conf \
  | sed -E "s#node-ip: 172\.28\.17\.5#node-ip: ${IP}#; s#prt1217/prt1217-worker3#prt1217/${NODE}#; s#system-reserved: memory=[0-9]+Ki#system-reserved: memory=${RESERVED_KIB}Ki#; s#^(    token: ).*#\1${TOKEN}#" \
  | docker exec -i "$NODE" sh -c 'mkdir -p /kind && umask 077 && cat > /kind/kubeadm.conf'
# InitConfiguration and JoinConfiguration both carry node-ip / provider-id.
[[ "$(docker exec "$NODE" grep -c -e "node-ip: ${IP}" -e "prt1217/${NODE}" /kind/kubeadm.conf)" == 4 ]] || die "config substitution failed"
docker exec "$NODE" kubeadm join --config /kind/kubeadm.conf --skip-phases=preflight --v=1 2>&1 \
  | sed -E 's/[a-z0-9]{6}\.[a-z0-9]{16}/<token>/g' >"$EV/p4-worker4-join.log"
t4_kubectl wait --for=condition=Ready "node/${NODE}" --timeout=300s
t4_kubectl label node "$NODE" prt-lane=t04 --overwrite
t4_kubectl taint node "$NODE" prt-t04=only:NoSchedule --overwrite
log "$NODE Ready at ${IP} after $(($(now_ms) - t0)) ms; reserved ${RESERVED_KIB}Ki"
t4_kubectl get node "$NODE" -o custom-columns=NAME:.metadata.name,IP:.status.addresses[0].address,ALLOC_MEM:.status.allocatable.memory,TAINTS:.spec.taints,LABEL:.metadata.labels.prt-lane

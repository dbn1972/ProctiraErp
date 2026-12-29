#!/usr/bin/env bash
# T2: record pods, events and node memory in prt1217-t02 every 20 s until killed.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
out="${LOGS}/watch-${1:-run}.log"
while :; do
  {
    echo "=== $(date -u +%FT%T.%3NZ)"
    KUBECTL_TIMEOUT=30 pr_kubectl -n "$PR_NAMESPACE" get pods -o wide --no-headers 2>&1 | grep -v registry-proxy
    KUBECTL_TIMEOUT=30 pr_kubectl -n "$PR_NAMESPACE" get events --sort-by=.lastTimestamp 2>&1 | tail -n 8
    KUBECTL_TIMEOUT=30 pr_kubectl top nodes --no-headers 2>&1
    for p in $(KUBECTL_TIMEOUT=30 pr_kubectl -n "$PR_NAMESPACE" get pods --no-headers 2>/dev/null | awk '$2 ~ /^0\// {print $1}'); do
      echo "--- not ready: $p"
      KUBECTL_TIMEOUT=30 pr_kubectl -n "$PR_NAMESPACE" describe pod "$p" 2>&1 | sed -n '/^Events:/,$p' | tail -n 6
      KUBECTL_TIMEOUT=30 pr_kubectl -n "$PR_NAMESPACE" logs "$p" --all-containers --tail=8 2>&1 | cut -c1-400
    done
  } >>"$out"
  sleep 20
done

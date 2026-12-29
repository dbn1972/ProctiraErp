#!/usr/bin/env bash
# T2: build the N images (base 77728d4b) one at a time under the host-wide build lock
# (plan §3 PRT-D04: guard pass + MemAvailable >= 12 GiB, no builder prune).
set -euo pipefail
T=/home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-prod-readiness-tests-2026-12-17
WT=/home/ec2-user/ProctiraErp/.agents/worktrees/prt1217-t02-run
LOG="$T/t02-prodlike-install/logs"
mkdir -p "$T/locks" "$LOG"
SHA="$(git -C "$WT" rev-parse HEAD)"
TAG="n-${SHA:0:12}"
wait_ok() {
  while :; do
    local avail_kb
    avail_kb="$(awk '/MemAvailable/{print $2}' /proc/meminfo)"
    if ~/bin/server-guard.sh </dev/null >/dev/null 2>&1 && ((avail_kb >= 12 * 1024 * 1024)); then return 0; fi
    echo "[$(date -u +%T)] guard/mem gate blocked (MemAvailable ${avail_kb} kB); waiting 120s" >&2
    sleep 120
  done
}
build() {
  local svc="$1" df="$2" img="prt1217/${1}:${TAG}"
  if docker image inspect "$img" >/dev/null 2>&1; then echo "present $img"; return 0; fi
  (
    flock 9
    wait_ok
    local t0; t0=$(date +%s)
    echo "[$(date -u +%T)] build $img from $df"
    docker build -f "$WT/$df" -t "$img" --label "org.opencontainers.image.revision=${SHA}" "$WT" >"$LOG/build-${svc}.log" 2>&1
    echo "[$(date -u +%T)] built $img in $(( $(date +%s) - t0 ))s"
  ) 9>"$T/locks/build.lock"
}
build api-gateway infrastructure/docker/Dockerfile.api-gateway
build web infrastructure/docker/Dockerfile.web
build etl-worker infrastructure/docker/Dockerfile.etl-worker
build exam-document-worker workers/exam-document/Dockerfile
build dr-tools infrastructure/docker/Dockerfile.dr-tools
echo "ALL_BUILT ${TAG}"

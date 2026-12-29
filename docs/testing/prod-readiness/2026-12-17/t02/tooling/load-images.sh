#!/usr/bin/env bash
# T2: tag and kind-load one release's images onto the three workers.
# Usage: load-images.sh n1|n
#   thin chart: prt1217/{api-gateway,web}:<tag>
#   platform:   localhost/prt1217/proctira/{etl-worker,exam-document-worker,dr-tools}:sha-<full sha>
#               (PRC-M599 immutable tag shape; deployed by digest, PRC-M255)
# Writes evidence/images-<which>.json with the containerd digest per image.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
which="${1:?n1|n}"
case "$which" in
  n1) tag="$N1_TAG" sha="$N1_SHA" ;;
  n) tag="$N_TAG" sha="$N_SHA" ;;
  *) pr_die "usage: load-images.sh n1|n" ;;
esac
MIN_FREE_GB=26 pr_guard
imgs=("prt1217/api-gateway:${tag}" "prt1217/web:${tag}")
for svc in etl-worker exam-document-worker dr-tools; do
  ref="$(bash "${WT_N}/tools/scripts/image-repository.sh" localhost prt1217 "$svc"):sha-${sha}"
  docker tag "prt1217/${svc}:${tag}" "$ref"
  imgs+=("$ref")
done
for img in "${imgs[@]}"; do
  pr_log "kind load ${img}"
  timeout 1800 kind load docker-image --name "$PR_CLUSTER" --nodes "$WORKERS" "$img" >>"${LOGS}/kind-load-${which}.log" 2>&1
done
# containerd digest per image on each worker (crictl), for the platform digest pins.
{
  echo "{"
  first=1
  for img in "${imgs[@]}"; do
    digs=""
    for node in prt1217-worker prt1217-worker2 prt1217-worker3; do
      d="$(timeout 60 docker exec "$node" crictl inspecti -o go-template --template '{{range .status.repoDigests}}{{.}} {{end}}' "$img" 2>/dev/null | tr ' ' '\n' | grep -m1 '@sha256:' | sed 's/.*@//')"
      digs+="\"${node}\":\"${d}\","
    done
    ((first)) || echo ","
    first=0
    printf '  "%s": {%s}' "$img" "${digs%,}"
  done
  echo
  echo "}"
} >"${EVID}/images-${which}.json"
cat "${EVID}/images-${which}.json"

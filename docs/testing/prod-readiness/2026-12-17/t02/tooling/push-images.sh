#!/usr/bin/env bash
# =============================================================================
# T2: push one release's images to the lane registry prt1217-t02-registry
# (registry:2.8.3 on prt1217-net, host port 127.0.0.1:36357), the way deploy.yml
# pushes to GHCR, and record the registry digests (PRC-M255 deploys by digest).
# Replaces `kind load` (plan §1 images): a kind load stores every image twice on
# every worker (content + snapshot) and filled the host disk to 99 % at the
# first N-1 load (decision PRT-T02-D02). Registry pulls keep only the unpacked
# snapshot (kind sets discard_unpacked_layers=true) and only on nodes that run
# the pod.
#   in-cluster names (node-local proxy, registry-proxy.yaml): localhost:5000/prt1217/{api-gateway,web}
#                     localhost:5000/prt1217/proctira/{etl-worker,exam-document-worker,dr-tools}
# Usage: push-images.sh n1|n    writes evidence/registry-<which>.json
# =============================================================================
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
which="${1:?n1|n}"
case "$which" in
  n1) tag="$N1_TAG" sha="$N1_SHA" ;;
  n) tag="$N_TAG" sha="$N_SHA" ;;
  *) pr_die "usage: push-images.sh n1|n" ;;
esac
HOSTREG=127.0.0.1:36357
INREG=localhost:5000
pr_guard
out="{\"which\":\"${which}\",\"sha\":\"${sha}\",\"images\":{"
sep=""
for svc in api-gateway web etl-worker exam-document-worker dr-tools; do
  case "$svc" in
    api-gateway | web) path="prt1217/${svc}" t="$tag" ;;
    *) path="prt1217/proctira/${svc}" t="sha-${sha}" ;;
  esac
  docker tag "prt1217/${svc}:${tag}" "${HOSTREG}/${path}:${t}"
  timeout 1800 docker push -q "${HOSTREG}/${path}:${t}" >>"${LOGS}/push-${which}.log" 2>&1
  digest="$(curl -fsS -o /dev/null -D - -H 'Accept: application/vnd.docker.distribution.manifest.v2+json' \
    "http://${HOSTREG}/v2/${path}/manifests/${t}" | tr -d '\r' | awk -F': ' 'tolower($1)=="docker-content-digest"{print $2}')"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || pr_die "no registry digest for ${path}:${t}"
  # Host-side push tag only; the prt1217/<svc>:<tag> tag stays for T4.
  docker rmi "${HOSTREG}/${path}:${t}" >/dev/null
  out+="${sep}\"${svc}\":{\"repository\":\"${INREG}/${path}\",\"tag\":\"${t}\",\"digest\":\"${digest}\"}"
  sep=","
  pr_log "pushed ${INREG}/${path}:${t}@${digest}"
done
out+="},\"recordedAt\":\"$(pr_utc)\"}"
pr_record "registry-${which}" "$out"

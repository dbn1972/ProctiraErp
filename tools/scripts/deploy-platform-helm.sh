#!/usr/bin/env bash
# =============================================================================
# PRC-H062 — single source of the proctira-platform Helm invocation.
# =============================================================================
# deploy.yml's deploy-platform job runs `upgrade`; the render contract
# (tools/scripts/check-platform-deploy-render.mjs) runs `template` with the
# SAME value arguments, so CI proves exactly what the deploy would apply.
#
# The release owns only etl-worker, exam-document-worker and the DR CronJobs
# (values-workers-only.yaml). Edge apps stay on the thin proctira-service chart.
# Every rendered image is pinned to the CI-built repository + tag:
#   <registry>/<namespace>/proctira/<service>:<IMAGE_TAG>   (image-repository.sh)
#
# Usage (repo root):
#   deploy-platform-helm.sh upgrade    # helm upgrade --install --atomic --wait
#   deploy-platform-helm.sh template   # helm template (no cluster), to stdout
#   deploy-platform-helm.sh rollback   # helm rollback proctira-platform $REVISION
#                                      # (rollback.yml platform mode)
#
# Required env: ENVIRONMENT, IMAGE_TAG, PLATFORM_EXISTING_SECRET, REGISTRY,
#               IMAGE_NAMESPACE (rollback needs only ENVIRONMENT)
# Optional env: HELM (default: helm), REVISION (rollback; default 0 = previous),
#               DRY_RUN=1 (print the helm argv one per line and exit 0)
# PRC-M255 digests (sha256:<64 hex>, resolved and cosign-verified by deploy.yml
# deploy-platform / rollback.yml): ETL_WORKER_DIGEST, EXAM_WORKER_DIGEST,
# DR_TOOLS_DIGEST. Each renders <key>.image.digest (repository@digest).
# `upgrade` refuses to run without all three (a DRY_RUN plan may omit them);
# `template` renders by tag when they are absent (CI render contract).
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

MODE="${1:-}"
HELM="${HELM:-helm}"
RELEASE=proctira-platform
CHART=./infrastructure/helm/proctira-platform

die() {
  echo "deploy-platform-helm: $*" >&2
  exit 1
}

case "$MODE" in
  upgrade | template | rollback) ;;
  *) die "usage: deploy-platform-helm.sh upgrade|template|rollback" ;;
esac

run() {
  if [[ "${DRY_RUN:-}" == "1" || "${DRY_RUN:-}" == "true" ]]; then
    echo "deploy-platform-helm: DRY_RUN argv:"
    printf '%s\n' "$@"
    exit 0
  fi
  exec "$@"
}

[[ -n "${ENVIRONMENT:-}" ]] || die "ENVIRONMENT must be set (PRC-H062: fail closed)"
case "$ENVIRONMENT" in
  staging | production) ;;
  *) die "ENVIRONMENT must be staging or production (got '${ENVIRONMENT}')" ;;
esac

if [[ "$MODE" == "rollback" ]]; then
  # Re-applies the stored manifest of that revision: the workers and DR
  # CronJobs with the image pins and existingSecret that revision deployed.
  REVISION="${REVISION:-0}"
  [[ "$REVISION" =~ ^[0-9]+$ ]] || die "REVISION must be a non-negative integer (got '${REVISION}')"
  run "$HELM" rollback "$RELEASE" "$REVISION" \
    --namespace "proctira-${ENVIRONMENT}" \
    --wait \
    --timeout 600s
fi

for var in IMAGE_TAG PLATFORM_EXISTING_SECRET REGISTRY IMAGE_NAMESPACE; do
  [[ -n "${!var:-}" ]] || die "${var} must be set (PRC-H062: fail closed)"
done
[[ -f "${CHART}/values-${ENVIRONMENT}.yaml" ]] || die "missing ${CHART}/values-${ENVIRONMENT}.yaml"
[[ -f "${CHART}/values-workers-only.yaml" ]] || die "missing ${CHART}/values-workers-only.yaml"

NAMESPACE="proctira-${ENVIRONMENT}"
repo() { bash tools/scripts/image-repository.sh "$REGISTRY" "$IMAGE_NAMESPACE" "$1"; }
EXAM_WORKER_REPOSITORY="$(repo exam-document-worker)"
ETL_WORKER_REPOSITORY="$(repo etl-worker)"
DR_TOOLS_REPOSITORY="$(repo dr-tools)"

# Value arguments shared by both modes. values-workers-only.yaml comes last so
# it overrides the environment overlay (edge apps + Ingress off). --set always
# wins over -f files, so the image pins cannot be undone by either overlay.
VALUE_ARGS=(
  --namespace "${NAMESPACE}"
  --values "${CHART}/values-${ENVIRONMENT}.yaml"
  --values "${CHART}/values-workers-only.yaml"
  --set global.environment="${ENVIRONMENT}"
  --set-string secrets.existingSecret="${PLATFORM_EXISTING_SECRET}"
  # Repositories below are fully qualified; an extra registry prefix would
  # produce <registry>/<registry>/… references.
  --set-string global.imageRegistry=""
  --set-string examDocumentWorker.image.repository="${EXAM_WORKER_REPOSITORY}"
  --set-string examDocumentWorker.image.tag="${IMAGE_TAG}"
  --set-string etlWorker.image.repository="${ETL_WORKER_REPOSITORY}"
  --set-string etlWorker.image.tag="${IMAGE_TAG}"
  --set-string dr.image.repository="${DR_TOOLS_REPOSITORY}"
  --set-string dr.image.tag="${IMAGE_TAG}"
  # Belt and braces over values-workers-only.yaml: no edge workload or public
  # entry point from this release even if the overlay file drifts.
  --set ingress.enabled=false
  --set apiGateway.enabled=false
  --set web.enabled=false
  --set registrationPortal.enabled=false
  --set publicWebsite.enabled=false
  --set adminConsole.enabled=false
  --set developerPortal.enabled=false
)

# PRC-M255: deploy the verified digests, not the mutable tag.
for pair in etlWorker:ETL_WORKER_DIGEST examDocumentWorker:EXAM_WORKER_DIGEST dr:DR_TOOLS_DIGEST; do
  key="${pair%%:*}"
  var="${pair#*:}"
  val="${!var:-}"
  if [[ -n "$val" ]]; then
    [[ "$val" =~ ^sha256:[0-9a-f]{64}$ ]] || die "${var} must be sha256:<64 hex> (got '${val}')"
    VALUE_ARGS+=(--set-string "${key}.image.digest=${val}")
  elif [[ "$MODE" == "upgrade" && "${DRY_RUN:-}" != "1" && "${DRY_RUN:-}" != "true" ]]; then
    die "${var} must be set for upgrade (PRC-M255: deploy the cosign-verified digest)"
  fi
done

# Optional extra values files (colon-separated), applied after the overlays
# above; used only by the production rehearsal (workers off, local PVC).
# The --set pins above still win over any file.
if [[ -n "${PLATFORM_EXTRA_VALUES_FILES:-}" ]]; then
  IFS=':' read -ra EXTRA <<<"$PLATFORM_EXTRA_VALUES_FILES"
  for f in "${EXTRA[@]}"; do
    [[ -n "$f" ]] || continue
    [[ -f "$f" ]] || die "PLATFORM_EXTRA_VALUES_FILES entry not found: ${f}"
    VALUE_ARGS+=(--values "$f")
  done
fi

if [[ "$MODE" == "template" ]]; then
  run "$HELM" template "$RELEASE" "$CHART" "${VALUE_ARGS[@]}"
fi

# W1-OPS-09: --atomic rolls back on failure; --wait blocks on readiness.
run "$HELM" upgrade --install "$RELEASE" "$CHART" \
  --create-namespace \
  "${VALUE_ARGS[@]}" \
  --atomic \
  --wait \
  --timeout 600s

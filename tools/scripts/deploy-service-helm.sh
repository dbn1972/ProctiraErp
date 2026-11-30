#!/usr/bin/env bash
# =============================================================================
# Single source of the thin-chart (infrastructure/helm/proctira-service) Helm
# invocation for one edge service. deploy.yml (deploy job), rollback.yml and the
# production rehearsal (tools/scripts/prod-rehearsal/run.sh) all call this, so a
# rollback can never render a different release shape than the deploy did.
#
# PRC-H062 / prod-readiness c1: the old rollback.yml image-tag path ran
# `helm upgrade` WITHOUT the externalSecret flags. The ExternalSecret
# (creationPolicy Owner) was pruned, its Secret went with it, and the pods lost
# DATABASE_URL / JWT_SECRET. Every upgrade/template here always passes
# externalSecret.enabled=true + store + shared remote key.
#
# Usage (repo root):
#   deploy-service-helm.sh upgrade  <service>  # helm upgrade --install --atomic --wait
#   deploy-service-helm.sh template <service>  # helm template (no cluster), to stdout
#   deploy-service-helm.sh rollback <service>  # helm rollback <release> $REVISION --wait
#
# Required env (upgrade/template): ENVIRONMENT, IMAGE_REPOSITORY, IMAGE_TAG,
#                                  EXTERNAL_SECRET_STORE
# Required env (rollback):         ENVIRONMENT
# Optional env:
#   NAMESPACE           default proctira-${ENVIRONMENT}
#   SHARED_REMOTE_KEY   default proctira/${ENVIRONMENT}/shared
#   IMAGE_DIGEST        sha256:<64 hex>; adds --set-string image.digest=... (the
#                       chart renders repo@digest when it supports the value;
#                       older charts ignore it and deploy by tag)
#   REVISION            rollback target revision (default 0 = previous)
#   EXTRA_VALUES_FILES  colon-separated extra --values files applied after
#                       values-${ENVIRONMENT}.yaml (rehearsal overlay)
#   HELM_TIMEOUT        default 300s
#   HELM                default helm
#   DRY_RUN=1           print the helm argv (one argument per line) and exit 0
#
# Durable workers and the DR image belong to the proctira-platform release
# (deploy-platform-helm.sh); this script refuses them.
# =============================================================================
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
MODE="${1:-}"
SERVICE="${2:-}"
HELM="${HELM:-helm}"
CHART=./infrastructure/helm/proctira-service
die() {
  echo "deploy-service-helm: $*" >&2
  exit 1
}
case "$MODE" in
  upgrade | template | rollback) ;;
  *) die "usage: deploy-service-helm.sh upgrade|template|rollback <service>" ;;
esac
[[ "$SERVICE" =~ ^[a-z0-9][a-z0-9-]{0,40}$ ]] || die "invalid service name '${SERVICE}'"
case "$SERVICE" in
  etl-worker | exam-document-worker | dr-tools)
    die "${SERVICE} is deployed by the proctira-platform release (deploy-platform-helm.sh), not the thin chart"
    ;;
esac
[[ -n "${ENVIRONMENT:-}" ]] || die "ENVIRONMENT must be set"
case "$ENVIRONMENT" in
  staging | production) ;;
  *) die "ENVIRONMENT must be staging or production (got '${ENVIRONMENT}')" ;;
esac
NAMESPACE="${NAMESPACE:-proctira-${ENVIRONMENT}}"
[[ "$NAMESPACE" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || die "invalid NAMESPACE '${NAMESPACE}'"
RELEASE="proctira-${SERVICE}"
TIMEOUT="${HELM_TIMEOUT:-300s}"
[[ "$TIMEOUT" =~ ^[0-9]+[smh]$ ]] || die "invalid HELM_TIMEOUT '${TIMEOUT}'"
run() {
  if [[ "${DRY_RUN:-}" == "1" || "${DRY_RUN:-}" == "true" ]]; then
    echo "deploy-service-helm: DRY_RUN argv:"
    printf '%s\n' "$@"
    exit 0
  fi
  exec "$@"
}
if [[ "$MODE" == "rollback" ]]; then
  REVISION="${REVISION:-0}"
  [[ "$REVISION" =~ ^[0-9]+$ ]] || die "REVISION must be a non-negative integer (got '${REVISION}')"
  # helm rollback re-applies the stored manifest of that revision, which
  # already carries the ExternalSecret the deploy rendered.
  run "$HELM" rollback "$RELEASE" "$REVISION" \
    --namespace "$NAMESPACE" \
    --wait \
    --timeout "$TIMEOUT"
fi
for var in IMAGE_REPOSITORY IMAGE_TAG EXTERNAL_SECRET_STORE; do
  [[ -n "${!var:-}" ]] || die "${var} must be set (PRC-H062: fail closed)"
done
[[ "$IMAGE_TAG" =~ ^[A-Za-z0-9._-]{1,128}$ ]] || die "invalid IMAGE_TAG '${IMAGE_TAG}'"
[[ "$IMAGE_REPOSITORY" =~ ^[a-z0-9][a-z0-9._/:-]*$ ]] || die "invalid IMAGE_REPOSITORY '${IMAGE_REPOSITORY}'"
[[ "$EXTERNAL_SECRET_STORE" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$ ]] \
  || die "invalid EXTERNAL_SECRET_STORE '${EXTERNAL_SECRET_STORE}'"
SHARED_REMOTE_KEY="${SHARED_REMOTE_KEY:-proctira/${ENVIRONMENT}/shared}"
[[ "$SHARED_REMOTE_KEY" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ ]] \
  || die "invalid SHARED_REMOTE_KEY '${SHARED_REMOTE_KEY}'"
ENV_VALUES="${CHART}/values-${ENVIRONMENT}.yaml"
[[ -f "$ENV_VALUES" ]] || die "missing ${ENV_VALUES}"
# W1-OPS-09 / PRC-H062 / PRC-M279: per-service key allowlist from the shared
# bundle; a service missing from serviceKeys fails the render.
VALUE_ARGS=(
  --namespace "$NAMESPACE"
  --set "image.repository=${IMAGE_REPOSITORY}"
  --set "image.tag=${IMAGE_TAG}"
  --set "environment=${ENVIRONMENT}"
  --set "service.name=${SERVICE}"
  --set externalSecret.enabled=true
  --set-string "externalSecret.secretStoreRef.name=${EXTERNAL_SECRET_STORE}"
  --set-string "externalSecret.sharedRemoteKey=${SHARED_REMOTE_KEY}"
)
if [[ -n "${IMAGE_DIGEST:-}" ]]; then
  [[ "$IMAGE_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || die "IMAGE_DIGEST must be sha256:<64 hex>"
  VALUE_ARGS+=(--set-string "image.digest=${IMAGE_DIGEST}")
fi
VALUE_ARGS+=(--values "$ENV_VALUES")
if [[ -n "${EXTRA_VALUES_FILES:-}" ]]; then
  IFS=':' read -ra EXTRA <<<"$EXTRA_VALUES_FILES"
  for f in "${EXTRA[@]}"; do
    [[ -n "$f" ]] || continue
    [[ -f "$f" ]] || die "EXTRA_VALUES_FILES entry not found: ${f}"
    VALUE_ARGS+=(--values "$f")
  done
fi
if [[ "$MODE" == "template" ]]; then
  run "$HELM" template "$RELEASE" "$CHART" "${VALUE_ARGS[@]}"
fi
# W1-OPS-09: --atomic auto-rolls back the release on failure; --wait blocks
# until resources are ready (or timeout). Supported mode: single-wave
# RollingUpdate maxUnavailable=0.
run "$HELM" upgrade --install "$RELEASE" "$CHART" \
  --create-namespace \
  "${VALUE_ARGS[@]}" \
  --atomic \
  --wait \
  --timeout "$TIMEOUT"

#!/usr/bin/env bash
# =============================================================================
# prod-readiness (PR (a), Track 1) — schema-validate every rendered manifest
# =============================================================================
# Renders the four kustomize overlays and both Helm charts with every values
# file the deploy paths use (plus the CI-only examples that switch on Ingress,
# datastore egress and the External Secrets Operator stores) and validates each
# render with kubeconform in strict mode. CRDs (ExternalSecret,
# ClusterSecretStore, cert-manager ClusterIssuer) validate against the datreeio
# CRDs-catalog schemas. Local runs and .github/workflows/helm-template.yml share
# this script.
#
# Usage (repo root):
#   ./tools/scripts/kubeconform-check.sh
#
# Requires helm, kustomize and kubeconform on PATH (override with HELM,
# KUSTOMIZE, KUBECONFORM). KUBERNETES_VERSION pins the core schema set.
# Network access to the schema hosts is required (schemas are cached in
# KUBECONFORM_CACHE when set).
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

HELM="${HELM:-helm}"
KUSTOMIZE="${KUSTOMIZE:-kustomize}"
KUBECONFORM="${KUBECONFORM:-kubeconform}"
KUBERNETES_VERSION="${KUBERNETES_VERSION:-1.31.0}"
SERVICE_CHART=./infrastructure/helm/proctira-service
PLATFORM_CHART=./infrastructure/helm/proctira-platform
# Pinned catalog commit (main on 2026-11-30), so the gate cannot change result
# without a repo change. Bump deliberately when a CRD version needs it.
CRD_CATALOG_REF='b50f3fbc45169a14b6d2d3f767b32fd96ef4a3fa'
CRD_SCHEMAS="https://raw.githubusercontent.com/datreeio/CRDs-catalog/${CRD_CATALOG_REF}/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json"

die() {
  echo "kubeconform-check: $*" >&2
  exit 1
}

for tool in "$HELM" "$KUSTOMIZE" "$KUBECONFORM"; do
  command -v "$tool" >/dev/null 2>&1 || die "${tool} not found on PATH"
done

KC_ARGS=(-strict -summary -kubernetes-version "$KUBERNETES_VERSION"
  -schema-location default -schema-location "$CRD_SCHEMAS")
if [[ -n "${KUBECONFORM_CACHE:-}" ]]; then
  mkdir -p "$KUBECONFORM_CACHE"
  KC_ARGS+=(-cache "$KUBECONFORM_CACHE")
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
renders=0
failures=0

# validate <label> <command...>: render to a file, then kubeconform it. A render
# failure or any invalid / unvalidated (no schema) resource fails the check.
validate() {
  local label="$1"
  shift
  local out="${work}/render.yaml" result
  if ! "$@" >"$out" 2>"${work}/render.err"; then
    echo "FAIL [${label}] render: $(tail -3 "${work}/render.err" | tr '\n' ' ')"
    failures=$((failures + 1))
    return 0
  fi
  [[ -s "$out" ]] || {
    echo "FAIL [${label}] empty render"
    failures=$((failures + 1))
    return 0
  }
  renders=$((renders + 1))
  if result="$("$KUBECONFORM" "${KC_ARGS[@]}" "$out" 2>&1)"; then
    echo "OK   [${label}] $(tail -1 <<<"$result")"
  else
    echo "FAIL [${label}]"
    sed 's/^/       /' <<<"$result"
    failures=$((failures + 1))
  fi
}

echo "==> kustomize overlays"
for overlay in development staging production lab-split; do
  validate "kustomize overlays/${overlay}" "$KUSTOMIZE" build "infrastructure/k8s/overlays/${overlay}"
done

echo "==> proctira-service (thin chart)"
thin() {
  local service="$1"
  shift
  "$HELM" template "proctira-${service}" "$SERVICE_CHART" --namespace proctira-ci \
    --set service.name="$service" --set image.tag=sha-ci "$@"
}
# Services with an externalSecret.serviceKeys entry can render with the shared
# bundle on (the deploy.yml production shape); the others render without it.
ES_ON=(--set externalSecret.enabled=true --set-string externalSecret.secretStoreRef.name=ci-store
  --set-string externalSecret.sharedRemoteKey=proctira/production/shared)
for service in api-gateway web registration-portal admin-console developer-portal install-wizard public-website etl-worker; do
  for env_name in development staging production; do
    validate "proctira-service ${env_name} ${service}" \
      thin "$service" --set environment="$env_name" -f "${SERVICE_CHART}/values-${env_name}.yaml"
  done
done
for service in api-gateway web registration-portal admin-console public-website etl-worker; do
  validate "proctira-service production+ESO ${service}" \
    thin "$service" -f "${SERVICE_CHART}/values-production.yaml" "${ES_ON[@]}"
done
for service in api-gateway web public-website; do
  validate "proctira-service production+ingress example ${service}" \
    thin "$service" -f "${SERVICE_CHART}/values-production.yaml" \
    -f "${SERVICE_CHART}/ci/values-ingress-example.yaml" \
    --set-string gatewayNetwork.corsOrigins=https://app.example.invalid \
    --set-string gatewayNetwork.trustedProxyCidrs=10.244.0.0/16
done

echo "==> proctira-platform"
PHI_URL=(--set-string secrets.phiRetentionDatabaseUrl=postgresql://ci:ci@localhost:5432/ci)
platform() {
  "$HELM" template proctira "$PLATFORM_CHART" --namespace proctira-ci "$@"
}
validate "proctira-platform values.yaml" platform
validate "proctira-platform development" platform -f "${PLATFORM_CHART}/values-development.yaml" "${PHI_URL[@]}"
validate "proctira-platform staging" platform -f "${PLATFORM_CHART}/values-staging.yaml" "${PHI_URL[@]}"
validate "proctira-platform production" platform -f "${PLATFORM_CHART}/values-production.yaml"
validate "proctira-platform production workers-only" platform \
  -f "${PLATFORM_CHART}/values-production.yaml" -f "${PLATFORM_CHART}/values-workers-only.yaml"
validate "proctira-platform development split lab" platform \
  -f "${PLATFORM_CHART}/values-development.yaml" "${PHI_URL[@]}" --set topology.mode=split \
  --set studentService.enabled=true --set assessmentService.enabled=true \
  --set examinationService.enabled=true --set reportService.enabled=true
ESO_ES=(--set secrets.externalSecret.enabled=true
  --set-string secrets.externalSecret.remoteKey=proctira/production/platform)
validate "proctira-platform production workers-only + ESO aws" platform \
  -f "${PLATFORM_CHART}/values-production.yaml" -f "${PLATFORM_CHART}/values-workers-only.yaml" \
  --set secretStore.enabled=true --set-string secretStore.aws.region=ap-south-1 \
  --set-string secretStore.aws.roleArn=arn:aws:iam::000000000000:role/ci-eso-reader "${ESO_ES[@]}"
validate "proctira-platform production + ESO vault" platform \
  -f "${PLATFORM_CHART}/values-production.yaml" \
  --set secretStore.enabled=true --set-string secretStore.provider=vault \
  --set-string secretStore.vault.server=https://vault.example.invalid:8200 \
  --set-string secretStore.vault.auth.role=proctira-ci "${ESO_ES[@]}"
validate "proctira-platform production + DNS-01 ClusterIssuer" platform \
  -f "${PLATFORM_CHART}/values-production.yaml" \
  --set certManager.clusterIssuer.enabled=true \
  --set-string certManager.clusterIssuer.email=ops@example.invalid \
  --set-string certManager.clusterIssuer.dns01.hostedZoneID=Z0000000000000000000 \
  --set-string certManager.clusterIssuer.dns01.role.roleArn=arn:aws:iam::000000000000:role/ci-dns01

echo "kubeconform-check: ${renders} renders validated, ${failures} failed"
[[ "$failures" -eq 0 ]] || die "FAIL"
echo "kubeconform-check: PASS"

#!/usr/bin/env bash
# =============================================================================
# P0-12 / G-501 / W1-OPS-21 — Local + CI helm template dry-run
# =============================================================================
# Proves deploy.yml chart paths exist and render without a live cluster.
# Also asserts application probe handlers still expose the paths Helm / Docker
# HEALTHCHECK expect (W1-OPS-21), so app-only probe edits fail closed in CI.
# No secrets: only ci-placeholder values for umbrella template stubs.
#
# Usage (repo root):
#   ./tools/scripts/helm-template-check.sh
#
# Requires: helm >= 3.14 (azure/setup-helm@v4 in CI).
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

SERVICE_CHART=./infrastructure/helm/proctira-service
PLATFORM_CHART=./infrastructure/helm/proctira-platform

die() {
  echo "helm-template-check: $*" >&2
  exit 1
}

assert_deployment_hardening() {
  local rendered="$1"
  local label="$2"
  local expected="$3"
  local deployments
  deployments="$(grep -c '^kind: Deployment$' "$rendered" || true)"
  [[ "$deployments" -eq "$expected" ]] \
    || die "${label}: expected ${expected} Deployments, got ${deployments}"

  local marker count
  for marker in \
    'automountServiceAccountToken: false' \
    'runAsNonRoot: true' \
    'seccompProfile:' \
    'allowPrivilegeEscalation: false' \
    'readOnlyRootFilesystem: true' \
    'mountPath: /tmp'; do
    count="$(grep -c "$marker" "$rendered" || true)"
    [[ "$count" -ge "$deployments" ]] \
      || die "${label}: hardening marker '${marker}' covers ${count}/${deployments} Deployments"
  done
}

# Require a string literal route in an app source file (W1-OPS-21).
assert_app_route() {
  local file="$1"
  local route="$2"
  local label="$3"
  [[ -f "$file" ]] || die "missing ${file} (${label})"
  grep -qE "['\"]${route}['\"]" "$file" \
    || die "${label}: ${file} must still register '${route}' (W1-OPS-21)"
}

command -v helm >/dev/null 2>&1 || die "helm not found on PATH (install Helm v3.14+)"

# --- Path alignment with .github/workflows/deploy.yml -------------------------
[[ -f "${SERVICE_CHART}/Chart.yaml" ]] || die "missing ${SERVICE_CHART}/Chart.yaml (deploy.yml chart path)"
[[ -f "${PLATFORM_CHART}/Chart.yaml" ]] || die "missing ${PLATFORM_CHART}/Chart.yaml"
for env in development staging production; do
  [[ -f "${SERVICE_CHART}/values-${env}.yaml" ]] || die "missing ${SERVICE_CHART}/values-${env}.yaml"
done

mapfile -t K8S_BASE_DEPLOYMENTS < <(find ./infrastructure/k8s/base -mindepth 2 -maxdepth 2 -name deployment.yaml -print | sort)
[[ "${#K8S_BASE_DEPLOYMENTS[@]}" -eq 11 ]] \
  || die "expected 11 Kustomize base Deployments, got ${#K8S_BASE_DEPLOYMENTS[@]}"
for deployment in "${K8S_BASE_DEPLOYMENTS[@]}"; do
  assert_deployment_hardening "$deployment" "$deployment" 1
done

# Historical / wrong paths must NOT be what deploy expects
if [[ -d ./infrastructure/helm/openemis-platform ]]; then
  echo "WARN: legacy openemis-platform dir still present; deploy uses proctira-service" >&2
fi
if [[ -d ./infrastructure/helm/proctira && ! -f ./infrastructure/helm/proctira/Chart.yaml ]]; then
  die "ambiguous infrastructure/helm/proctira without Chart.yaml"
fi

# --- W1-OPS-21: app handlers must still expose chart / HEALTHCHECK probe paths -
echo "==> W1-OPS-21 app probe contract sources"
assert_app_route apps/api-gateway/src/plugins/health.ts '/health' 'api-gateway legacy/thin-chart'
assert_app_route apps/api-gateway/src/plugins/health.ts '/health/live' 'api-gateway liveness'
assert_app_route apps/api-gateway/src/plugins/health.ts '/health/ready' 'api-gateway readiness'
assert_app_route apps/etl-worker/src/server.ts '/health' 'etl-worker legacy'
assert_app_route apps/etl-worker/src/server.ts '/health/live' 'etl-worker liveness'
assert_app_route apps/etl-worker/src/server.ts '/health/ready' 'etl-worker readiness'
[[ -f apps/web/src/app/api/health/route.ts ]] \
  || die "missing apps/web/src/app/api/health/route.ts (web probe)"
grep -q 'export async function GET' apps/web/src/app/api/health/route.ts \
  || die "web /api/health route must export GET (W1-OPS-21)"
# Deploy Dockerfiles HEALTHCHECK paths (thin chart + compose parity)
for df in \
  apps/api-gateway/Dockerfile \
  infrastructure/docker/Dockerfile.api-gateway \
  Dockerfile.fastify-base \
  apps/etl-worker/Dockerfile \
  infrastructure/docker/Dockerfile.etl-worker; do
  [[ -f "$df" ]] || die "missing ${df}"
  grep -q '/health' "$df" || die "${df} HEALTHCHECK must probe /health (W1-OPS-21)"
done
for df in \
  apps/web/Dockerfile \
  infrastructure/docker/Dockerfile.web \
  infrastructure/docker/Dockerfile.nextjs-app \
  Dockerfile.web-base; do
  [[ -f "$df" ]] || die "missing ${df}"
  grep -q '/api/health' "$df" || die "${df} HEALTHCHECK must probe /api/health (W1-OPS-21)"
done
echo "OK app + Dockerfile probe contracts (W1-OPS-21)"

echo "==> lint ${SERVICE_CHART}"
helm lint "${SERVICE_CHART}"

echo "==> template proctira-service (deploy.yml shape)"
for SERVICE in api-gateway web student; do
  out="$(mktemp)"
  # Same owner-qualified repository deploy.yml pushes (namespace lowercased).
  IMAGE_REPOSITORY="$(bash tools/scripts/image-repository.sh ghcr.io Example-Owner "$SERVICE")"
  helm template "proctira-${SERVICE}" "${SERVICE_CHART}" \
    --namespace "proctira-staging" \
    --set image.repository="${IMAGE_REPOSITORY}" \
    --set image.tag="sha-ci" \
    --set environment=staging \
    --set service.name="${SERVICE}" \
    --values "${SERVICE_CHART}/values-staging.yaml" \
    >"$out"
  grep -q "name: proctira-${SERVICE}" "$out" || die "missing release name proctira-${SERVICE}"
  grep -F -q "${IMAGE_REPOSITORY}:sha-ci" "$out" || die "image must be ${IMAGE_REPOSITORY}:sha-ci"
  grep -q "kind: Deployment" "$out" || die "missing Deployment for ${SERVICE}"
  grep -q "readOnlyRootFilesystem: true" "$out" || die "missing readOnlyRootFilesystem (${SERVICE})"
  grep -q "runAsNonRoot: true" "$out" || die "missing runAsNonRoot (${SERVICE})"
  assert_deployment_hardening "$out" "proctira-${SERVICE}" 1
  grep -q "kind: ServiceAccount" "$out" || die "missing ServiceAccount (${SERVICE})"
  grep -q "kind: PodDisruptionBudget" "$out" || die "missing PDB (${SERVICE})"
  grep -q "kind: NetworkPolicy" "$out" || die "missing NetworkPolicy (${SERVICE})"
  if [[ "$SERVICE" == "web" ]]; then
    grep -q "path: /api/health" "$out" || die "web probe should be /api/health"
  else
    grep -q "path: /health" "$out" || die "${SERVICE} probe should be /health"
  fi
  rm -f "$out"
  echo "OK proctira-${SERVICE}"
done

echo "==> production profile (HPA + ExternalSecret + authenticated metrics)"
out="$(mktemp)"
helm template proctira-api-gateway "${SERVICE_CHART}" \
  --namespace proctira-production \
  --set service.name=api-gateway \
  --set image.tag=sha-ci \
  --set externalSecret.enabled=true \
  --set externalSecret.secretStoreRef.name=ci-store \
  --values "${SERVICE_CHART}/values-production.yaml" \
  >"$out"
grep -q "kind: HorizontalPodAutoscaler" "$out" || die "missing HPA"
grep -q "kind: ExternalSecret" "$out" || die "missing ExternalSecret"
grep -q "name: proctira-api-gateway-env" "$out" || die "missing ExternalSecret name"
grep -q "topologySpreadConstraints" "$out" || die "missing topologySpreadConstraints"
grep -q "name: METRICS_ENABLED" "$out" || die "missing METRICS_ENABLED binding"
grep -q "name: METRICS_BEARER_TOKEN" "$out" || die "missing metrics bearer env"
grep -q "name: proctira-metrics" "$out" || die "missing metrics Secret reference"
grep -q "optional: false" "$out" || die "metrics Secret must fail closed when absent"
grep -q 'prometheus.io/path: "/metrics"' "$out" || die "scrape path must match application /metrics"
grep -q "app.kubernetes.io/name: prometheus" "$out" || die "missing Prometheus pod selector"
# PRT-T04-3: a lost node must not keep a replica away for the Kubernetes default
# 300 s unreachable/not-ready toleration (T4 drill: replacement Ready 363 s after
# the node stop). Production pods tolerate both taints for 30 s only.
node --input-type=module -e '
import { readFileSync } from "node:fs";
import { parseAllDocuments } from "yaml";
const docs = parseAllDocuments(readFileSync(process.argv[1], "utf8")).map((d) => d.toJS());
const dep = docs.find((d) => d?.kind === "Deployment");
const tol = dep?.spec?.template?.spec?.tolerations ?? [];
for (const key of ["node.kubernetes.io/unreachable", "node.kubernetes.io/not-ready"]) {
  const t = tol.find((x) => x.key === key);
  if (!t || t.operator !== "Exists" || t.effect !== "NoExecute" || t.tolerationSeconds !== 30) {
    console.error(`production Deployment must tolerate ${key} (Exists, NoExecute) for exactly 30 s; got ${JSON.stringify(t ?? null)} (PRT-T04-3)`);
    process.exit(1);
  }
}
' "$out" || die "PRT-T04-3: production node-loss tolerations missing or wrong"
rm -f "$out"

echo "==> W1-SEC-07 production metrics fail-closed render gates"
public_err="$(mktemp)"
if helm template proctira-api-gateway "${SERVICE_CHART}" \
  --namespace proctira-production \
  --set service.name=api-gateway \
  --set image.tag=sha-ci \
  --set env.METRICS_PUBLIC=1 \
  --values "${SERVICE_CHART}/values-production.yaml" \
  >/dev/null 2>"$public_err"; then
  rm -f "$public_err"
  die "W1-SEC-07: production METRICS_PUBLIC=1 must fail rendering"
fi
grep -q "METRICS_PUBLIC=1 is forbidden" "$public_err" \
  || die "W1-SEC-07: public-mode failure must be explicit"
rm -f "$public_err"

missing_token_err="$(mktemp)"
if helm template proctira-api-gateway "${SERVICE_CHART}" \
  --namespace proctira-production \
  --set service.name=api-gateway \
  --set image.tag=sha-ci \
  --set-string metrics.bearerTokenSecret.name= \
  --values "${SERVICE_CHART}/values-production.yaml" \
  >/dev/null 2>"$missing_token_err"; then
  rm -f "$missing_token_err"
  die "W1-SEC-07: production metrics without bearer Secret must fail rendering"
fi
grep -q "metrics.bearerTokenSecret.name" "$missing_token_err" \
  || die "W1-SEC-07: missing bearer failure must be explicit"
rm -f "$missing_token_err"
echo "OK production profile + W1-SEC-07 metrics contract"
# PRC-H062 — render with the exact secret flags deploy.yml passes. Secret-bearing
# services must get an ExternalSecret and an envFrom secretRef to its target;
# services with an empty allowlist must get neither.
echo "==> PRC-H062 deploy.yml secret wiring render"
for SERVICE in api-gateway etl-worker web public-website; do
  wired_out="$(mktemp)"
  helm template "proctira-${SERVICE}" "${SERVICE_CHART}" \
    --namespace proctira-production \
    --set service.name="${SERVICE}" \
    --set image.tag=sha-ci \
    --set externalSecret.enabled=true \
    --set-string externalSecret.secretStoreRef.name=ci-store \
    --set-string externalSecret.sharedRemoteKey=proctira/production/shared \
    --values "${SERVICE_CHART}/values-production.yaml" \
    >"$wired_out"
  if [[ "$SERVICE" == "web" ]]; then
    if grep -q "kind: ExternalSecret" "$wired_out"; then
      die "PRC-H062: ${SERVICE} has no secret allowlist and must not render an ExternalSecret"
    fi
  else
    grep -q "kind: ExternalSecret" "$wired_out" \
      || die "PRC-H062: ${SERVICE} deploy render is missing its ExternalSecret"
    grep -q "name: proctira-${SERVICE}-env" "$wired_out" \
      || die "PRC-H062: ${SERVICE} deploy render does not reference its env Secret"
    grep -q "key: proctira/production/shared" "$wired_out" \
      || die "PRC-H062: ${SERVICE} ExternalSecret does not read the shared bundle"
  fi
  if [[ "$SERVICE" == "public-website" ]]; then
    grep -q "secretKey: CONTACT_WEBHOOK_URL$" "$wired_out" \
      || die "PRC-L216: public-website ExternalSecret must deliver CONTACT_WEBHOOK_URL"
  fi
  rm -f "$wired_out"
done
echo "OK PRC-H062 deploy secret wiring"

# PRC-M011 — the gateway boot policy needs Keycloak ids + non-localhost URLs.
# The thin chart must render them for api-gateway only, and skip empty values.
echo "==> PRC-M011 gateway auth env (thin chart)"
for SERVICE in api-gateway web; do
  auth_out="$(mktemp)"
  helm template "proctira-${SERVICE}" "${SERVICE_CHART}" \
    --namespace proctira-staging \
    --set service.name="${SERVICE}" \
    --set image.tag=sha-ci \
    --set gatewayAuth.keycloakIssuer=https://auth.ci.example/realms/proctira \
    --set gatewayAuth.keycloakRedirectUri=https://api.ci.example/api/v1/auth/callback \
    --set gatewayAuth.webUrl=https://app.ci.example \
    --values "${SERVICE_CHART}/values-staging.yaml" \
    >"$auth_out"
  for name in KEYCLOAK_ISSUER KEYCLOAK_CLIENT_ID KEYCLOAK_REDIRECT_URI NEXT_PUBLIC_WEB_URL; do
    if [[ "$SERVICE" == "api-gateway" ]]; then
      grep -q "name: ${name}$" "$auth_out" || die "PRC-M011: api-gateway render missing ${name}"
    elif grep -q "name: ${name}$" "$auth_out"; then
      die "PRC-M011: ${name} must render only for api-gateway (got it on ${SERVICE})"
    fi
  done
  if grep -q "name: KEYCLOAK_REALM$" "$auth_out"; then
    die "PRC-M011: empty gatewayAuth values must not render (${SERVICE})"
  fi
  rm -f "$auth_out"
done
echo "OK PRC-M011 gateway auth env"

# prod-readiness (PR (a)) — thin chart production hardening contracts.
echo "==> thin chart: digest, preStop drain, gateway network env, ingress, ESO v1, datastore egress"
thin_render() {
  local service="$1"
  shift
  helm template "proctira-${service}" "${SERVICE_CHART}" \
    --namespace proctira-production \
    --set service.name="${service}" \
    --set image.tag=sha-ci \
    "$@"
}
thin_out="$(mktemp)"
ci_digest="sha256:$(printf '0123456789abcdef%.0s' 1 2 3 4)"
thin_render api-gateway --set-string image.digest="${ci_digest}" \
  --values "${SERVICE_CHART}/values-production.yaml" >"$thin_out"
grep -qF "image: \"ghcr.io/owner/proctira/api-gateway@${ci_digest}\"" "$thin_out" \
  || die "image.digest must render repository@digest"
! grep -q 'api-gateway:sha-ci' "$thin_out" || die "image.digest must replace the tag"
if thin_render api-gateway --set-string image.digest=sha256:short >/dev/null 2>&1; then
  die "a malformed image.digest must fail rendering"
fi
for service in api-gateway web registration-portal public-website; do
  for env_name in staging production; do
    thin_render "$service" --values "${SERVICE_CHART}/values-${env_name}.yaml" >"$thin_out"
    deployments="$(grep -c '^kind: Deployment$' "$thin_out" || true)"
    prestops="$(grep -c 'command: \["sh", "-c", "sleep 10"\]' "$thin_out" || true)"
    [[ "$prestops" -eq "$deployments" && "$deployments" -ge 1 ]] \
      || die "${service}/${env_name}: preStop sleep on ${prestops}/${deployments} Deployments"
    if grep -q '^kind: Ingress$' "$thin_out"; then
      die "${service}/${env_name}: Ingress must stay off until owner DNS/TLS inputs exist"
    fi
    if [[ "$service" == "api-gateway" ]]; then
      grep -q '^apiVersion: external-secrets.io/v1$' "$thin_out" \
        && die "${service}/${env_name}: ExternalSecret must not render while externalSecret.enabled=false"
    else
      grep -q 'path: /api/ready' "$thin_out" || die "${service}/${env_name}: readiness must probe /api/ready (PRC-L335)"
      grep -q 'path: /api/health' "$thin_out" || die "${service}/${env_name}: liveness must stay /api/health"
    fi
    for name in CORS_ORIGINS TRUSTED_PROXY_CIDRS; do
      grep -q "name: ${name}$" "$thin_out" \
        && die "${service}/${env_name}: empty gatewayNetwork must not render ${name}"
    done
  done
done
thin_render web --values "${SERVICE_CHART}/values-production.yaml" >"$thin_out"
grep -A1 'name: GATEWAY_URL$' "$thin_out" | grep -q 'value: "http://proctira-api-gateway"' \
  || die "web must default GATEWAY_URL to the in-namespace gateway Service (PRC-L335)"
thin_render web --values "${SERVICE_CHART}/values-production.yaml" \
  --set-string env.GATEWAY_URL=http://override >"$thin_out"
[[ "$(grep -c 'name: GATEWAY_URL$' "$thin_out")" -eq 1 ]] || die "env.GATEWAY_URL must replace the profile default"
thin_render api-gateway --set preStopSleepSeconds=0 >"$thin_out"
! grep -q 'preStop:' "$thin_out" || die "preStopSleepSeconds=0 must disable the hook"
if thin_render api-gateway --set preStopSleepSeconds=15 --set terminationGracePeriodSeconds=30 >/dev/null 2>&1; then
  die "terminationGracePeriodSeconds < preStopSleepSeconds + 20 must fail rendering"
fi
for service in api-gateway web; do
  thin_render "$service" --values "${SERVICE_CHART}/values-staging.yaml" \
    --set-string gatewayNetwork.corsOrigins=https://app.ci.example \
    --set-string gatewayNetwork.trustedProxyCidrs=10.244.0.0/16 >"$thin_out"
  for name in CORS_ORIGINS TRUSTED_PROXY_CIDRS; do
    if [[ "$service" == "api-gateway" ]]; then
      grep -q "name: ${name}$" "$thin_out" || die "PRC-M524/M012: api-gateway render missing ${name}"
    elif grep -q "name: ${name}$" "$thin_out"; then
      die "PRC-M524/M012: ${name} must render only for api-gateway (got it on ${service})"
    fi
  done
done
thin_render api-gateway --values "${SERVICE_CHART}/values-production.yaml" \
  --set externalSecret.enabled=true --set-string externalSecret.secretStoreRef.name=ci-store >"$thin_out"
grep -q '^apiVersion: external-secrets.io/v1$' "$thin_out" || die "ExternalSecret apiVersion must default to external-secrets.io/v1"
thin_render api-gateway --values "${SERVICE_CHART}/values-production.yaml" \
  --set externalSecret.enabled=true --set-string externalSecret.secretStoreRef.name=ci-store \
  --set-string externalSecret.apiVersion=external-secrets.io/v1beta1 >"$thin_out"
grep -q '^apiVersion: external-secrets.io/v1beta1$' "$thin_out" || die "externalSecret.apiVersion override must render"
example="${SERVICE_CHART}/ci/values-ingress-example.yaml"
thin_render public-website --values "${SERVICE_CHART}/values-production.yaml" --values "$example" >"$thin_out"
[[ "$(grep -c '^kind: Ingress$' "$thin_out")" -eq 2 ]] || die "public-website must render the site and /api/contact Ingresses"
grep -q 'name: proctira-public-website-contact$' "$thin_out" || die "missing public-website /api/contact Ingress"
[[ "$(grep -c 'nginx.ingress.kubernetes.io/limit-rpm: "30"' "$thin_out")" -eq 1 ]] \
  || die "PRC-L216: exactly the /api/contact Ingress must carry the edge rate limit"
[[ "$(grep -c 'secretName: proctira-example-tls-public-website$' "$thin_out")" -eq 2 ]] \
  || die "both public-website Ingresses must use the per-release TLS Secret <prefix>-public-website"
[[ "$(grep -c 'cert-manager.io/cluster-issuer: "letsencrypt-prod"' "$thin_out")" -eq 1 ]] \
  || die "only the site Ingress may carry the cluster-issuer annotation (not /api/contact)"
# PRT-T07-2: the site Ingress opts into the blackbox-ingress probe at the
# readiness path; the POST-only /api/contact Ingress is not probed.
[[ "$(grep -c 'prometheus.io/probe: "true"' "$thin_out")" -eq 1 ]] \
  || die "PRT-T07-2: exactly the public-website site Ingress must carry prometheus.io/probe"
grep -q 'prometheus.io/probe-path: "/api/ready"$' "$thin_out" \
  || die "PRT-T07-2: public-website probe path must be its readiness path /api/ready"
for cidr_port in '10.20.1.0/24:5432' '10.20.2.0/24:6379'; do
  grep -q "cidr: ${cidr_port%%:*}$" "$thin_out" || die "PRC-M522: datastore egress ${cidr_port%%:*} missing"
  grep -q "port: ${cidr_port##*:}$" "$thin_out" || die "PRC-M522: datastore egress port ${cidr_port##*:} missing"
done
thin_render web --values "${SERVICE_CHART}/values-production.yaml" --values "$example" >"$thin_out"
[[ "$(grep -c '^kind: Ingress$' "$thin_out")" -eq 1 ]] || die "web must render one Ingress from the example"
grep -q 'secretName: proctira-example-tls-web$' "$thin_out" || die "web Ingress must use the per-release TLS Secret"
web_tls="$(grep -o 'secretName: proctira-example-tls.*' "$thin_out" || true)"
thin_render api-gateway --values "${SERVICE_CHART}/values-production.yaml" --values "$example" >"$thin_out"
gw_tls="$(grep -o 'secretName: proctira-example-tls.*' "$thin_out" || true)"
grep -q 'prometheus.io/probe: "true"$' "$thin_out" || die "PRT-T07-2: api-gateway Ingress must opt into the endpoint probe"
grep -q 'prometheus.io/probe-path: "/health/ready"$' "$thin_out" \
  || die "PRT-T07-2: api-gateway probe path must be its readiness path /health/ready"
[[ -n "$gw_tls" && "$gw_tls" != "$web_tls" ]] \
  || die "two services must render different TLS Secret names (cert-manager: one Certificate per Secret)"
thin_render web --values "${SERVICE_CHART}/values-production.yaml" --values "$example" >"$thin_out"
! grep -q 'limit-rpm' "$thin_out" || die "PRC-L216: the edge rate limit is for public-website only"
thin_render registration-portal --values "${SERVICE_CHART}/values-production.yaml" --values "$example" >"$thin_out"
! grep -q '^kind: Ingress$' "$thin_out" || die "a service without ingress.hosts entry must not render an Ingress"
if thin_render web --values "$example" --set-string ingress.tls.secretName= >/dev/null 2>&1; then
  die "Ingress with TLS on and no secretName must fail rendering"
fi
rm -f "$thin_out"
echo "OK thin chart production hardening (digest, preStop, gateway network, ingress, ESO v1, datastore egress)"

echo "==> lint + template ${PLATFORM_CHART}"
# PRC-L182: lint is blocking — helm lint exits non-zero only on errors
# ([ERROR]); informational/warning findings (icon etc.) still pass.
helm lint "${PLATFORM_CHART}"

# PRC-M623 (N2): staging/development renders use the chart-managed Secret, so
# they must set the PHI retention URL (the CronJob template `required`s it).
PHI_URL_SET=(--set secrets.phiRetentionDatabaseUrl=postgresql://ci:ci@localhost:5432/ci)

# Base values are intentionally non-destructive: DR jobs require an explicit
# environment overlay, but all canonical Deployments must still render hardened.
base_platform_out="$(mktemp)"
helm template proctira "${PLATFORM_CHART}" \
  --namespace proctira-base \
  >"$base_platform_out"
assert_deployment_hardening "$base_platform_out" "platform base" 8
[[ "$(grep -c '^kind: CronJob$' "$base_platform_out" || true)" -eq 0 ]] \
  || die "platform base must not render DR CronJobs without an environment overlay"
rm -f "$base_platform_out"

platform_out="$(mktemp)"
helm template proctira "${PLATFORM_CHART}" \
  --namespace proctira-staging \
  --set global.environment=staging \
  --set secrets.jwtSecret=ci-placeholder \
  --set secrets.databaseUrl=postgresql://ci:ci@localhost:5432/ci \
  "${PHI_URL_SET[@]}" \
  -f "${PLATFORM_CHART}/values-staging.yaml" \
  >"$platform_out"
[[ -s "$platform_out" ]] || die "empty platform template output"
grep -Eq "proctira-platform|api-gateway|kind: Deployment" "$platform_out" || die "platform render missing expected content"
assert_deployment_hardening "$platform_out" "platform staging" 8

# Render every lab-only split service once so disabled templates cannot drift
# from the same security baseline unnoticed.
split_out="$(mktemp)"
helm template proctira "${PLATFORM_CHART}" \
  --namespace proctira-lab \
  -f "${PLATFORM_CHART}/values-development.yaml" \
  "${PHI_URL_SET[@]}" \
  --set topology.mode=split \
  --set studentService.enabled=true \
  --set assessmentService.enabled=true \
  --set examinationService.enabled=true \
  >"$split_out"
assert_deployment_hardening "$split_out" "platform split lab" 11
rm -f "$split_out"

# G-707 — DR CronJobs
cron_count="$(grep -c '^kind: CronJob$' "$platform_out" || true)"
[[ "$cron_count" -ge 2 ]] || die "expected >=2 CronJobs, got ${cron_count}"
grep -Eq 'name: proctira-proctira-platform-pg-backup|name: proctira-pg-backup|pg-backup$' "$platform_out" \
  || die "missing pg-backup CronJob"
grep -q 'phi-retention' "$platform_out" || die "missing phi-retention"
grep -q 'RETENTION_DRY_RUN' "$platform_out" || die "missing RETENTION_DRY_RUN"
# W1-OPS-19 — staging/sandbox must set explicit dry-run (RETENTION_DRY_RUN=1)
awk '
  /name: RETENTION_DRY_RUN/ { found=1; next }
  found && /value:/ {
    if ($0 !~ /value: "1"/) { exit 2 }
    exit 0
  }
' "$platform_out" || die "W1-OPS-19: staging phi-retention must set RETENTION_DRY_RUN=\"1\" (explicit sandbox dry-run)"
grep -q 'KEYCLOAK_CLIENT_ID: "proctira-gateway"' "$platform_out" \
  || die "PRC-M011: staging platform ConfigMap must declare KEYCLOAK_CLIENT_ID"
grep -q 'kind: PersistentVolumeClaim' "$platform_out" || die "missing PVC"
grep -q 'dr-tools' "$platform_out" || die "missing dr-tools"

# W1-OPS-19 — production must enforce deletion (RETENTION_DRY_RUN=0); unset apply fails closed
echo "==> W1-OPS-19 production PHI retention enforce"
prod_out="$(mktemp)"
helm template proctira "${PLATFORM_CHART}" \
  --namespace proctira-production \
  --set global.environment=production \
  --set secrets.jwtSecret=ci-placeholder \
  --set secrets.databaseUrl=postgresql://ci:ci@localhost:5432/ci \
  -f "${PLATFORM_CHART}/values-production.yaml" \
  >"$prod_out"
assert_deployment_hardening "$prod_out" "platform production" 8
awk '
  /name: RETENTION_DRY_RUN/ { found=1; next }
  found && /value:/ {
    if ($0 !~ /value: "0"/) { exit 2 }
    exit 0
  }
' "$prod_out" || die "W1-OPS-19: production phi-retention must set RETENTION_DRY_RUN=\"0\" (enforce deletion)"
rm -f "$prod_out"

unset_out="$(mktemp)"
if helm template proctira "${PLATFORM_CHART}" \
  --namespace proctira-production \
  --set global.environment=production \
  --set secrets.jwtSecret=ci-placeholder \
  --set secrets.databaseUrl=postgresql://ci:ci@localhost:5432/ci \
  --set dr.phiRetention.apply=null \
  -f "${PLATFORM_CHART}/values-production.yaml" \
  >"$unset_out" 2>"${unset_out}.err"; then
  rm -f "$unset_out" "${unset_out}.err"
  die "W1-OPS-19: production with unset dr.phiRetention.apply must fail closed"
fi
grep -Eqi 'W1-OPS-19|dr.phiRetention.apply' "${unset_out}.err" \
  || die "W1-OPS-19: expected fail message mentioning apply when unset"
rm -f "$unset_out" "${unset_out}.err"
echo "OK W1-OPS-19 PHI retention (prod enforce + unset refuse)"

# PRC-M623 — the retention CronJob reads its own RLS-bound credential, never the
# BYPASSRLS backup key; configuring both to the same key fails closed.
echo "==> PRC-M623 PHI retention credential split"
split_dr_out="$(mktemp)"
helm template proctira "${PLATFORM_CHART}" \
  --namespace proctira-staging \
  -f "${PLATFORM_CHART}/values-staging.yaml" \
  "${PHI_URL_SET[@]}" \
  >"$split_dr_out"
cron_db_key() {
  # Print the DATABASE_URL secretKeyRef key of the CronJob whose name ends in $2.
  awk -v suffix="$2" '
    /^kind: / { kind=$2 }
    kind == "CronJob" && /^  name: / { name=$2 }
    kind == "CronJob" && name ~ (suffix "$") && /- name: DATABASE_URL$/ { want=1; next }
    want && /key: / { print $2; exit }
  ' "$1"
}
retention_key="$(cron_db_key "$split_dr_out" phi-retention)"
backup_key="$(cron_db_key "$split_dr_out" pg-backup)"
rm -f "$split_dr_out"
[[ "$retention_key" == "PHI_RETENTION_DATABASE_URL" ]] \
  || die "PRC-M623: phi-retention CronJob must read PHI_RETENTION_DATABASE_URL (got '${retention_key}')"
[[ "$backup_key" == "BACKUP_DATABASE_URL" ]] \
  || die "PRC-M623: pg-backup CronJob must read BACKUP_DATABASE_URL (got '${backup_key}')"
shared_out="$(mktemp)"
if helm template proctira "${PLATFORM_CHART}" \
  --namespace proctira-staging \
  --set dr.phiRetention.databaseUrlSecretKey=BACKUP_DATABASE_URL \
  -f "${PLATFORM_CHART}/values-staging.yaml" \
  "${PHI_URL_SET[@]}" \
  >"$shared_out" 2>"${shared_out}.err"; then
  rm -f "$shared_out" "${shared_out}.err"
  die "PRC-M623: retention sharing the backup secret key must fail closed"
fi
grep -q 'PRC-M623' "${shared_out}.err" \
  || die "PRC-M623: expected fail message naming PRC-M623 when keys are shared"
rm -f "$shared_out" "${shared_out}.err"
echo "OK PRC-M623 PHI retention credential split (own key + shared-key refuse)"

# PRC-M623 (N2) — a chart-managed Secret without the retention URL value used
# to render cleanly; the CronJob pod then failed with CreateContainerConfigError.
echo "==> PRC-M623 PHI retention secret value required (chart-managed Secret)"
expect_render_fail() {
  local label="$1" pattern="$2"
  shift 2
  local err
  err="$(mktemp)"
  if helm template proctira "${PLATFORM_CHART}" --namespace proctira-staging \
    -f "${PLATFORM_CHART}/values-staging.yaml" "$@" >/dev/null 2>"$err"; then
    rm -f "$err"
    die "PRC-M623: ${label} must fail rendering"
  fi
  grep -Eq "$pattern" "$err" || die "PRC-M623: ${label} failed for the wrong reason: $(cat "$err")"
  rm -f "$err"
}
expect_render_fail "chart-managed Secret without secrets.phiRetentionDatabaseUrl" \
  'PRC-M623: secrets.phiRetentionDatabaseUrl is required'
expect_render_fail "chart-managed Secret with a non-default retention key" \
  'PRC-M623: with a chart-managed Secret, dr.phiRetention.databaseUrlSecretKey must be PHI_RETENTION_DATABASE_URL' \
  "${PHI_URL_SET[@]}" --set dr.phiRetention.databaseUrlSecretKey=OTHER_RETENTION_URL
phi_secret_out="$(mktemp)"
helm template proctira "${PLATFORM_CHART}" --namespace proctira-staging \
  -f "${PLATFORM_CHART}/values-staging.yaml" "${PHI_URL_SET[@]}" >"$phi_secret_out"
awk '/^kind: Secret$/ { s=1 } /^---/ { s=0 } s && /^  PHI_RETENTION_DATABASE_URL: / { found=1 } END { exit !found }' "$phi_secret_out" \
  || die "PRC-M623: chart-managed Secret must carry PHI_RETENTION_DATABASE_URL when the value is set"
# Retention disabled: no CronJob, so no value is required.
helm template proctira "${PLATFORM_CHART}" --namespace proctira-staging \
  -f "${PLATFORM_CHART}/values-staging.yaml" --set dr.phiRetention.enabled=false >"$phi_secret_out" \
  || die "PRC-M623: dr.phiRetention.enabled=false must render without secrets.phiRetentionDatabaseUrl"
! grep -q 'phi-retention' "$phi_secret_out" || die "PRC-M623: disabled retention must not render the CronJob"
# existingSecret: the chart cannot see the key; check-phi-retention-secret-key.sh
# verifies it in the cluster before deploy.
helm template proctira "${PLATFORM_CHART}" --namespace proctira-staging \
  -f "${PLATFORM_CHART}/values-staging.yaml" --set secrets.existingSecret=ops-secrets >"$phi_secret_out" \
  || die "PRC-M623: secrets.existingSecret must render without secrets.phiRetentionDatabaseUrl"
rm -f "$phi_secret_out"
echo "OK PRC-M623 PHI retention secret value (required when chart-managed; existingSecret checked pre-deploy)"

# W1-OPS-04 — production backups require encrypt + offsite + object-lock (fail closed)
echo "==> W1-OPS-04 production backup encrypt/offsite gate"
bash "$ROOT/tools/scripts/check-backup-prod-gate.sh"
prod_backup_out="$(mktemp)"
helm template proctira "${PLATFORM_CHART}" \
  --namespace proctira-production \
  --set global.environment=production \
  --set secrets.jwtSecret=ci-placeholder \
  --set secrets.databaseUrl=postgresql://ci:ci@localhost:5432/ci \
  -f "${PLATFORM_CHART}/values-production.yaml" \
  >"$prod_backup_out"
grep -q 'BACKUP_ENCRYPT' "$prod_backup_out" \
  || die "W1-OPS-04: production pg-backup CronJob must set BACKUP_ENCRYPT"
grep -q 'BACKUP_OFFSITE_URI' "$prod_backup_out" \
  || die "W1-OPS-04: production pg-backup CronJob must set BACKUP_OFFSITE_URI"
grep -q 'BACKUP_REQUIRE_OFFSITE' "$prod_backup_out" \
  || die "W1-OPS-04: production pg-backup CronJob must set BACKUP_REQUIRE_OFFSITE"
grep -q 'BACKUP_S3_OBJECT_LOCK_MODE' "$prod_backup_out" \
  || die "W1-OPS-04: production pg-backup CronJob must set Object Lock mode"
grep -q 's3://proctira-prod-pg-backups/logical/' "$prod_backup_out" \
  || die "W1-OPS-04: production render must include documented offsite URI"
# PRC-L383: assert rendered env *values* on the pg-backup container, not text.
python3 - "$prod_backup_out" <<'PY' || die "W1-OPS-04: production pg-backup env contract failed (PRC-L383)"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1], encoding="utf-8")) if d]
jobs = [d for d in docs if d.get("kind") == "CronJob"
        and any(c.get("name") == "pg-backup" for c in
                d["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"])]
if len(jobs) != 1:
    sys.exit(f"expected exactly one pg-backup CronJob, found {len(jobs)}")
c = next(c for c in jobs[0]["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"]
         if c.get("name") == "pg-backup")
env = {e["name"]: e for e in c.get("env", [])}
errs = []
if env.get("BACKUP_ENCRYPT", {}).get("value") != "1":
    errs.append("BACKUP_ENCRYPT must be \"1\"")
if "secretKeyRef" not in (env.get("BACKUP_AGE_RECIPIENT", {}).get("valueFrom") or {}):
    errs.append("BACKUP_AGE_RECIPIENT must come from a secretKeyRef")
if env.get("BACKUP_REQUIRE_OFFSITE", {}).get("value") != "1":
    errs.append("BACKUP_REQUIRE_OFFSITE must be \"1\"")
if "BACKUP_ALLOW_PLAINTEXT" in env:
    errs.append("BACKUP_ALLOW_PLAINTEXT must not be set in production")
for e in errs:
    print(f"helm-template-check: {e}", file=sys.stderr)
sys.exit(1 if errs else 0)
PY
rm -f "$prod_backup_out"

no_encrypt_err="$(mktemp)"
if helm template proctira "${PLATFORM_CHART}" \
  --namespace proctira-production \
  --set global.environment=production \
  --set secrets.jwtSecret=ci-placeholder \
  --set secrets.databaseUrl=postgresql://ci:ci@localhost:5432/ci \
  --set dr.backup.encrypt.enabled=false \
  -f "${PLATFORM_CHART}/values-production.yaml" \
  >/dev/null 2>"$no_encrypt_err"; then
  rm -f "$no_encrypt_err"
  die "W1-OPS-04: production with encrypt.enabled=false must fail closed"
fi
grep -Eqi 'W1-OPS-04|encrypt' "$no_encrypt_err" \
  || die "W1-OPS-04: expected fail message mentioning encrypt when disabled"
rm -f "$no_encrypt_err"

no_offsite_err="$(mktemp)"
if helm template proctira "${PLATFORM_CHART}" \
  --namespace proctira-production \
  --set global.environment=production \
  --set secrets.jwtSecret=ci-placeholder \
  --set secrets.databaseUrl=postgresql://ci:ci@localhost:5432/ci \
  --set dr.backup.offsite.enabled=false \
  -f "${PLATFORM_CHART}/values-production.yaml" \
  >/dev/null 2>"$no_offsite_err"; then
  rm -f "$no_offsite_err"
  die "W1-OPS-04: production with offsite.enabled=false must fail closed"
fi
grep -Eqi 'W1-OPS-04|offsite' "$no_offsite_err" \
  || die "W1-OPS-04: expected fail message mentioning offsite when disabled"
rm -f "$no_offsite_err"
echo "OK W1-OPS-04 backup encrypt/offsite (prod require + disable refuse)"

# PRC-M599 — staging/production renders must refuse mutable or default image
# tags (global.requireImmutableImageTags). Default chart renders are unaffected.
echo "==> PRC-M599 production/staging immutable image tag guard"
for bad_tag in latest 1.0.0 ""; do
  m599_err="$(mktemp)"
  if helm template proctira "${PLATFORM_CHART}" \
    --namespace proctira-production \
    --set global.environment=production \
    --set secrets.jwtSecret=ci-placeholder \
    --set secrets.databaseUrl=postgresql://ci:ci@localhost:5432/ci \
    -f "${PLATFORM_CHART}/values-production.yaml" \
    --set-string apiGateway.image.tag="${bad_tag}" \
    >/dev/null 2>"$m599_err"; then
    rm -f "$m599_err"
    die "PRC-M599: production render with apiGateway.image.tag='${bad_tag}' must fail"
  fi
  grep -q 'PRC-M599' "$m599_err" \
    || die "PRC-M599: expected a PRC-M599 failure for tag '${bad_tag}', got: $(cat "$m599_err")"
  rm -f "$m599_err"
done
m599_err="$(mktemp)"
if helm template proctira "${PLATFORM_CHART}" \
  --namespace proctira-staging \
  --set global.environment=staging \
  --set secrets.jwtSecret=ci-placeholder \
  --set secrets.databaseUrl=postgresql://ci:ci@localhost:5432/ci \
  -f "${PLATFORM_CHART}/values-staging.yaml" \
  "${PHI_URL_SET[@]}" \
  --set-string etlWorker.image.tag=latest \
  >/dev/null 2>"$m599_err"; then
  rm -f "$m599_err"
  die "PRC-M599: staging render with etlWorker.image.tag=latest must fail"
fi
grep -q 'PRC-M599' "$m599_err" || die "PRC-M599: expected a PRC-M599 failure for staging latest"
rm -f "$m599_err"
for env_name in production staging; do
  for good_tag in sha-0123456789abcdef0123456789abcdef01234567 0123abc-20260101000000; do
    helm template proctira "${PLATFORM_CHART}" \
      --namespace "proctira-${env_name}" \
      --set global.environment="${env_name}" \
      --set secrets.jwtSecret=ci-placeholder \
      --set secrets.databaseUrl=postgresql://ci:ci@localhost:5432/ci \
      -f "${PLATFORM_CHART}/values-${env_name}.yaml" \
      "${PHI_URL_SET[@]}" \
      --set-string apiGateway.image.tag="${good_tag}" \
      --set-string etlWorker.image.tag="${good_tag}" \
      --set-string dr.image.tag="${good_tag}" \
      >/dev/null || die "PRC-M599: ${env_name} render with immutable tag ${good_tag} must pass"
  done
done
echo "OK PRC-M599 immutable image tags (prod/staging refuse latest/appVersion/empty; sha + CI tags pass)"

# prod-readiness (PR (a)) Track 2 — secrets-manager switch (off by default).
echo "==> platform secrets manager switch (ClusterSecretStore aws|vault + ExternalSecret)"
eso_out="$(mktemp)"
for overlay in "" "-f ${PLATFORM_CHART}/values-workers-only.yaml"; do
  # shellcheck disable=SC2086
  helm template proctira "${PLATFORM_CHART}" --namespace proctira-production \
    -f "${PLATFORM_CHART}/values-production.yaml" $overlay >"$eso_out"
  grep -Eq '^kind: (ClusterSecretStore|ExternalSecret)$' "$eso_out" \
    && die "secretStore / secrets.externalSecret must render nothing by default"
  [[ "$(grep -c 'command: \["sh", "-c", "sleep 10"\]' "$eso_out")" -eq 2 ]] \
    || die "etl-worker and exam-document-worker must carry the preStop drain"
done
ESO_AWS=(--set secretStore.enabled=true --set-string secretStore.aws.region=ap-south-1
  --set-string secretStore.aws.roleArn=arn:aws:iam::000000000000:role/ci-eso-reader)
ESO_VAULT=(--set secretStore.enabled=true --set-string secretStore.provider=vault
  --set-string secretStore.vault.server=https://vault.ci.example:8200
  --set-string secretStore.vault.auth.role=proctira-ci)
ESO_ES=(--set secrets.externalSecret.enabled=true
  --set-string secrets.externalSecret.remoteKey=proctira/production/platform)
helm template proctira "${PLATFORM_CHART}" --namespace proctira-production \
  -f "${PLATFORM_CHART}/values-production.yaml" -f "${PLATFORM_CHART}/values-workers-only.yaml" \
  "${ESO_AWS[@]}" "${ESO_ES[@]}" >"$eso_out"
python3 - "$eso_out" <<'PY' || die "Track 2: aws ClusterSecretStore / ExternalSecret contract failed"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1], encoding="utf-8")) if d]
by_kind = {}
for d in docs:
    by_kind.setdefault(d["kind"], []).append(d)
errs = []
store = (by_kind.get("ClusterSecretStore") or [None])[0]
es = (by_kind.get("ExternalSecret") or [None])[0]
if not store or store["apiVersion"] != "external-secrets.io/v1":
    errs.append("ClusterSecretStore external-secrets.io/v1 missing")
else:
    aws = store["spec"]["provider"].get("aws") or {}
    if aws.get("service") != "SecretsManager" or aws.get("region") != "ap-south-1":
        errs.append("aws provider must be SecretsManager in the configured region")
    sa_ref = ((aws.get("auth") or {}).get("jwt") or {}).get("serviceAccountRef") or {}
    if sa_ref != {"name": "proctira-secrets-reader", "namespace": "proctira-production"}:
        errs.append(f"aws auth must use the reader ServiceAccount via IRSA, got {sa_ref}")
    if store["spec"].get("conditions") != [{"namespaces": ["proctira-production"]}]:
        errs.append("ClusterSecretStore must be restricted to the release namespace")
sas = [d for d in by_kind.get("ServiceAccount", []) if d["metadata"]["name"] == "proctira-secrets-reader"]
if len(sas) != 1 or sas[0]["metadata"].get("annotations", {}).get("eks.amazonaws.com/role-arn") != "arn:aws:iam::000000000000:role/ci-eso-reader":
    errs.append("reader ServiceAccount must carry the IRSA role-arn annotation")
elif sas[0].get("automountServiceAccountToken") is not False:
    errs.append("reader ServiceAccount must not automount its token")
if not es or es["apiVersion"] != "external-secrets.io/v1":
    errs.append("ExternalSecret external-secrets.io/v1 missing")
else:
    spec = es["spec"]
    if spec["target"] != {"name": "proctira-prod-secrets", "creationPolicy": "Owner"}:
        errs.append(f"ExternalSecret must own secrets.existingSecret, got {spec['target']}")
    if spec["secretStoreRef"] != {"name": "proctira-production", "kind": "ClusterSecretStore"}:
        errs.append("ExternalSecret must read the rendered store")
    keys = sorted(d["secretKey"] for d in spec["data"])
    # PRT-T02-1: etl-worker verifies platform tokens (PRC-M030), so JWT_SECRET and
    # its rotation key are worker keys, not gateway-only keys.
    want = sorted(["BACKUP_AGE_RECIPIENT", "BACKUP_DATABASE_URL", "DATABASE_URL", "JWT_SECRET",
                   "JWT_SECRET_PREVIOUS", "KAFKA_BROKERS", "PHI_RETENTION_DATABASE_URL",
                   "RABBITMQ_URL", "REDIS_URL", "S3_ACCESS_KEY", "S3_SECRET_KEY"])
    if keys != want:
        errs.append(f"ExternalSecret keys must be the workers + DR allowlist {want}, got {keys}")
    if any(d["remoteRef"] != {"key": "proctira/production/platform", "property": d["secretKey"]} for d in spec["data"]):
        errs.append("each key must map to the same-named property of remoteKey")
    if "dataFrom" in spec:
        errs.append("ExternalSecret must not extract the whole provider object (dataFrom)")
# Workloads must read the ESO target Secret. The only other Secret is the
# W1-SEC-07 metrics bearer (PRT-T02-4), read only as METRICS_BEARER_TOKEN.
refs = {(e["name"], e["valueFrom"]["secretKeyRef"]["name"]) for d in docs if d["kind"] in ("Deployment", "CronJob")
        for c in (d["spec"].get("template") or d["spec"]["jobTemplate"]["spec"]["template"])["spec"]["containers"]
        for e in c.get("env", []) if "secretKeyRef" in (e.get("valueFrom") or {})}
names = {n for env, n in refs if env != "METRICS_BEARER_TOKEN"}
if names != {"proctira-prod-secrets"}:
    errs.append(f"workloads must read proctira-prod-secrets, got {sorted(names)}")
if {n for env, n in refs if env == "METRICS_BEARER_TOKEN"} != {"proctira-metrics"}:
    errs.append("etl-worker METRICS_BEARER_TOKEN must come from the proctira-metrics Secret")
for e in errs:
    print(f"helm-template-check: {e}", file=sys.stderr)
sys.exit(1 if errs else 0)
PY
helm template proctira "${PLATFORM_CHART}" --namespace proctira-production \
  -f "${PLATFORM_CHART}/values-production.yaml" "${ESO_VAULT[@]}" "${ESO_ES[@]}" >"$eso_out"
grep -q 'server: "https://vault.ci.example:8200"' "$eso_out" || die "vault ClusterSecretStore must render the server"
grep -q 'role: "proctira-ci"' "$eso_out" || die "vault Kubernetes auth must render the role"
grep -q 'version: "v2"' "$eso_out" || die "vault KV must default to v2"
grep -q 'eks.amazonaws.com/role-arn' "$eso_out" && die "vault provider must not render an IRSA annotation"
# PRT-T02-1: JWT_SECRET is now an etl-worker key; COOKIE_SECRET stays gateway-only.
grep -q 'secretKey: COOKIE_SECRET' "$eso_out" && die "full-platform ExternalSecret must not copy gateway keys unless listed in extraKeys"
helm template proctira "${PLATFORM_CHART}" --namespace proctira-production \
  -f "${PLATFORM_CHART}/values-production.yaml" "${ESO_VAULT[@]}" "${ESO_ES[@]}" \
  --set 'secrets.externalSecret.extraKeys={COOKIE_SECRET}' >"$eso_out"
grep -q 'secretKey: COOKIE_SECRET' "$eso_out" || die "secrets.externalSecret.extraKeys must be copied"
expect_eso_fail() {
  local label="$1" pattern="$2"
  shift 2
  if helm template proctira "${PLATFORM_CHART}" --namespace proctira-production \
    -f "${PLATFORM_CHART}/values-production.yaml" "$@" >/dev/null 2>"${eso_out}.err"; then
    die "Track 2: ${label} must fail rendering"
  fi
  grep -q "$pattern" "${eso_out}.err" || die "Track 2: ${label} failed for the wrong reason: $(cat "${eso_out}.err")"
}
expect_eso_fail "aws store without roleArn" 'secretStore.aws.roleArn is required' \
  --set secretStore.enabled=true --set-string secretStore.aws.region=ap-south-1
expect_eso_fail "unknown provider" 'secretStore.provider must be aws or vault' \
  --set secretStore.enabled=true --set-string secretStore.provider=gcp
expect_eso_fail "ExternalSecret without a store" 'needs secretStore.enabled' "${ESO_ES[@]}"
expect_eso_fail "ExternalSecret without remoteKey" 'remoteKey is required' \
  "${ESO_AWS[@]}" --set secrets.externalSecret.enabled=true
expect_eso_fail "ExternalSecret without existingSecret" 'secrets.existingSecret is required' \
  "${ESO_AWS[@]}" "${ESO_ES[@]}" --set-string secrets.existingSecret= \
  --set secrets.phiRetentionDatabaseUrl=postgresql://ci:ci@localhost:5432/ci
rm -f "$eso_out" "${eso_out}.err"
echo "OK platform secrets manager switch (aws IRSA + vault k8s auth, allowlisted keys, fail-closed inputs)"

# W1-OPS-02 (B4) — etl-worker Helm probes must match Fastify handlers (/health/live, /health/ready).
etl_deploy="$(awk '/Source: proctira-platform\/templates\/etl-worker\/deployment.yaml/,/^---$/' "$platform_out")"
[[ -n "$etl_deploy" ]] || die "missing etl-worker Deployment in platform render"
grep -q 'path: /health/live' <<<"$etl_deploy" \
  || die "etl-worker liveness probe must be /health/live (W1-OPS-02 B4)"
grep -q 'path: /health/ready' <<<"$etl_deploy" \
  || die "etl-worker readiness probe must be /health/ready (W1-OPS-02 B4)"
echo "OK etl-worker probe paths (W1-OPS-02 B4)"

# NEW-g3_infra_tools-001 / PRC-H051 — exam-document-worker must render with
# least-privilege per-key secrets (no full proctira-secrets envFrom) and the
# health probes the worker exposes.
exam_deploy="$(awk '/Source: proctira-platform\/templates\/exam-document-worker\/deployment.yaml/,/^---$/' "$platform_out")"
[[ -n "$exam_deploy" ]] || die "missing exam-document-worker Deployment in platform render"
grep -q 'path: /health/live' <<<"$exam_deploy" \
  || die "exam-document-worker liveness probe must be /health/live (PRC-H051)"
grep -q 'path: /health/ready' <<<"$exam_deploy" \
  || die "exam-document-worker readiness probe must be /health/ready (PRC-H051)"
grep -q 'key: DATABASE_URL' <<<"$exam_deploy" \
  || die "exam-document-worker must mount DATABASE_URL via secretKeyRef"
grep -q 'key: RABBITMQ_URL' <<<"$exam_deploy" \
  || die "exam-document-worker must mount RABBITMQ_URL via secretKeyRef"
exam_secret_refs="$(grep -A2 'secretRef:' <<<"$exam_deploy" || true)"
if grep -q 'name: .*-secrets' <<<"$exam_secret_refs"; then
  die "NEW-g3_infra_tools-001: exam-document-worker must not envFrom the full secret bundle"
fi
echo "OK exam-document-worker least-privilege secrets + probes (NEW-g3_infra_tools-001)"

# W1-OPS-21 — platform api-gateway probes match gateway Fastify handlers.
gw_deploy="$(awk '/Source: proctira-platform\/templates\/api-gateway\/deployment.yaml/,/^---$/' "$platform_out")"
[[ -n "$gw_deploy" ]] || die "missing api-gateway Deployment in platform render"
grep -q 'path: /health/live' <<<"$gw_deploy" \
  || die "api-gateway liveness probe must be /health/live (W1-OPS-21)"
grep -q 'path: /health/ready' <<<"$gw_deploy" \
  || die "api-gateway readiness probe must be /health/ready (W1-OPS-21)"
echo "OK api-gateway platform probe paths (W1-OPS-21)"

# W1-OPS-08 — no mutable :latest under prod deploy paths (k8s/helm/workflows/compose)
echo "==> W1-OPS-08 prod image tag + naming guard"
bash "$ROOT/tools/scripts/check-no-latest-image-tags.sh"

# W1-OPS-16 — canonical in-process topology
echo "==> W1-OPS-16 topology canonical gate"
bash "$ROOT/tools/scripts/check-topology-canonical.sh"

# W1-OPS-17 — production replica / PDB coherence
echo "==> W1-OPS-17 replica policy gate"
bash "$ROOT/tools/scripts/check-replica-policy.sh"

# Production umbrella must not render split-domain Deployments
echo "==> W1-OPS-16 production platform render (no split domains)"
prod_out="$(mktemp)"
helm template proctira "${PLATFORM_CHART}" \
  --namespace proctira-production \
  --set secrets.jwtSecret=ci-placeholder \
  --set secrets.databaseUrl=postgresql://ci:ci@localhost:5432/ci \
  -f "${PLATFORM_CHART}/values-production.yaml" \
  >"$prod_out"
grep -q 'api-gateway' "$prod_out" || die "production platform missing api-gateway"
if grep -E 'app.kubernetes.io/name: student-service|name: .*student-service$' "$prod_out" >/dev/null; then
  die "production platform must not render student-service (W1-OPS-16)"
fi
# W1-OPS-17 — production render must include HA PDBs for canonical services
for pdb_svc in api-gateway web etl-worker registration-portal public-website admin-console developer-portal; do
  grep -q "app.kubernetes.io/name: ${pdb_svc}" "$prod_out" \
    || die "production platform missing ${pdb_svc} resources (W1-OPS-17)"
done
pdb_count="$(grep -c '^kind: PodDisruptionBudget$' "$prod_out" || true)"
[[ "$pdb_count" -ge 7 ]] || die "expected >=7 production PDBs for HA services, got ${pdb_count}"
rm -f "$prod_out"
echo "OK production platform without split-domain Deployments (+ W1-OPS-17 PDBs)"

# prod-readiness Track 2 — names-only secrets inventory covers every secret the
# charts, gateway allowlist and deploy workflow use (no CI path-filter change).
echo "==> Track 2 secrets inventory (names only)"
node --test tools/scripts/check-secrets-inventory.test.mjs >/dev/null \
  || die "check-secrets-inventory tests failed (run: node --test tools/scripts/check-secrets-inventory.test.mjs)"
node tools/scripts/check-secrets-inventory.mjs

lines="$(wc -l <"$platform_out" | tr -d ' ')"
rm -f "$platform_out"
echo "OK proctira-platform (${lines} lines, ${cron_count} CronJobs)"
echo "helm-template-check: PASS"

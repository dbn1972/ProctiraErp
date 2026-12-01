#!/usr/bin/env bash
# =============================================================================
# Production release rehearsal — phases R0-R7 (Track 5). Each phase writes
# ${REHEARSAL_DIR}/<phase>.json (+ logs) and is skipped when that file exists
# (resumable); FORCE_PHASE=R3 re-runs one phase.
#
#   R0 preflight      guard, disk, free ports, protected-container census, tools, SHAs
#   R1 deploy N-1     compose datastores, N-1 migrations as migrator, prod-like
#                     seed (SCALE), kind + images, deploy-service-helm.sh upgrade,
#                     runtime-role gate PASS and BYPASSRLS negative check FAIL
#   R2 pre-deploy     proctira-platform (pg-backup CronJob only) via
#      backup         deploy-platform-helm.sh, then predeploy-backup.sh
#   R3 upgrade N      probe on; N migrations while N-1 serves; deploy N; probe 60 s
#                     after rollout; downtime + migration duration + lock waits
#   R4 rollback       helm rollback (revision 0) then image-tag rollback through
#                     deploy-service-helm.sh; ExternalSecret/Secret survive
#   R5 restore        encrypted pg-backup.sh (BACKUP_VERIFY_DECRYPT=1), 60 s more
#                     writes, destroy the Postgres container + volume, restore as
#                     the migrator, grants, migrations no-op; RTO / RPO
#   R6 smoke          k6 smoke (tools/load-test) + 10-minute steady probe
#   R7 report         ${REHEARSAL_DIR}/report.md from the phase JSON
# Usage: run.sh [R0 R1 ...]   (default: all phases in order)
# =============================================================================
set -euo pipefail
# shellcheck source=tools/scripts/prod-rehearsal/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

N1_SHA="${N1_SHA:-5e6d9713c9b5b5fbb65dfff859d5e4b3f6f0fea4}"
# N is the main tip images.sh built (images.json), not whatever origin/main is
# now: main can move during a rehearsal and the N tag must keep matching.
if [[ -z "${N_SHA:-}" && -f "${REHEARSAL_DIR}/images.json" ]]; then
  N_SHA="$(node -pe 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).n.sha' "${REHEARSAL_DIR}/images.json")"
fi
N_SHA="${N_SHA:-$(git -C "$REPO_ROOT" rev-parse origin/main)}"
N1_TAG="prodrehearsal-${N1_SHA:0:12}"
N_TAG="prodrehearsal-${N_SHA:0:12}"
N1_WT="${WT_ROOT}/prodrehearsal-n1"
SCALE="${SCALE:-1}"
STORE_NAME="${STORE_NAME:-proctira-rehearsal-fake}"
PROBE_INTERVAL="${PROBE_INTERVAL:-250}"
LOGS="${REHEARSAL_DIR}/logs"
BIN="${REHEARSAL_DIR}/bin"
mkdir -p "$LOGS" "$BIN"
# shellcheck disable=SC1091
set -a && source "${SECRETS_DIR}/urls.env" && set +a

# kubectl pinned to the rehearsal context for scripts that take KUBECTL.
cat >"${BIN}/kubectl-rehearsal" <<SH
#!/usr/bin/env bash
exec kubectl --context kind-${PR_CLUSTER} "\$@"
SH
chmod +x "${BIN}/kubectl-rehearsal"

phase_done() { [[ -f "${REHEARSAL_DIR}/$1.json" && "${FORCE_PHASE:-}" != "$1" ]]; }
elapsed() { echo $(($(pr_now_ms) - $1)); }

values_files() {
  local f="${REPO_ROOT}/tools/scripts/prod-rehearsal/values-rehearsal.yaml"
  f+=":${REHEARSAL_DIR}/values-rehearsal-network.yaml"
  [[ "$1" == api-gateway ]] && f+=":${SECRETS_DIR}/values-gateway-extra.yaml"
  # N-1 web predates /api/ready (added with the chart probe in #832), so its
  # readiness stays on /api/health; see values-rehearsal-n1-web.yaml.
  [[ "$1" == web && "${2:-}" == "$N1_TAG" ]] \
    && f+=":${REPO_ROOT}/tools/scripts/prod-rehearsal/values-rehearsal-n1-web.yaml"
  printf '%s' "$f"
}
# deploy-service-helm.sh with the rehearsal coordinates (images loaded into kind).
deploy_svc() {
  local mode="$1" svc="$2" tag="${3:-}"
  HELM_KUBECONTEXT="kind-${PR_CLUSTER}" ENVIRONMENT=production NAMESPACE="$PR_NAMESPACE" \
    IMAGE_REPOSITORY="proctira/${svc}" IMAGE_TAG="$tag" EXTERNAL_SECRET_STORE="$STORE_NAME" \
    EXTRA_VALUES_FILES="$(values_files "$svc" "$tag")" REVISION="${REVISION:-0}" HELM_TIMEOUT=600s \
    bash "${REPO_ROOT}/tools/scripts/deploy-service-helm.sh" "$mode" "$svc"
}
rollout() {
  local svc
  for svc in api-gateway web; do
    pr_kubectl -n "$PR_NAMESPACE" rollout status "deployment/proctira-${svc}" --timeout=600s
  done
}
probe_start() {
  local name="$1"
  # Probe credentials from keycloak-setup.sh (R1); values stay in the env only.
  # shellcheck disable=SC1091
  [[ -f "${SECRETS_DIR}/probe.env" ]] && set -a && source "${SECRETS_DIR}/probe.env" && set +a
  PROBE_BASE_URL="http://127.0.0.1:${PR_GATEWAY_PORT}" \
    PROBE_USERNAME="${PROBE_USERNAME:-}" PROBE_PASSWORD="${PROBE_PASSWORD:-}" \
    PROBE_TENANT_ID="${PROBE_TENANT_ID:-}" \
    node "${REPO_ROOT}/tools/scripts/prod-rehearsal/probe.mjs" --out "${REHEARSAL_DIR}/probe-${name}.jsonl" \
    --interval "$PROBE_INTERVAL" --marker-prefix "pr-${name}" >"${LOGS}/probe-${name}.summary.json" 2>"${LOGS}/probe-${name}.err" &
  echo $! >>"${BIN}/probe.pids"
  echo $!
}
# A phase that dies (set -e) must not leave its probe writing forever.
stop_all_probes() {
  local p
  if [[ -f "${BIN}/probe.pids" ]]; then
    while read -r p; do kill -TERM "$p" 2>/dev/null || true; done <"${BIN}/probe.pids"
    rm -f "${BIN}/probe.pids"
  fi
}
trap stop_all_probes EXIT
probe_stop() {
  kill -TERM "$1" 2>/dev/null || true
  wait "$1" 2>/dev/null || true
}
migrate_from() {
  local wt="$1" log="$2"
  (cd "$wt" && MIGRATOR_DATABASE_URL="$MIGRATOR_DATABASE_URL" MIGRATOR_ROLE_EXPECTED=proctira \
    bash tools/scripts/run-target-database-migrations.sh) >"$log" 2>&1
}

R0() {
  pr_guard
  local busy=() p
  for ((p = PR_PORT_MIN; p <= PR_PORT_MAX; p++)); do
    ((p >= 35650 && p <= 35689)) && continue
    ss -Hltn "sport = :${p}" | grep -q . && busy+=("$p")
  done
  ((${#busy[@]} == 0)) || pr_die "ports in use: ${busy[*]}"
  local protected
  protected="$(docker ps --format '{{.Names}}' | grep -cE "$PR_PROTECTED_RE" || true)"
  echo "$protected" >"${REHEARSAL_DIR}/protected-count-r0.txt"
  docker ps --format '{{.Names}}' | grep -E "$PR_PROTECTED_RE" | sort >"${REHEARSAL_DIR}/protected-r0.txt" || true
  pr_record R0 "$(
    cat <<JSON
{ "at": "$(pr_utc)", "n1": "${N1_SHA}", "n": "${N_SHA}",
  "chartSha": "$(git -C "$REPO_ROOT" log -1 --format=%H -- infrastructure/helm)",
  "branchHead": "$(git -C "$REPO_ROOT" rev-parse HEAD)",
  "protectedRunning": ${protected},
  "tools": { "docker": "$(docker version -f '{{.Server.Version}}')", "kind": "$(kind version | awk '{print $2}')",
             "kubectl": "$(kubectl version --client -o json | node -pe 'JSON.parse(require("fs").readFileSync(0)).clientVersion.gitVersion')",
             "helm": "$(helm version --short)", "node": "$(node --version)", "age": "$(age --version 2>/dev/null || echo missing)" },
  "freeGb": $(df --output=avail -BG / | tail -n 1 | tr -dc '0-9') }
JSON
  )"
}

R1() {
  pr_guard
  local t0 t
  t0="$(pr_now_ms)"
  pr_compose up -d --wait postgres redis rabbitmq minio keycloak-db-init keycloak >"${LOGS}/r1-compose.log" 2>&1
  # §3.5 backup role (BYPASSRLS, read-only).
  psql "$BOOTSTRAP_DATABASE_URL" -v ON_ERROR_STOP=1 -q -v pw="$BACKUP_ROLE_PASSWORD" >/dev/null <<'SQL'
SELECT format('CREATE ROLE proctira_backup LOGIN BYPASSRLS PASSWORD %L', :'pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'proctira_backup') \gexec
GRANT pg_read_all_data TO proctira_backup;
SQL
  [[ -d "$N1_WT/node_modules" ]] || (cd "$N1_WT" && pnpm install --frozen-lockfile >"${LOGS}/r1-n1-install.log" 2>&1)
  t="$(pr_now_ms)"
  migrate_from "$N1_WT" "${LOGS}/r1-migrate-n1.log"
  local migrate_ms seed_ms
  migrate_ms="$(elapsed "$t")"
  t="$(pr_now_ms)"
  MIGRATOR_DATABASE_URL="$MIGRATOR_DATABASE_URL" SCALE="$SCALE" SEED_PRODLIKE_CONFIRM_DB=proctira \
    FIXTURE_OUT="${REHEARSAL_DIR}/prodlike-ids.json" \
    bash "${REPO_ROOT}/tools/scripts/seed-prodlike-volume.sh" >"${LOGS}/r1-seed.log" 2>&1
  seed_ms="$(elapsed "$t")"
  bash "${REPO_ROOT}/tools/scripts/prod-rehearsal/keycloak-setup.sh" "${REHEARSAL_DIR}/prodlike-ids.json" \
    >"${LOGS}/r1-keycloak-setup.log" 2>&1
  bash "${REPO_ROOT}/tools/scripts/prod-rehearsal/kind-up.sh" \
    "proctira/api-gateway:${N1_TAG}" "proctira/web:${N1_TAG}" \
    "proctira/api-gateway:${N_TAG}" "proctira/web:${N_TAG}" >"${LOGS}/r1-kind-up.log" 2>&1
  deploy_svc upgrade api-gateway "$N1_TAG" >"${LOGS}/r1-deploy-gateway.log" 2>&1
  deploy_svc upgrade web "$N1_TAG" >"${LOGS}/r1-deploy-web.log" 2>&1
  rollout >>"${LOGS}/r1-deploy-web.log" 2>&1
  pr_wait_http "http://127.0.0.1:${PR_GATEWAY_PORT}/health/ready" 300 || pr_die "gateway not ready via NodePort"
  # NOSUPERUSER / NOBYPASSRLS runtime-role verification, as deploy.yml runs it.
  local gate_pass=false gate_negative=false
  DATABASE_URL="$RUNTIME_DATABASE_URL" RUNTIME_ROLE_GATE_REQUIRED=1 RUNTIME_ROLE_EXPECTED=proctira_app \
    bash "${REPO_ROOT}/tools/scripts/assert-runtime-database-role.sh" >"${LOGS}/r1-role-gate.log" 2>&1 && gate_pass=true
  psql "$BOOTSTRAP_DATABASE_URL" -v ON_ERROR_STOP=1 -q -v pw="$APP_ROLE_PASSWORD" >/dev/null <<'SQL'
SELECT format('CREATE ROLE prodrehearsal_bypass LOGIN BYPASSRLS PASSWORD %L', :'pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prodrehearsal_bypass') \gexec
SQL
  if ! DATABASE_URL="postgresql://prodrehearsal_bypass:${APP_ROLE_PASSWORD}@127.0.0.1:${PR_PG_PORT}/proctira" \
    RUNTIME_ROLE_GATE_REQUIRED=1 RUNTIME_ROLE_EXPECTED=prodrehearsal_bypass \
    bash "${REPO_ROOT}/tools/scripts/assert-runtime-database-role.sh" >"${LOGS}/r1-role-gate-negative.log" 2>&1; then
    gate_negative=true
  fi
  psql "$BOOTSTRAP_DATABASE_URL" -q -c 'DROP ROLE IF EXISTS prodrehearsal_bypass' >/dev/null
  [[ "$gate_pass" == true && "$gate_negative" == true ]] || pr_die "runtime role gate: pass=${gate_pass} negativeFailed=${gate_negative}"
  local schema
  schema="$(psql "$MIGRATOR_DATABASE_URL" -At -c "SELECT max(filename) FROM schema_migrations" 2>/dev/null || echo unknown)"
  pr_record R1 "{\"at\":\"$(pr_utc)\",\"durationMs\":$(elapsed "$t0"),\"migrateN1Ms\":${migrate_ms},\"seedMs\":${seed_ms},\"scale\":${SCALE},\"schemaTop\":\"${schema}\",\"roleGatePass\":${gate_pass},\"bypassRlsGateFailed\":${gate_negative},\"image\":\"${N1_TAG}\"}"
}

R2() {
  pr_guard
  local repo t0
  repo="$(bash "${REPO_ROOT}/tools/scripts/image-repository.sh" localhost proctira-rehearsal dr-tools)"
  # PRC-M599: the platform chart accepts only immutable tag shapes (sha-<gitsha>),
  # as deploy.yml pushes them. teardown.sh removes this localhost/proctira-rehearsal tag.
  local dr_tag="sha-${N_SHA}"
  docker tag "proctira/dr-tools:${N_TAG}" "${repo}:${dr_tag}"
  kind load docker-image --name "$PR_CLUSTER" "${repo}:${dr_tag}" >/dev/null
  # Offsite target: the rehearsal MinIO, bucket with Object Lock (idempotent).
  # S3 credentials reach the aws CLI through an env file, never argv.
  local s3env="${SECRETS_DIR}/s3.env"
  printf 'AWS_ACCESS_KEY_ID=%s\nAWS_SECRET_ACCESS_KEY=%s\nAWS_DEFAULT_REGION=us-east-1\nAWS_ENDPOINT_URL=http://minio:9000\n' \
    "$(pr_secret compose.env MINIO_ROOT_USER)" "$(pr_secret compose.env MINIO_ROOT_PASSWORD)" >"$s3env"
  chmod 600 "$s3env"
  docker run --rm --network "${PR_PROJECT}_proctira" --env-file "$s3env" --entrypoint sh "proctira/dr-tools:${N_TAG}" -c \
    'aws s3api head-bucket --bucket proctira-rehearsal-backups 2>/dev/null || aws s3api create-bucket --bucket proctira-rehearsal-backups --object-lock-enabled-for-bucket' \
    >"${LOGS}/r2-bucket.log" 2>&1
  # Backup PVC outside the release (see values-platform-rehearsal.yaml existingClaim).
  pr_kubectl -n "$PR_NAMESPACE" apply -f - >/dev/null <<'YAML'
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: proctira-rehearsal-pg-backups }
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: standard
  resources: { requests: { storage: 5Gi } }
YAML
  # Platform DR Secret (rehearsal: created directly; production: PLATFORM_EXISTING_SECRET).
  pr_kubectl -n "$PR_NAMESPACE" create secret generic proctira-rehearsal-platform \
    --from-literal=BACKUP_DATABASE_URL="postgresql://proctira_backup:${BACKUP_ROLE_PASSWORD}@postgres:5432/proctira" \
    --from-literal=BACKUP_AGE_RECIPIENT="$(cat "${SECRETS_DIR}/age.pub")" \
    --from-literal=PHI_RETENTION_DATABASE_URL="postgresql://proctira_phi_retention:unused@postgres:5432/proctira" \
    --from-literal=S3_ACCESS_KEY="$(pr_secret compose.env MINIO_ROOT_USER)" \
    --from-literal=S3_SECRET_KEY="$(pr_secret compose.env MINIO_ROOT_PASSWORD)" \
    --dry-run=client -o yaml | pr_kubectl apply -f - >/dev/null
  HELM_KUBECONTEXT="kind-${PR_CLUSTER}" ENVIRONMENT=production IMAGE_TAG="$dr_tag" \
    PLATFORM_EXISTING_SECRET=proctira-rehearsal-platform REGISTRY=localhost IMAGE_NAMESPACE=proctira-rehearsal \
    PLATFORM_EXTRA_VALUES_FILES="${REPO_ROOT}/tools/scripts/prod-rehearsal/values-platform-rehearsal.yaml" \
    bash "${REPO_ROOT}/tools/scripts/deploy-platform-helm.sh" upgrade >"${LOGS}/r2-platform.log" 2>&1
  # Rehearsal only: the chart has no S3 endpoint value (production uses AWS S3),
  # so point the rendered CronJob's aws CLI at the rehearsal MinIO.
  local cj
  cj="$(pr_kubectl -n "$PR_NAMESPACE" get cronjob -l app.kubernetes.io/part-of=proctira-platform -o name | grep pg-backup | head -n 1)"
  [[ -n "$cj" ]] || pr_die "no pg-backup CronJob after the platform install"
  pr_kubectl -n "$PR_NAMESPACE" set env "$cj" -c pg-backup AWS_ENDPOINT_URL=http://minio:9000 >>"${LOGS}/r2-platform.log" 2>&1
  t0="$(pr_now_ms)"
  KUBECTL="${BIN}/kubectl-rehearsal" ENVIRONMENT=production NAMESPACE="$PR_NAMESPACE" \
    HEAD_SHA="$N_SHA" RUN_ID="r2$(date +%s)" PREDEPLOY_BACKUP_TIMEOUT=1800 \
    bash "${REPO_ROOT}/tools/scripts/predeploy-backup.sh" >"${LOGS}/r2-predeploy-backup.log" 2>&1
  local artifact size
  artifact="$(sed -n 's/^artifact=//p' "${LOGS}/r2-predeploy-backup.log" | tail -n 1)"
  size="$(grep -oE '\(([0-9]+) bytes\)' "${LOGS}/r2-predeploy-backup.log" | tail -n 1 | tr -dc '0-9')"
  local job_ms lock
  job_ms="$(elapsed "$t0")"
  # The offsite copy exists and carries the Object Lock retention.
  docker run --rm --network "${PR_PROJECT}_proctira" --env-file "$s3env" --entrypoint aws "proctira/dr-tools:${N_TAG}" \
    s3api get-object-retention --bucket proctira-rehearsal-backups --key "pg-backups/$(basename "$artifact")" \
    >"${LOGS}/r2-offsite-retention.json" 2>&1
  lock="$(node -pe 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).Retention.Mode' "${LOGS}/r2-offsite-retention.json")"
  pr_record R2 "{\"at\":\"$(pr_utc)\",\"jobDurationMs\":${job_ms},\"artifact\":\"${artifact}\",\"bytes\":${size:-0},\"offsiteObjectLock\":\"${lock}\"}"
}

R3() {
  pr_guard
  local pid t0 t migrate_ms
  pid="$(probe_start r3)"
  sleep 20
  t0="$(pr_now_ms)"
  t="$(pr_now_ms)"
  migrate_from "$REPO_ROOT" "${LOGS}/r3-migrate-n.log"
  migrate_ms="$(elapsed "$t")"
  deploy_svc upgrade api-gateway "$N_TAG" >"${LOGS}/r3-deploy-gateway.log" 2>&1
  deploy_svc upgrade web "$N_TAG" >"${LOGS}/r3-deploy-web.log" 2>&1
  rollout >>"${LOGS}/r3-deploy-web.log" 2>&1
  local upgrade_ms
  upgrade_ms="$(elapsed "$t0")"
  sleep 60
  probe_stop "$pid"
  local lock_hits
  lock_hits="$(grep -ciE 'lock timeout|canceling statement due to lock timeout' "${LOGS}/r3-migrate-n.log" || true)"
  node --input-type=module -e '
const { summarize, readSamples } = await import(process.argv[1]);
const s = summarize(readSamples(process.argv[2]), { intervalMs: Number(process.argv[3]) });
console.log(JSON.stringify({ ...JSON.parse(process.argv[4]), probe: s }));' \
    "${REPO_ROOT}/tools/scripts/prod-rehearsal/probe.mjs" "${REHEARSAL_DIR}/probe-r3.jsonl" "$PROBE_INTERVAL" \
    "{\"at\":\"$(pr_utc)\",\"migrateNMs\":${migrate_ms},\"upgradeMs\":${upgrade_ms},\"lockTimeoutHits\":${lock_hits:-0},\"from\":\"${N1_TAG}\",\"to\":\"${N_TAG}\"}" \
    >"${REHEARSAL_DIR}/R3.json"
}

R4() {
  pr_guard
  local pid t0 rb_ms tag_ms
  pid="$(probe_start r4)"
  sleep 10
  t0="$(pr_now_ms)"
  deploy_svc rollback api-gateway >"${LOGS}/r4-rollback-gateway.log" 2>&1
  deploy_svc rollback web >"${LOGS}/r4-rollback-web.log" 2>&1
  rollout >>"${LOGS}/r4-rollback-web.log" 2>&1
  rb_ms="$(elapsed "$t0")"
  # Image-tag rollback: same script as rollback.yml (keeps the ExternalSecret).
  deploy_svc upgrade api-gateway "$N_TAG" >"${LOGS}/r4-roll-forward.log" 2>&1
  rollout >>"${LOGS}/r4-roll-forward.log" 2>&1
  t0="$(pr_now_ms)"
  deploy_svc upgrade api-gateway "$N1_TAG" >"${LOGS}/r4-tag-rollback.log" 2>&1
  rollout >>"${LOGS}/r4-tag-rollback.log" 2>&1
  tag_ms="$(elapsed "$t0")"
  sleep 30
  probe_stop "$pid"
  pr_kubectl -n "$PR_NAMESPACE" get externalsecret,secret -o name >"${LOGS}/r4-externalsecret-secret.txt"
  local es_kept=false
  grep -q '^externalsecret.*/proctira-api-gateway' "${LOGS}/r4-externalsecret-secret.txt" \
    && grep -q '^secret/proctira-api-gateway' "${LOGS}/r4-externalsecret-secret.txt" && es_kept=true
  node --input-type=module -e '
const { summarize, readSamples } = await import(process.argv[1]);
const s = summarize(readSamples(process.argv[2]), { intervalMs: Number(process.argv[3]) });
console.log(JSON.stringify({ ...JSON.parse(process.argv[4]), probe: s }));' \
    "${REPO_ROOT}/tools/scripts/prod-rehearsal/probe.mjs" "${REHEARSAL_DIR}/probe-r4.jsonl" "$PROBE_INTERVAL" \
    "{\"at\":\"$(pr_utc)\",\"helmRollbackMs\":${rb_ms},\"imageTagRollbackMs\":${tag_ms},\"externalSecretKept\":${es_kept},\"servingSchemaWithN1\":true}" \
    >"${REHEARSAL_DIR}/R4.json"
}

R5() {
  pr_guard
  local pid dumpdir artifact t0 backup_ms loss restore_ms
  pid="$(probe_start r5)"
  sleep 20
  dumpdir="${REHEARSAL_DIR}/backups"
  mkdir -p "$dumpdir"
  t0="$(pr_now_ms)"
  artifact="$(DATABASE_URL="$BACKUP_DATABASE_URL" BACKUP_DIR="$dumpdir" BACKUP_ENCRYPT=1 \
    BACKUP_AGE_RECIPIENT="$(cat "${SECRETS_DIR}/age.pub")" BACKUP_VERIFY_DECRYPT=1 \
    BACKUP_AGE_IDENTITY_FILE="${SECRETS_DIR}/age.key" \
    bash "${REPO_ROOT}/tools/scripts/pg-backup.sh" 2>"${LOGS}/r5-backup.log" | tail -n 1)"
  backup_ms="$(elapsed "$t0")"
  # Single-node posture: Keycloak's database lives on the same Postgres and is
  # lost with it, but pg-backup.sh covers one database. Back it up too
  # (bootstrap role: pg-backup.sh requires a role that bypasses RLS).
  local kc_artifact
  mkdir -p "${dumpdir}/keycloak"
  kc_artifact="$(DATABASE_URL="${BOOTSTRAP_DATABASE_URL%/*}/keycloak" BACKUP_DIR="${dumpdir}/keycloak" BACKUP_ENCRYPT=1 \
    BACKUP_AGE_RECIPIENT="$(cat "${SECRETS_DIR}/age.pub")" \
    bash "${REPO_ROOT}/tools/scripts/pg-backup.sh" 2>"${LOGS}/r5-backup-keycloak.log" | tail -n 1)"
  sleep 60
  loss="$(pr_now_ms)"
  pr_assert_target_container "${PR_PROJECT}-postgres-1"
  pr_compose rm -sfv postgres >"${LOGS}/r5-destroy.log" 2>&1
  docker volume ls -q | grep -E "^${PR_PROJECT}_postgres-data$" | xargs -r docker volume rm >>"${LOGS}/r5-destroy.log" 2>&1
  pr_compose up -d --wait postgres >>"${LOGS}/r5-destroy.log" 2>&1
  # New container IP → refresh the Endpoints (kind-up.sh is idempotent).
  bash "${REPO_ROOT}/tools/scripts/prod-rehearsal/kind-up.sh" >"${LOGS}/r5-endpoints.log" 2>&1
  local t
  t="$(pr_now_ms)"
  DATABASE_URL="$BOOTSTRAP_DATABASE_URL" RESTORE_AS_ROLE=proctira RESTORE_CONFIRM_DB=proctira \
    BACKUP_AGE_IDENTITY_FILE="${SECRETS_DIR}/age.key" \
    bash "${REPO_ROOT}/tools/scripts/pg-restore.sh" "$artifact" >"${LOGS}/r5-restore.log" 2>&1
  migrate_from "$REPO_ROOT" "${LOGS}/r5-migrate-noop.log"
  restore_ms="$(elapsed "$t")"
  # Cluster-level role the restore does not carry (docs/BACKUP_RESTORE.md §3.5).
  psql "$BOOTSTRAP_DATABASE_URL" -v ON_ERROR_STOP=1 -q -v pw="$BACKUP_ROLE_PASSWORD" >/dev/null <<'SQL'
SELECT format('CREATE ROLE proctira_backup LOGIN BYPASSRLS PASSWORD %L', :'pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'proctira_backup') \gexec
GRANT pg_read_all_data TO proctira_backup;
SQL
  # Identity provider: recreate its role + database, restore it, restart it,
  # then time until a password sign-in through the gateway works again.
  local kc_pw idp_ms
  kc_pw="$(pr_secret compose.env KEYCLOAK_DB_PASSWORD)"
  # One-shot service: `up --wait` fails on its (successful) exit, so wait on it.
  pr_assert_target_container "${PR_PROJECT}-keycloak-db-init-1"
  pr_compose up -d keycloak-db-init >"${LOGS}/r5-keycloak-restore.log" 2>&1
  [[ "$(docker wait "${PR_PROJECT}-keycloak-db-init-1")" == 0 ]] || pr_die "keycloak-db-init failed"
  DATABASE_URL="postgresql://keycloak:${kc_pw}@127.0.0.1:${PR_PG_PORT}/keycloak" RESTORE_CONFIRM_DB=keycloak \
    BACKUP_AGE_IDENTITY_FILE="${SECRETS_DIR}/age.key" \
    bash "${REPO_ROOT}/tools/scripts/pg-restore.sh" "$kc_artifact" >>"${LOGS}/r5-keycloak-restore.log" 2>&1
  pr_assert_target_container "${PR_PROJECT}-keycloak-1"
  docker restart "${PR_PROJECT}-keycloak-1" >>"${LOGS}/r5-keycloak-restore.log" 2>&1
  idp_ms=null
  # shellcheck disable=SC1091
  set -a && source "${SECRETS_DIR}/probe.env" && set +a
  local deadline=$(($(date +%s) + 300))
  while (($(date +%s) < deadline)); do
    if PROBE_BASE_URL="http://127.0.0.1:${PR_GATEWAY_PORT}" node -e '
const e = process.env;
fetch(`${e.PROBE_BASE_URL}/api/v1/auth/password`, { method: "POST",
  headers: { "content-type": "application/json", "x-tenant-id": e.PROBE_TENANT_ID },
  body: JSON.stringify({ username: e.PROBE_USERNAME, password: e.PROBE_PASSWORD }),
  signal: AbortSignal.timeout(5000) }).then((r) => process.exit(r.status === 200 ? 0 : 1), () => process.exit(1));'; then
      idp_ms=$(($(pr_now_ms) - loss))
      break
    fi
    sleep 2
  done
  # Wait for the probe to see a stable recovery, then stop it.
  sleep 60
  probe_stop "$pid"
  psql "$BOOTSTRAP_DATABASE_URL" -At -c "SELECT title FROM comms_circulars WHERE title LIKE 'pr-r5-%'" \
    >"${LOGS}/r5-restored-markers.txt"
  node --input-type=module -e '
const { computeRpo, computeRto, readSamples, summarize } = await import(process.argv[1]);
const { readFileSync } = await import("node:fs");
const samples = readSamples(process.argv[2]);
const lossAtMs = Number(process.argv[3]);
const restoredMarkers = readFileSync(process.argv[4], "utf8").split("\n").filter(Boolean);
console.log(JSON.stringify({
  ...JSON.parse(process.argv[5]),
  lossAtMs,
  rto: computeRto({ lossAtMs, samples }),
  rpo: computeRpo({ samples, lossAtMs, restoredMarkers }),
  probe: summarize(samples, { intervalMs: Number(process.argv[6]) }),
}));' "${REPO_ROOT}/tools/scripts/prod-rehearsal/probe.mjs" "${REHEARSAL_DIR}/probe-r5.jsonl" "$loss" \
    "${LOGS}/r5-restored-markers.txt" \
    "{\"at\":\"$(pr_utc)\",\"backupMs\":${backup_ms},\"restoreStepMs\":${restore_ms},\"artifactBytes\":$(wc -c <"$artifact"),\"keycloakArtifactBytes\":$(wc -c <"$kc_artifact"),\"idpSignInRecoveredMsAfterLoss\":${idp_ms}}" \
    "$PROBE_INTERVAL" >"${REHEARSAL_DIR}/R5.json"
}

R6() {
  pr_guard
  local pid
  pid="$(probe_start r6)"
  # k6 smoke (K6_IMAGE = grafana/k6@sha256:..., pinned by digest). Fixtures:
  # seeded ids (R1) + one token per tenant (LOAD_TEST_TOKENS json file, made
  # by the operator for the seeded tenants) via tools/load-test/make-fixtures.mjs.
  # One bearer per seeded tenant from the keycloak-setup.sh users (gateway
  # password sign-in); written mode 600 under secrets/, never printed.
  if [[ -n "${K6_IMAGE:-}" && -z "${LOAD_TEST_TOKENS:-}" && -f "${SECRETS_DIR}/rehearsal-users.tsv" ]]; then
    LOAD_TEST_TOKENS="${SECRETS_DIR}/k6-tokens.json"
    (umask 077 && BASE="http://127.0.0.1:${PR_GATEWAY_PORT}" node --input-type=module -e '
import { readFileSync, writeFileSync } from "node:fs";
const rows = readFileSync(process.argv[1], "utf8").trim().split("\n").slice(1).map((l) => l.split("\t"));
const out = {};
for (const [username, slug, tenantId, password] of rows) {
  const r = await fetch(`${process.env.BASE}/api/v1/auth/password`, { method: "POST",
    headers: { "content-type": "application/json", "x-tenant-id": tenantId },
    body: JSON.stringify({ username, password }) });
  const j = await r.json().catch(() => ({}));
  if (!j.accessToken) throw new Error(`sign-in failed for ${slug}: HTTP ${r.status}`);
  out[slug] = j.accessToken;
}
writeFileSync(process.argv[2], JSON.stringify(out), { mode: 0o600 });
console.log(`k6 tokens: ${Object.keys(out).length} tenants`);' "${SECRETS_DIR}/rehearsal-users.tsv" "$LOAD_TEST_TOKENS") \
      >"${LOGS}/r6-tokens.log" 2>&1
  fi
  if [[ -n "${K6_IMAGE:-}" && -n "${LOAD_TEST_TOKENS:-}" ]]; then
    [[ "$K6_IMAGE" == *@sha256:* ]] || pr_die "K6_IMAGE must be pinned by digest"
    node "${REPO_ROOT}/tools/load-test/make-fixtures.mjs" --ids "${REHEARSAL_DIR}/prodlike-ids.json" \
      --tokens "$LOAD_TEST_TOKENS" --out "${SECRETS_DIR}/k6-fixtures.json"
    docker run --rm --network host --user "$(id -u):$(id -g)" -v "${REPO_ROOT}/tools/load-test:/s:ro" -v "${SECRETS_DIR}:/f:ro" \
      -v "${REHEARSAL_DIR}:/out" -e BASE_URL="http://127.0.0.1:${PR_GATEWAY_PORT}" \
      -e LOAD_TEST_FIXTURES=/f/k6-fixtures.json -e K6_PROFILE=smoke -e K6_VUS=5 -e K6_DURATION=60s \
      -e SUMMARY_PATH=/out/k6-summary.json "$K6_IMAGE" run /s/k6-script.js >"${LOGS}/r6-k6.log" 2>&1 || true
  else
    pr_log "R6: k6 smoke skipped (set K6_IMAGE=grafana/k6@sha256:... and LOAD_TEST_TOKENS)"
  fi
  sleep "${STEADY_SECONDS:-600}"
  probe_stop "$pid"
  node --input-type=module -e '
const { summarize, readSamples } = await import(process.argv[1]);
console.log(JSON.stringify({ at: new Date().toISOString(), probe: summarize(readSamples(process.argv[2]), { intervalMs: Number(process.argv[3]) }) }));' \
    "${REPO_ROOT}/tools/scripts/prod-rehearsal/probe.mjs" "${REHEARSAL_DIR}/probe-r6.jsonl" "$PROBE_INTERVAL" \
    >"${REHEARSAL_DIR}/R6.json"
}

R7() {
  node --input-type=module -e '
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const dir = process.argv[1];
const get = (p) => (existsSync(`${dir}/${p}.json`) ? JSON.parse(readFileSync(`${dir}/${p}.json`, "utf8")) : null);
const rows = ["R0","R1","R2","R3","R4","R5","R6"].map((p) => [p, get(p)]);
const fmt = (v) => (v === null || v === undefined ? "—" : typeof v === "object" ? "`" + JSON.stringify(v) + "`" : String(v));
let md = "# Production release rehearsal report (generated by run.sh R7)\n\n";
md += "| Phase | Recorded | Key figures |\n|---|---|---|\n";
for (const [p, j] of rows) {
  if (!j) { md += `| ${p} | not run | |\n`; continue; }
  const { probe, ...rest } = j;
  const probeTxt = probe ? ` downtimeMs=${probe.downtimeMs} failedTicks=${probe.failedTicks}/${probe.ticks}` : "";
  md += `| ${p} | ${j.at ?? ""} | ${fmt(rest)}${probeTxt} |\n`;
}
md += "\nNot covered: workers via the platform release (only the pg-backup CronJob), ingress-nginx, real ESO providers (fake store), managed PITR, AWS S3 offsite (MinIO with Object Lock stands in), object storage for the app (no TLS S3 endpoint).\n";
writeFileSync(`${dir}/report.generated.md`, md);
console.log(`${dir}/report.generated.md`);' "$REHEARSAL_DIR"
}

PHASES=("$@")
((${#PHASES[@]})) || PHASES=(R0 R1 R2 R3 R4 R5 R6 R7)
for ph in "${PHASES[@]}"; do
  case "$ph" in
    R0 | R1 | R2 | R3 | R4 | R5 | R6 | R7) ;;
    *) pr_die "unknown phase ${ph}" ;;
  esac
  if phase_done "$ph"; then
    pr_log "${ph} already recorded (FORCE_PHASE=${ph} to re-run)"
    continue
  fi
  pr_log "=== ${ph} ==="
  "$ph"
done

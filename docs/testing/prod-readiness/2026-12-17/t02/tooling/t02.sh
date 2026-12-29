#!/usr/bin/env bash
# =============================================================================
# T2 prod-like install: phases (plan §8 T2). Each phase writes evidence/<P>.json.
#   P1  clean install of N-1 (f0afbdaa) on an empty DB: migrations as the
#       NOSUPERUSER migrator, runtime-role gate, platform + edge releases via
#       the production scripts' argv (release/namespace substituted), health
#   P2  all main migrations on an empty DB prt1217_fresh, then a no-op re-run
#   P3  seed (TENANTS=50 SCALE=0.5 DAYS=90) + Keycloak users + pre-deploy backup
#   P4  upgrade N-1 -> N under probe.mjs (migrations while N-1 serves, then
#       deploy + deploy-platform as deploy.yml orders them)
#   P5  rollback (helm rollback every release to N-1, schema stays at N), then
#       roll forward to N (left running for wave 2)
#   H <label>  health snapshot only
# Usage: t02.sh P1 [P2 ...]
# =============================================================================
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
set -a
# shellcheck disable=SC1091
source "${SECRETS_DIR}/urls.env"
set +a
PROBE="${WT_N}/tools/scripts/prod-rehearsal/probe.mjs"
PROBE_INTERVAL=250
mkdir -p "${LANE}/probe"

ts_log() { while IFS= read -r line; do printf '%s %s\n' "$(date -u +%H:%M:%S.%3N)" "$line"; done; }
elapsed() { echo $(($(pr_now_ms) - $1)); }
reg() { node -pe "JSON.parse(require('fs').readFileSync('${EVID}/registry-$1.json','utf8')).images['$2'].$3"; }
sha_of() { [[ "$1" == n1 ]] && echo "$N1_SHA" || echo "$N_SHA"; }
wt_of() { [[ "$1" == n1 ]] && echo "$WT_N1" || echo "$WT_N"; }

migrate_from() {
  local wt="$1" log="$2" url="${3:-$MIGRATOR_DATABASE_URL}"
  (cd "$wt" && MIGRATOR_DATABASE_URL="$url" MIGRATOR_ROLE_EXPECTED=proctira \
    bash tools/scripts/run-target-database-migrations.sh) 2>&1 | ts_log >"$log"
  return "${PIPESTATUS[0]}"
}
# Per-file durations from the timestamped "==> Applying <file>" lines.
migration_timings() {
  node -e '
const lines=require("fs").readFileSync(process.argv[1],"utf8").split("\n");
const t=(l)=>{const [h,m,s]=l.slice(0,12).split(":");return (+h*3600+ +m*60+ +s)*1000;};
const out=[];let cur=null;
for (const l of lines){const m=l.match(/==> (Applying|Skip|Domain SQL apply complete)(?: phase \d+ of)? ?(\S*)/);
 if(!m)continue; if(cur){cur.ms=Math.round(t(l)-cur.t0);out.push(cur);cur=null;}
 if(m[1]==="Applying")cur={file:m[2],t0:t(l)};}
const applied=out.filter(o=>o.file);
console.log(JSON.stringify({applied:applied.map(({file,ms})=>({file,ms})),maxMs:Math.max(0,...applied.map(o=>o.ms))}));' "$1"
}

# --- production deploy scripts: capture argv (DRY_RUN=1), substitute only the
# --- release name (and the platform namespace), then run it from the same tree.
svc_env() {
  local which="$1" svc="$2" extra
  extra="${LANE}/tooling/values-t02.yaml:${LANE}/tooling/values-network.generated.yaml"
  [[ "$svc" == api-gateway ]] && extra+=":${SECRETS_DIR}/values-gateway-extra.yaml"
  [[ "$svc" == web ]] && extra+=":${LANE}/tooling/values-t02-web.yaml"
  printf 'HELM_KUBECONTEXT=%s\nENVIRONMENT=production\nNAMESPACE=%s\nIMAGE_REPOSITORY=%s\nIMAGE_TAG=%s\nIMAGE_DIGEST=%s\nEXTERNAL_SECRET_STORE=%s\nSHARED_REMOTE_KEY=%s\nEXTRA_VALUES_FILES=%s\nHELM_TIMEOUT=600s\nREVISION=%s\n' \
    "$PR_CONTEXT" "$PR_NAMESPACE" "$(reg "$which" "$svc" repository)" "$(reg "$which" "$svc" tag)" \
    "$(reg "$which" "$svc" digest)" "$STORE_NAME" "$T02_SHARED_KEY" "$extra" "${REVISION:-0}"
}
plat_env() {
  local which="$1"
  printf 'HELM_KUBECONTEXT=%s\nENVIRONMENT=production\nIMAGE_TAG=sha-%s\nPLATFORM_EXISTING_SECRET=prt1217-t02-platform\nREGISTRY=localhost:5000\nIMAGE_NAMESPACE=prt1217\nPLATFORM_EXTRA_VALUES_FILES=%s\nETL_WORKER_DIGEST=%s\nEXAM_WORKER_DIGEST=%s\nDR_TOOLS_DIGEST=%s\nREVISION=%s\n' \
    "$PR_CONTEXT" "$(sha_of "$which")" "${LANE}/tooling/values-platform-t02.yaml:${SECRETS_DIR}/values-platform-secret-env.yaml" \
    "$(reg "$which" etl-worker digest)" "$(reg "$which" exam-document-worker digest)" "$(reg "$which" dr-tools digest)" "${REVISION:-0}"
}
# run_deploy <label> <wt> <script> <mode> [svc]   (env from svc_env/plat_env on stdin)
run_deploy() {
  local label="$1" wt="$2" script="$3" mode="$4" svc="${5:-}" envfile argvf rc t0
  envfile="${LOGS}/${label}.env"
  cat >"$envfile"
  argvf="${LOGS}/${label}.argv"
  (cd "$wt" && set -a && source "$envfile" && set +a && DRY_RUN=1 bash "tools/scripts/${script}" "$mode" ${svc:+"$svc"}) >"${argvf}.orig"
  tail -n +2 "${argvf}.orig" | sed -e "s/^proctira-${svc:-platform}\$/prt1217-t02-${svc:-platform}/" -e "s/^proctira-production\$/${PR_NAMESPACE}/" >"$argvf"
  diff "${argvf}.orig" <(head -n 1 "${argvf}.orig"; cat "$argvf") >"${argvf}.substitution" || true
  mapfile -t ARGV <"$argvf"
  [[ "${ARGV[0]}" == helm ]] || pr_die "unexpected argv from ${script}"
  t0="$(pr_now_ms)"
  set +e
  (cd "$wt" && set -a && source "$envfile" && set +a && timeout 1200 "${ARGV[@]}") >"${LOGS}/${label}.log" 2>&1
  rc=$?
  set -e
  echo "{\"label\":\"${label}\",\"rc\":${rc},\"ms\":$(elapsed "$t0")}" >>"${EVID}/deploy-steps.jsonl"
  pr_log "${label}: rc=${rc} in $(elapsed "$t0") ms"
  return "$rc"
}
deploy_svc() { svc_env "$1" "$3" | run_deploy "$2-$3" "$(wt_of "$1")" deploy-service-helm.sh upgrade "$3"; }
deploy_plat() { plat_env "$1" | run_deploy "$2-platform" "$(wt_of "$1")" deploy-platform-helm.sh upgrade; }
rollback_svc() { svc_env n "$2" | run_deploy "$1-$2" "$WT_N" deploy-service-helm.sh rollback "$2"; }
rollback_plat() { plat_env n | run_deploy "$1-platform" "$WT_N" deploy-platform-helm.sh rollback; }
# Lane-only: the chart has no S3 endpoint / CA value for the backup CronJob.
patch_backup_cronjob() {
  local cj
  cj="$(pr_kubectl -n "$PR_NAMESPACE" get cronjob -l app.kubernetes.io/part-of=proctira-platform -o name | grep pg-backup | head -n 1)"
  [[ -n "$cj" ]] || pr_die "no pg-backup CronJob"
  pr_kubectl -n "$PR_NAMESPACE" patch "$cj" --type=strategic -p '{"spec":{"jobTemplate":{"spec":{"template":{"spec":{
    "volumes":[{"name":"lane-ca","configMap":{"name":"prt1217-t02-ca"}}],
    "containers":[{"name":"pg-backup","env":[{"name":"AWS_ENDPOINT_URL","value":"https://minio:9000"},{"name":"AWS_CA_BUNDLE","value":"/etc/prt1217-ca/ca.crt"}],
      "volumeMounts":[{"name":"lane-ca","mountPath":"/etc/prt1217-ca","readOnly":true}]}]}}}}}}' >>"${LOGS}/patch-cronjob.log"
}
s3() { # aws CLI from the dr-tools image against the lane MinIO (TLS, lane CA); credentials via env file
  local envf="${SECRETS_DIR}/s3.env"
  [[ -f "$envf" ]] || (umask 077 && printf 'AWS_ACCESS_KEY_ID=%s\nAWS_SECRET_ACCESS_KEY=%s\nAWS_DEFAULT_REGION=us-east-1\nAWS_ENDPOINT_URL=https://127.0.0.1:%s\nAWS_CA_BUNDLE=/ca/ca.crt\n' \
    "$(pr_secret compose.env S3_ACCESS_KEY)" "$(pr_secret compose.env S3_SECRET_KEY)" "$PR_MINIO_PORT" >"$envf")
  timeout 300 docker run --rm --network host --user "$(id -u):$(id -g)" --env-file "$envf" -v "${SECRETS_DIR}/tls/ca.crt:/ca/ca.crt:ro" \
    --entrypoint aws "prt1217/dr-tools:${N_TAG}" "$@"
}
wait_ready() { # all Deployments in the namespace fully available, up to $1 s
  local deadline=$(($(date +%s) + ${1:-600}))
  while (($(date +%s) < deadline)); do
    if pr_kubectl -n "$PR_NAMESPACE" get deploy -o json | node -e '
const d=JSON.parse(require("fs").readFileSync(0,"utf8")).items;
const bad=d.filter(x=>(x.status.readyReplicas||0)<x.spec.replicas||(x.status.updatedReplicas||0)<x.spec.replicas);
process.exit(d.length&&!bad.length?0:1);'; then return 0; fi
    sleep 5
  done
  return 1
}

# --- health snapshot: writes evidence/health-<label>.json + raw files --------
H() {
  local label="${1:?label}" d
  d="${EVID}/health-${label}"
  mkdir -p "$d"
  pr_kubectl -n "$PR_NAMESPACE" get deploy,rs,pods,pdb,externalsecret,cronjob,ingress -o wide >"${d}/objects.txt" 2>&1 || true
  pr_kubectl -n "$PR_NAMESPACE" get deploy -o json >"${d}/deploy.json"
  pr_kubectl -n "$PR_NAMESPACE" get externalsecret -o json >"${d}/externalsecret.json"
  pr_kubectl -n "$PR_NAMESPACE" get pods -o json >"${d}/pods.json"
  # Plain env values (PRT-T02-1 workaround, stub keys) must not land in evidence.
  node "${LANE}/tooling/redact-k8s-json.js" "${d}/deploy.json" "${d}/pods.json"
  curl -sS -o "${d}/gateway-ready.json" -w '%{http_code}' --max-time 10 "http://127.0.0.1:${PR_GATEWAY_PORT}/health/ready" >"${d}/gateway-ready.code" || echo 000 >"${d}/gateway-ready.code"
  curl -sS -o "${d}/web-ready.json" -w '%{http_code}' --max-time 10 "http://127.0.0.1:${PR_WEB_PORT}/api/ready" >"${d}/web-ready.code" || echo 000 >"${d}/web-ready.code"
  curl -sS -o "${d}/ingress-api-ready.json" -w '%{http_code}' --max-time 10 --cacert "${SECRETS_DIR}/tls/ca.crt" \
    --resolve "${API_HOST}:${PR_INGRESS_HTTPS}:127.0.0.1" "https://${API_HOST}:${PR_INGRESS_HTTPS}/health/ready" >"${d}/ingress-api.code" || echo 000 >"${d}/ingress-api.code"
  curl -sS -o "${d}/ingress-web-ready.json" -w '%{http_code}' --max-time 10 --cacert "${SECRETS_DIR}/tls/ca.crt" \
    --resolve "${WEB_HOST}:${PR_INGRESS_HTTPS}:127.0.0.1" "https://${WEB_HOST}:${PR_INGRESS_HTTPS}/api/ready" >"${d}/ingress-web.code" || echo 000 >"${d}/ingress-web.code"
  curl -sS --max-time 10 'http://127.0.0.1:36306/api/v1/query?query=up' >"${d}/prom-up.json" 2>/dev/null || echo '{}' >"${d}/prom-up.json"
  # Gateway pod -> MinIO over TLS with the lane CA (object-storage reachability).
  local gwpod
  gwpod="$(pr_kubectl -n "$PR_NAMESPACE" get pods -l app.kubernetes.io/name=api-gateway --field-selector=status.phase=Running -o name | head -n 1)"
  if [[ -n "$gwpod" ]]; then
    pr_kubectl -n "$PR_NAMESPACE" exec "$gwpod" -c api-gateway -- node -e '
fetch("https://minio:9000/minio/health/live",{signal:AbortSignal.timeout(5000)}).then(r=>{console.log(r.status);},e=>{console.log("ERR "+(e.cause?.code||e.message));});' \
      >"${d}/gateway-minio-tls.txt" 2>&1 || true
  fi
  node - "$d" "$label" >"${EVID}/health-${label}.json" <<'NODE'
const fs=require('fs');const [d,label]=process.argv.slice(2);
const rd=(f)=>{try{return fs.readFileSync(`${d}/${f}`,'utf8').trim();}catch{return '';}};
const js=(f)=>{try{return JSON.parse(rd(f));}catch{return null;}};
const deps=(js('deploy.json')?.items||[]).map(x=>({name:x.metadata.name,replicas:x.spec.replicas,ready:x.status.readyReplicas||0,updated:x.status.updatedReplicas||0,
  image:x.spec.template.spec.containers[0].image}));
const es=(js('externalsecret.json')?.items||[]).map(x=>({name:x.metadata.name,ready:(x.status?.conditions||[]).find(c=>c.type==='Ready')?.status}));
const up=(js('prom-up.json')?.data?.result||[]).map(r=>({job:r.metric.job,service:r.metric.service,pod:r.metric.pod,value:r.value?.[1]}));
const gw=js('gateway-ready.json');
const out={label,at:new Date().toISOString(),
  deployments:deps,allDeploymentsReady:deps.length>0&&deps.every(x=>x.ready===x.replicas&&x.updated===x.replicas),
  externalSecrets:es,allExternalSecretsReady:es.length>0&&es.every(x=>x.ready==='True'),
  gatewayReady:{code:rd('gateway-ready.code'),status:gw?.status,checks:gw?.checks},
  webReady:{code:rd('web-ready.code')},
  ingress:{api:rd('ingress-api.code'),web:rd('ingress-web.code')},
  prometheusUp:up,appTargetsUp:up.filter(u=>u.job==='kubernetes-pods').length>0&&up.filter(u=>u.job==='kubernetes-pods').every(u=>u.value==='1'),
  gatewayMinioTls:rd('gateway-minio-tls.txt')};
out.green=out.allDeploymentsReady&&out.allExternalSecretsReady&&out.gatewayReady.code==='200'&&out.webReady.code==='200'&&out.ingress.api==='200'&&out.ingress.web==='200'&&out.appTargetsUp;
console.log(JSON.stringify(out,null,2));
NODE
  pr_log "health ${label}: green=$(node -pe "require('${EVID}/health-${label}.json').green")"
}

probe_start() {
  local name="$1"
  # shellcheck disable=SC1091
  set -a && source "${SECRETS_DIR}/probe.env" && set +a
  PROBE_BASE_URL="http://127.0.0.1:${PR_GATEWAY_PORT}" node "$PROBE" --out "${LANE}/probe/probe-${name}.jsonl" \
    --interval "$PROBE_INTERVAL" --marker-prefix "t02-${name}" >"${LANE}/probe/probe-${name}.summary.json" 2>"${LANE}/probe/probe-${name}.err" &
  echo $! >>"${LOGS}/probe.pids"
  echo $!
}
stop_all_probes() {
  local p
  if [[ -f "${LOGS}/probe.pids" ]]; then
    while read -r p; do kill -TERM "$p" 2>/dev/null || true; done <"${LOGS}/probe.pids"
    rm -f "${LOGS}/probe.pids"
  fi
}
trap stop_all_probes EXIT
probe_stop() {
  kill -TERM "$1" 2>/dev/null || true
  wait "$1" 2>/dev/null || true
}
probe_summary() {
  node --input-type=module -e '
const { summarize, readSamples } = await import(process.argv[1]);
const s = readSamples(process.argv[2]);
const sum = summarize(s, { intervalMs: Number(process.argv[3]) });
const writes = s.filter((x) => x.check === "write");
console.log(JSON.stringify({ ...sum, writes: writes.length, failedWrites: writes.filter((x) => !(x.status >= 200 && x.status < 300)).length }));' \
    "$PROBE" "${LANE}/probe/probe-$1.jsonl" "$PROBE_INTERVAL"
}

P1() {
  pr_guard
  local t0 t gate=false neg=false
  t0="$(pr_now_ms)"
  # Roles the deploy needs beyond the bootstrap (BACKUP_RESTORE.md §3.5; PRC-M623).
  psql "$BOOTSTRAP_DATABASE_URL" -v ON_ERROR_STOP=1 -q -v bpw="$BACKUP_ROLE_PASSWORD" -v ppw="$PHI_ROLE_PASSWORD" >/dev/null <<'SQL'
SELECT format('CREATE ROLE proctira_backup LOGIN BYPASSRLS PASSWORD %L', :'bpw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'proctira_backup') \gexec
GRANT pg_read_all_data TO proctira_backup;
SELECT format('ALTER ROLE proctira_phi_retention LOGIN PASSWORD %L', :'ppw') \gexec
SQL
  local migrate_ms schema count
  if grep -q 'run-target-database-migrations: PASS' "${LOGS}/p1-migrate-n1.log" 2>/dev/null; then
    # Resumed P1: the clean apply already passed (first attempt); keep its log and timing.
    migrate_ms="$(node -e 'const l=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n");const t=(x)=>{const [h,m,s]=x.slice(0,12).split(":");return (+h*3600+ +m*60+ +s)*1000;};console.log(Math.round(t(l[l.length-1])-t(l[0])))' "${LOGS}/p1-migrate-n1.log")"
    pr_log "P1: N-1 migrations already applied (log kept); ${migrate_ms} ms first-to-last log line"
  else
    t="$(pr_now_ms)"
    migrate_from "$WT_N1" "${LOGS}/p1-migrate-n1.log"
    migrate_ms="$(elapsed "$t")"
  fi
  schema="$(psql "$MIGRATOR_DATABASE_URL" -At -c "SELECT max(filename) FROM schema_migrations")"
  count="$(psql "$MIGRATOR_DATABASE_URL" -At -c "SELECT count(*) FROM schema_migrations")"
  # Runtime role gate (deploy.yml runtime-role-gate) + BYPASSRLS negative control.
  (cd "$WT_N1" && DATABASE_URL="$RUNTIME_DATABASE_URL" RUNTIME_ROLE_GATE_REQUIRED=1 RUNTIME_ROLE_EXPECTED=proctira_app \
    bash tools/scripts/assert-runtime-database-role.sh) >"${LOGS}/p1-role-gate.log" 2>&1 && gate=true
  psql "$BOOTSTRAP_DATABASE_URL" -v ON_ERROR_STOP=1 -q -v pw="$APP_ROLE_PASSWORD" >/dev/null <<'SQL'
SELECT format('CREATE ROLE prt1217_t02_bypass LOGIN BYPASSRLS PASSWORD %L', :'pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prt1217_t02_bypass') \gexec
SQL
  if ! (cd "$WT_N1" && DATABASE_URL="postgresql://prt1217_t02_bypass:${APP_ROLE_PASSWORD}@127.0.0.1:${PR_PG_PORT}/proctira" \
    RUNTIME_ROLE_GATE_REQUIRED=1 RUNTIME_ROLE_EXPECTED=prt1217_t02_bypass bash tools/scripts/assert-runtime-database-role.sh) \
    >"${LOGS}/p1-role-gate-negative.log" 2>&1; then neg=true; fi
  psql "$BOOTSTRAP_DATABASE_URL" -q -c 'DROP ROLE IF EXISTS prt1217_t02_bypass' >/dev/null
  [[ "$gate" == true && "$neg" == true ]] || pr_die "runtime role gate pass=${gate} negativeFailed=${neg}"
  # Object storage buckets: app bucket + offsite backup bucket with Object Lock.
  s3 s3api head-bucket --bucket proctira >/dev/null 2>&1 || s3 s3api create-bucket --bucket proctira >>"${LOGS}/p1-buckets.log" 2>&1
  s3 s3api head-bucket --bucket prt1217-t02-backups >/dev/null 2>&1 \
    || s3 s3api create-bucket --bucket prt1217-t02-backups --object-lock-enabled-for-bucket >>"${LOGS}/p1-buckets.log" 2>&1
  bash "${LANE}/tooling/cluster-setup.sh" >"${LOGS}/p1-cluster-setup.log" 2>&1
  pr_kubectl -n "$PR_NAMESPACE" apply -f - >/dev/null <<'YAML'
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: prt1217-t02-pg-backups }
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: standard
  resources: { requests: { storage: 3Gi } }
YAML
  [[ -f "${EVID}/mon-setup.json" ]] || bash "${LANE}/tooling/mon-setup.sh" >"${LOGS}/p1-mon-setup.log" 2>&1
  local d0 rc_p rc_g rc_w
  d0="$(pr_now_ms)"
  # deploy.yml order: deploy (edge services) and deploy-platform both follow
  # migrate-database + runtime-role-gate; run platform first so the backup
  # CronJob exists for the next deploy's predeploy-backup.
  set +e
  deploy_plat n1 p1; rc_p=$?
  deploy_svc n1 p1 api-gateway; rc_g=$?
  deploy_svc n1 p1 web; rc_w=$?
  set -e
  local ready_ms=null
  wait_ready 600 && ready_ms="$(elapsed "$d0")"
  ((rc_p == 0)) && patch_backup_cronjob
  pr_wait_http "http://127.0.0.1:${PR_GATEWAY_PORT}/health/ready" 120 || true
  sleep 45 # one Prometheus scrape cycle after Ready
  H p1-n1
  pr_record P1 "{\"at\":\"$(pr_utc)\",\"durationMs\":$(elapsed "$t0"),\"migrateN1Ms\":${migrate_ms},\"schemaTop\":\"${schema}\",\"schemaRows\":${count},\"roleGatePass\":${gate},\"bypassRlsGateFailed\":${neg},\"rc\":{\"platform\":${rc_p},\"api-gateway\":${rc_g},\"web\":${rc_w}},\"allReadyMsFromFirstDeploy\":${ready_ms},\"migrations\":$(migration_timings "${LOGS}/p1-migrate-n1.log")}"
}

P2() {
  pr_guard
  local url="${MIGRATOR_DATABASE_URL%/*}/prt1217_fresh" rc1 rc2 a1 a2
  psql "$BOOTSTRAP_DATABASE_URL" -v ON_ERROR_STOP=1 -qAt -c "SELECT 1 FROM pg_database WHERE datname='prt1217_fresh'" | grep -q 1 \
    && psql "$BOOTSTRAP_DATABASE_URL" -v ON_ERROR_STOP=1 -q -c 'DROP DATABASE prt1217_fresh' >/dev/null
  psql "$BOOTSTRAP_DATABASE_URL" -v ON_ERROR_STOP=1 -q -c 'CREATE DATABASE prt1217_fresh' >/dev/null
  # Same per-database bootstrap the Postgres image runs for POSTGRES_DB (owner, grants, extensions).
  pr_assert_target_container "${PR_PROJECT}-postgres-1"
  MIGRATOR_PASSWORD="$MIGRATOR_PASSWORD" APP_ROLE_PASSWORD="$APP_ROLE_PASSWORD" timeout 120 docker exec \
    -e POSTGRES_USER=postgres -e POSTGRES_DB=prt1217_fresh -e MIGRATOR_PASSWORD -e APP_ROLE_PASSWORD \
    "${PR_PROJECT}-postgres-1" bash /docker-entrypoint-initdb.d/02_local_passwords.sh >"${LOGS}/p2-bootstrap.log" 2>&1
  set +e
  migrate_from "$WT_N" "${LOGS}/p2-migrate-fresh-1.log" "$url"; rc1=$?
  migrate_from "$WT_N" "${LOGS}/p2-migrate-fresh-2.log" "$url"; rc2=$?
  set -e
  a1="$(grep -oE 'applied=[0-9]+, ledger_skipped=[0-9]+' "${LOGS}/p2-migrate-fresh-1.log" | tail -n 1)"
  a2="$(grep -oE 'applied=[0-9]+, ledger_skipped=[0-9]+' "${LOGS}/p2-migrate-fresh-2.log" | tail -n 1)"
  pr_record P2 "{\"at\":\"$(pr_utc)\",\"db\":\"prt1217_fresh\",\"run1\":{\"rc\":${rc1},\"summary\":\"${a1}\"},\"run2\":{\"rc\":${rc2},\"summary\":\"${a2}\"},\"schemaTop\":\"$(psql "$url" -At -c 'SELECT max(filename) FROM schema_migrations')\",\"schemaRows\":$(psql "$url" -At -c 'SELECT count(*) FROM schema_migrations'),\"timings\":$(migration_timings "${LOGS}/p2-migrate-fresh-1.log")}"
}

P3() {
  pr_guard
  local t seed_ms job_ms artifact lock
  t="$(pr_now_ms)"
  (cd "$WT_N1" && MIGRATOR_DATABASE_URL="$MIGRATOR_DATABASE_URL" SCALE=0.5 TENANTS=50 DAYS=90 SEED_PRODLIKE_CONFIRM_DB=proctira \
    FIXTURE_OUT="${LANE}/fixtures.json" bash tools/scripts/seed-prodlike-volume.sh) 2>&1 | ts_log >"${LOGS}/p3-seed.log"
  seed_ms="$(elapsed "$t")"
  psql "$MIGRATOR_DATABASE_URL" -q -c 'ANALYZE' >/dev/null
  bash "${LANE}/tooling/keycloak-setup.sh" "${LANE}/fixtures.json" >"${LOGS}/p3-keycloak-setup.log" 2>&1
  # Pre-deploy backup exactly as deploy.yml predeploy-backup runs it (N's script).
  printf '#!/usr/bin/env bash\nexec timeout 1800 kubectl --context %s "$@"\n' "$PR_CONTEXT" >"${LANE}/tooling/kubectl-t02"
  chmod +x "${LANE}/tooling/kubectl-t02"
  t="$(pr_now_ms)"
  (cd "$WT_N" && KUBECTL="${LANE}/tooling/kubectl-t02" ENVIRONMENT=production NAMESPACE="$PR_NAMESPACE" \
    HEAD_SHA="$N_SHA" RUN_ID="t02p3$(date +%s)" PREDEPLOY_BACKUP_TIMEOUT=1800 \
    bash tools/scripts/predeploy-backup.sh) >"${LOGS}/p3-predeploy-backup.log" 2>&1
  job_ms="$(elapsed "$t")"
  artifact="$(sed -n 's/^artifact=//p' "${LOGS}/p3-predeploy-backup.log" | tail -n 1)"
  s3 s3api get-object-retention --bucket prt1217-t02-backups --key "pg-backups/$(basename "$artifact")" >"${EVID}/p3-offsite-retention.json" 2>&1 || true
  lock="$(node -pe 'try{JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).Retention.Mode}catch{"none"}' "${EVID}/p3-offsite-retention.json")"
  psql "$BOOTSTRAP_DATABASE_URL" -At -F $'\t' -c "SELECT relname, n_live_tup FROM pg_stat_user_tables WHERE n_live_tup > 10000 ORDER BY n_live_tup DESC" >"${EVID}/p3-row-counts.tsv"
  pr_record P3 "{\"at\":\"$(pr_utc)\",\"seedMs\":${seed_ms},\"tenants\":$(node -pe "require('${LANE}/fixtures.json').tenants.length"),\"keycloakUsers\":$(($(wc -l <"${SECRETS_DIR}/t02-users.tsv") - 1)),\"backupJobMs\":${job_ms},\"artifact\":\"${artifact}\",\"offsiteObjectLock\":\"${lock}\",\"dbBytes\":$(psql "$BOOTSTRAP_DATABASE_URL" -At -c "SELECT pg_database_size('proctira')")}"
}

P4() {
  pr_guard
  local pid t0 t migrate_ms up_ms rc_g rc_w rc_p lock_hits
  pid="$(probe_start p4)"
  sleep 20
  t0="$(pr_now_ms)"
  t="$(pr_now_ms)"
  set +e
  migrate_from "$WT_N" "${LOGS}/p4-migrate-n.log"; local rc_m=$?
  set -e
  migrate_ms="$(elapsed "$t")"
  ((rc_m == 0)) || { probe_stop "$pid"; pr_die "N migrations failed (rc=${rc_m})"; }
  (cd "$WT_N" && DATABASE_URL="$RUNTIME_DATABASE_URL" RUNTIME_ROLE_GATE_REQUIRED=1 RUNTIME_ROLE_EXPECTED=proctira_app \
    bash tools/scripts/assert-runtime-database-role.sh) >"${LOGS}/p4-role-gate.log" 2>&1
  set +e
  deploy_svc n p4 api-gateway; rc_g=$?
  deploy_svc n p4 web; rc_w=$?
  deploy_plat n p4; rc_p=$?
  set -e
  ((rc_p == 0)) && patch_backup_cronjob
  wait_ready 600 || true
  up_ms="$(elapsed "$t0")"
  sleep 60
  probe_stop "$pid"
  lock_hits="$(grep -ciE 'lock timeout|canceling statement due to lock timeout|lock_not_available' "${LOGS}/p4-migrate-n.log" || true)"
  H p4-n
  pr_record P4 "{\"at\":\"$(pr_utc)\",\"migrateNMs\":${migrate_ms},\"upgradeMs\":${up_ms},\"lockTimeoutHits\":${lock_hits:-0},\"rc\":{\"migrate\":${rc_m},\"api-gateway\":${rc_g},\"web\":${rc_w},\"platform\":${rc_p}},\"schemaTop\":\"$(psql "$MIGRATOR_DATABASE_URL" -At -c 'SELECT max(filename) FROM schema_migrations')\",\"migrations\":$(migration_timings "${LOGS}/p4-migrate-n.log"),\"probe\":$(probe_summary p4)}"
}

P5() {
  pr_guard
  local pid t0 rb_ms rc_g rc_w rc_p
  pid="$(probe_start p5)"
  sleep 20
  t0="$(pr_now_ms)"
  set +e
  rollback_svc p5-rollback api-gateway; rc_g=$?
  rollback_svc p5-rollback web; rc_w=$?
  rollback_plat p5-rollback; rc_p=$?
  set -e
  ((rc_p == 0)) && patch_backup_cronjob
  wait_ready 600 || true
  rb_ms="$(elapsed "$t0")"
  sleep 60
  probe_stop "$pid"
  H p5-rolled-back
  local rb_json
  rb_json="{\"rollbackMs\":${rb_ms},\"rc\":{\"api-gateway\":${rc_g},\"web\":${rc_w},\"platform\":${rc_p}},\"schemaTop\":\"$(psql "$MIGRATOR_DATABASE_URL" -At -c 'SELECT max(filename) FROM schema_migrations')\",\"probe\":$(probe_summary p5)}"
  # Roll forward to N again (environment stays at N for wave 2).
  pid="$(probe_start p5f)"
  sleep 20
  t0="$(pr_now_ms)"
  set +e
  deploy_svc n p5f api-gateway; local fg=$?
  deploy_svc n p5f web; local fw=$?
  deploy_plat n p5f; local fp=$?
  set -e
  ((fp == 0)) && patch_backup_cronjob
  wait_ready 600 || true
  local fw_ms
  fw_ms="$(elapsed "$t0")"
  sleep 60
  probe_stop "$pid"
  H p5-forward-n
  pr_record P5 "{\"at\":\"$(pr_utc)\",\"rollback\":${rb_json},\"forward\":{\"ms\":${fw_ms},\"rc\":{\"api-gateway\":${fg},\"web\":${fw},\"platform\":${fp}},\"probe\":$(probe_summary p5f)}}"
}

for ph in "$@"; do
  case "$ph" in
    P1 | P2 | P3 | P4 | P5) pr_log "=== ${ph} ===" && "$ph" ;;
    H:*) H "${ph#H:}" ;;
    *) pr_die "unknown phase ${ph}" ;;
  esac
done

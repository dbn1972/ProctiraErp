#!/usr/bin/env bash
# =============================================================================
# T2 CODE step: re-run the failing legs against the fixes (rules.md CODE).
#   plat     upgrade prt1217-t02-platform with the fixed chart from the PR
#            worktree W/prt1217-t02-platform-workers, production argv, N images,
#            WITHOUT the PRT-T02-1/-2 workarounds (values-platform-t02-fix.yaml);
#            the lane store's platform key gains JWT_SECRET/JWT_SECRET_PREVIOUS
#            (same values as the shared key, never printed)
#   gwbuild  build prt1217/api-gateway:fixgw-<sha12> from N + the PRT-T02-3 fix
#            commit (detached worktree W/prt1217-t02-fixgw), push to the lane
#            registry -> evidence/registry-fixgw.json
#   gw       upgrade prt1217-t02-api-gateway to that image (production argv)
#   restore  helm rollback both releases to their previous revision, so the
#            environment is back at N (main) for wave 2
# Each leg writes evidence/FIX-<leg>.json and a health snapshot.
# Usage: fix-rerun.sh plat gwbuild gw restore
# =============================================================================
set -euo pipefail
ARGS=("$@")
set --
# shellcheck disable=SC1091
source "$(dirname "${BASH_SOURCE[0]}")/t02.sh"
set -- "${ARGS[@]}"
readonly WT_FIXPLAT=/home/ec2-user/ProctiraErp/.agents/worktrees/prt1217-t02-platform-workers
readonly WT_FIXGW=/home/ec2-user/ProctiraErp/.agents/worktrees/prt1217-t02-fixgw
readonly GW_FIX_COMMIT="${GW_FIX_COMMIT:?GW_FIX_COMMIT (PRT-T02-3 commit on security/prt1217-t02-gateway-metrics)}"

prom_up() { # prom_up <service label> -> JSON array of {pod,value}
  curl -sS --max-time 10 --get 'http://127.0.0.1:36306/api/v1/query' \
    --data-urlencode "query=up{job=\"kubernetes-pods\",service=\"$1\"}" |
    node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8")).data?.result||[];console.log(JSON.stringify(r.map(x=>({pod:x.metric.pod,value:x.value?.[1]}))))'
}

plat_env_fix() {
  printf 'HELM_KUBECONTEXT=%s\nENVIRONMENT=production\nIMAGE_TAG=sha-%s\nPLATFORM_EXISTING_SECRET=prt1217-t02-platform\nREGISTRY=localhost:5000\nIMAGE_NAMESPACE=prt1217\nPLATFORM_EXTRA_VALUES_FILES=%s\nETL_WORKER_DIGEST=%s\nEXAM_WORKER_DIGEST=%s\nDR_TOOLS_DIGEST=%s\n' \
    "$PR_CONTEXT" "$N_SHA" "${LANE}/tooling/values-platform-t02-fix.yaml" \
    "$(reg n etl-worker digest)" "$(reg n exam-document-worker digest)" "$(reg n dr-tools digest)"
}

# Lane store: platform key = platform.json + the gateway's JWT pair (PRT-T02-1).
store_add_jwt() {
  (umask 077 && node -e '
const fs=require("fs");const [p,s,o]=process.argv.slice(1);
const plat=JSON.parse(fs.readFileSync(p,"utf8")), shared=JSON.parse(fs.readFileSync(s,"utf8"));
plat.JWT_SECRET=shared.JWT_SECRET; plat.JWT_SECRET_PREVIOUS=shared.JWT_SECRET_PREVIOUS??"";
if(!plat.JWT_SECRET) process.exit(3);
fs.writeFileSync(o,JSON.stringify(plat),{mode:0o600});' \
    "${SECRETS_DIR}/platform.json" "${SECRETS_DIR}/shared.json" "${SECRETS_DIR}/platform-fix.json")
  pr_kubectl get clustersecretstore "$STORE_NAME" -o json >"${SECRETS_DIR}/.store.json"
  (umask 077 && node -e '
const fs=require("fs");const [sp,key,file]=process.argv.slice(1);
const data=JSON.parse(fs.readFileSync(sp,"utf8")).spec.provider.fake.data||[];
const value=fs.readFileSync(file,"utf8");const i=data.findIndex((d)=>d.key===key);
fs.writeFileSync(sp+".patch",JSON.stringify([i>=0?{op:"replace",path:`/spec/provider/fake/data/${i}`,value:{key,value}}:{op:"add",path:"/spec/provider/fake/data/-",value:{key,value}}]),{mode:0o600});' \
    "${SECRETS_DIR}/.store.json" "$T02_PLATFORM_KEY" "${SECRETS_DIR}/platform-fix.json")
  pr_kubectl patch clustersecretstore "$STORE_NAME" --type=json --patch-file "${SECRETS_DIR}/.store.json.patch" >/dev/null
  rm -f "${SECRETS_DIR}/.store.json" "${SECRETS_DIR}/.store.json.patch"
}

# Rendered worker env facts (names and sources only, never values).
worker_env_facts() {
  pr_kubectl -n "$PR_NAMESPACE" get deploy -l app.kubernetes.io/part-of=proctira-platform -o json | node -e '
const d=JSON.parse(require("fs").readFileSync(0,"utf8")).items;const out={};
for(const x of d){const c=x.spec.template.spec.containers[0];const n=x.metadata.labels["app.kubernetes.io/name"];
 const env=Object.fromEntries((c.env||[]).map(e=>[e.name,e.valueFrom?.secretKeyRef?`secretKeyRef:${e.valueFrom.secretKeyRef.name}/${e.valueFrom.secretKeyRef.key}`:(["JWT_SECRET","METRICS_BEARER_TOKEN"].includes(e.name)?"PLAIN-VALUE":e.value)]));
 out[n]={JWT_SECRET:env.JWT_SECRET??null,JWT_SECRET_PREVIOUS:env.JWT_SECRET_PREVIOUS??null,RABBITMQ_EXCHANGE:env.RABBITMQ_EXCHANGE??null,
  QUEUE_BACKEND:env.QUEUE_BACKEND??null,METRICS_BEARER_TOKEN:env.METRICS_BEARER_TOKEN??null,
  scrape:Object.fromEntries(Object.entries(x.spec.template.metadata.annotations||{}).filter(([k])=>k.startsWith("prometheus.io/")))};}
console.log(JSON.stringify(out));'
}

plat() {
  pr_guard
  store_add_jwt
  local t0 rc
  t0="$(pr_now_ms)"
  set +e
  plat_env_fix | run_deploy fix-platform "$WT_FIXPLAT" deploy-platform-helm.sh upgrade
  rc=$?
  set -e
  ((rc == 0)) && patch_backup_cronjob
  wait_ready 600 || true
  local up_ms
  up_ms="$(elapsed "$t0")"
  sleep 45 # one scrape cycle
  H fix-plat
  local es
  es="$(pr_kubectl -n "$PR_NAMESPACE" get externalsecret prt1217-t02-platform -o json | node -e '
const x=JSON.parse(require("fs").readFileSync(0,"utf8"));
console.log(JSON.stringify({keys:(x.spec.data||[]).map(d=>d.secretKey).sort(),ready:(x.status?.conditions||[]).find(c=>c.type==="Ready")?.status}))')"
  pr_record FIX-plat "{\"at\":\"$(pr_utc)\",\"chartWorktree\":\"${WT_FIXPLAT}\",\"chartSha\":\"$(git -C "$WT_FIXPLAT" rev-parse HEAD)\",\"rc\":${rc},\"msToReady\":${up_ms},\"restarts\":$(pr_kubectl -n "$PR_NAMESPACE" get pods -l app.kubernetes.io/part-of=proctira-platform -o json | node -e 'const p=JSON.parse(require("fs").readFileSync(0,"utf8")).items;console.log(JSON.stringify(p.map(x=>({pod:x.metadata.name,ready:(x.status.containerStatuses||[]).every(c=>c.ready),restarts:(x.status.containerStatuses||[]).reduce((a,c)=>a+c.restartCount,0)}))))'),\"externalSecret\":${es},\"workerEnv\":$(worker_env_facts),\"prometheusEtlWorkerUp\":$(prom_up etl-worker),\"prometheusExamWorkerUp\":$(prom_up exam-document-worker)}"
}

gwbuild() {
  pr_guard
  if [[ ! -d "$WT_FIXGW" ]]; then
    git -C /home/ec2-user/ProctiraErp worktree add --detach "$WT_FIXGW" "$N_SHA" >/dev/null
    git -C "$WT_FIXGW" -c user.name=prt1217-t02 -c user.email=prt1217-t02@localhost cherry-pick "$GW_FIX_COMMIT" >"${LOGS}/fixgw-cherry-pick.log" 2>&1
  fi
  local sha tag img path digest
  sha="$(git -C "$WT_FIXGW" rev-parse HEAD)"
  tag="fixgw-${sha:0:12}"
  img="prt1217/api-gateway:${tag}"
  if ! docker image inspect "$img" >/dev/null 2>&1; then
    (
      flock 9
      while :; do
        local avail_kb
        avail_kb="$(awk '/MemAvailable/{print $2}' /proc/meminfo)"
        if ~/bin/server-guard.sh </dev/null >/dev/null 2>&1 && ((avail_kb >= 12 * 1024 * 1024)); then break; fi
        pr_log "guard/mem gate blocked; waiting 120s"
        sleep 120
      done
      docker build -f "$WT_FIXGW/infrastructure/docker/Dockerfile.api-gateway" -t "$img" \
        --label "org.opencontainers.image.revision=${sha}" "$WT_FIXGW" >"${LOGS}/build-fixgw.log" 2>&1
    ) 9>"${T}/locks/build.lock"
  fi
  path="prt1217/api-gateway"
  docker tag "$img" "127.0.0.1:36357/${path}:${tag}"
  timeout 1800 docker push -q "127.0.0.1:36357/${path}:${tag}" >>"${LOGS}/push-fixgw.log" 2>&1
  digest="$(curl -fsS -o /dev/null -D - -H 'Accept: application/vnd.docker.distribution.manifest.v2+json' \
    "http://127.0.0.1:36357/v2/${path}/manifests/${tag}" | tr -d '\r' | awk -F': ' 'tolower($1)=="docker-content-digest"{print $2}')"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || pr_die "no registry digest for ${path}:${tag}"
  docker rmi "127.0.0.1:36357/${path}:${tag}" >/dev/null
  pr_record registry-fixgw "{\"which\":\"fixgw\",\"sha\":\"${sha}\",\"base\":\"${N_SHA}\",\"cherryPick\":\"${GW_FIX_COMMIT}\",\"images\":{\"api-gateway\":{\"repository\":\"localhost:5000/${path}\",\"tag\":\"${tag}\",\"digest\":\"${digest}\"}},\"recordedAt\":\"$(pr_utc)\"}"
}

gw_metrics_check() { # in-pod /metrics with the bearer, a wrong bearer and none (status codes only)
  local pod
  pod="$(pr_kubectl -n "$PR_NAMESPACE" get pods -l app.kubernetes.io/name=api-gateway --field-selector=status.phase=Running -o name | head -n 1)"
  pr_kubectl -n "$PR_NAMESPACE" exec "$pod" -c api-gateway -- node -e '
const u="http://127.0.0.1:3000/metrics",t=process.env.METRICS_BEARER_TOKEN||"";
const go=(h)=>fetch(u,{headers:h}).then(r=>r.status,e=>"ERR "+e.message);
Promise.all([go({authorization:"Bearer "+t}),go({authorization:"Bearer wrong-"+t.length}),go({})])
 .then(([ok,wrong,none])=>console.log(JSON.stringify({tokenSet:t.length>0,correct:ok,wrong,none})));'
}

gw() {
  pr_guard
  local t0 rc
  t0="$(pr_now_ms)"
  set +e
  svc_env fixgw api-gateway | run_deploy fix-api-gateway "$WT_N" deploy-service-helm.sh upgrade api-gateway
  rc=$?
  set -e
  wait_ready 600 || true
  local up_ms
  up_ms="$(elapsed "$t0")"
  sleep 45
  H fix-gw
  pr_record FIX-gw "{\"at\":\"$(pr_utc)\",\"image\":$(node -pe "JSON.stringify(require('${EVID}/registry-fixgw.json').images['api-gateway'])"),\"rc\":${rc},\"msToReady\":${up_ms},\"inPodMetrics\":$(gw_metrics_check),\"prometheusGatewayUp\":$(prom_up api-gateway),\"prometheusEtlWorkerUp\":$(prom_up etl-worker)}"
}

restore() {
  pr_guard
  local rc_g rc_p
  # Explicit revisions (the wave-1 end state in results.md), not "previous":
  # an --atomic failure would have added its own rollback revision.
  set +e
  REVISION=5 rollback_svc fix-restore api-gateway; rc_g=$?
  REVISION=4 rollback_plat fix-restore; rc_p=$?
  set -e
  ((rc_p == 0)) && patch_backup_cronjob
  wait_ready 600 || true
  sleep 45
  H fix-restored
  pr_record FIX-restore "{\"at\":\"$(pr_utc)\",\"rc\":{\"api-gateway\":${rc_g},\"platform\":${rc_p}},\"workerEnv\":$(worker_env_facts)}"
}

for leg in "$@"; do
  case "$leg" in
    plat | gwbuild | gw | restore) pr_log "=== fix ${leg} ===" && "$leg" ;;
    *) pr_die "unknown leg ${leg}" ;;
  esac
done

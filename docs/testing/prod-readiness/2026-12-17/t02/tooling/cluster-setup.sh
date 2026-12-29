#!/usr/bin/env bash
# =============================================================================
# T2: namespace-level setup on the shared prt1217 cluster (idempotent). Lane
# version of the namespace half of tools/scripts/prod-rehearsal/kind-up.sh (the
# cluster, ESO, ingress-nginx and metrics-server exist already: plan/cluster.md).
#   - ns prt1217-t02; selector-less Services + Endpoints for the compose
#     datastores at their prt1217-net IPs ("managed" endpoints outside the cluster)
#   - Secret proctira-metrics (metrics bearer, W1-SEC-07)
#   - NodePort Services 30301 gateway / 30302 web (selector instance = release)
#   - fake ClusterSecretStore keys prt1217/t02/production/{shared,platform}
#   - TLS Secrets for the two ingress hosts (lane CA; no cert-manager)
#   - ConfigMap prt1217-t02-ca (lane CA, trusted by gateway pods and the backup job)
#   - generated values file with the prt1217-net egress/ingress CIDR
# =============================================================================
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
pr_kubectl create namespace "$PR_NAMESPACE" --dry-run=client -o yaml | pr_kubectl apply -f - >/dev/null
ip_of() {
  local c="${PR_PROJECT}-$1-1"
  pr_assert_target_container "$c"
  docker inspect -f "{{(index .NetworkSettings.Networks \"${PR_NET}\").IPAddress}}" "$c"
}
for pair in postgres:5432 redis:6379 rabbitmq:5672 minio:9000 keycloak:8080; do
  name="${pair%%:*}"
  port="${pair##*:}"
  ip="$(ip_of "$name")"
  [[ "$ip" =~ ^172\.28\.17\.[0-9]+$ ]] || pr_die "no prt1217-net IP for ${name} (${ip})"
  pr_kubectl apply -n "$PR_NAMESPACE" -f - >/dev/null <<YAML
apiVersion: v1
kind: Service
metadata: { name: ${name} }
spec:
  ports: [{ name: tcp, port: ${port}, targetPort: ${port}, protocol: TCP }]
---
apiVersion: v1
kind: Endpoints
metadata: { name: ${name} }
subsets:
  - addresses: [{ ip: ${ip} }]
    ports: [{ name: tcp, port: ${port}, protocol: TCP }]
YAML
  echo "${name} ${ip}:${port}"
done >"${EVID}/datastore-endpoints.txt"
pr_kubectl -n "$PR_NAMESPACE" create secret generic proctira-metrics \
  --from-file=token="${SECRETS_DIR}/metrics.token" --dry-run=client -o yaml | pr_kubectl apply -f - >/dev/null
for pair in api-gateway:3000:${PR_GATEWAY_NODEPORT} web:3001:${PR_WEB_NODEPORT}; do
  IFS=: read -r svc target nodeport <<<"$pair"
  pr_kubectl apply -n "$PR_NAMESPACE" -f - >/dev/null <<YAML
apiVersion: v1
kind: Service
metadata: { name: prt1217-t02-${svc}-nodeport }
spec:
  type: NodePort
  selector: { app.kubernetes.io/name: ${svc}, app.kubernetes.io/instance: prt1217-t02-${svc} }
  ports: [{ name: http, port: ${target}, targetPort: http, nodePort: ${nodeport}, protocol: TCP }]
YAML
done
# Fake store: add or replace this lane's two keys (JSON patch; other lanes' keys untouched).
build_platform_json() {
  local app backup phi rabbit redis s3k s3s
  app="$(pr_secret compose.env DATABASE_URL)"
  backup="postgresql://proctira_backup:$(pr_secret urls.env BACKUP_ROLE_PASSWORD)@postgres:5432/proctira"
  phi="postgresql://proctira_phi_retention:$(pr_secret urls.env PHI_ROLE_PASSWORD)@postgres:5432/proctira"
  rabbit="$(pr_secret compose.env RABBITMQ_URL)"
  redis="$(pr_secret compose.env REDIS_URL)"
  s3k="$(pr_secret compose.env S3_ACCESS_KEY)"
  s3s="$(pr_secret compose.env S3_SECRET_KEY)"
  A="$app" B="$backup" P="$phi" R="$rabbit" D="$redis" K="$s3k" S="$s3s" AGE="$(cat "${SECRETS_DIR}/age.pub")" node -e '
const e=process.env;
require("fs").writeFileSync(process.argv[1], JSON.stringify({DATABASE_URL:e.A,BACKUP_DATABASE_URL:e.B,
  PHI_RETENTION_DATABASE_URL:e.P,RABBITMQ_URL:e.R,REDIS_URL:e.D,KAFKA_BROKERS:"kafka-disabled:9092",
  BACKUP_AGE_RECIPIENT:e.AGE,S3_ACCESS_KEY:e.K,S3_SECRET_KEY:e.S}), {mode:0o600});' "${SECRETS_DIR}/platform.json"
}
(umask 077 && build_platform_json)
pr_kubectl get clustersecretstore "$STORE_NAME" -o json >"${SECRETS_DIR}/.store.json"
node -e '
const fs=require("fs");
const [storePath, sharedKey, sharedFile, platKey, platFile]=process.argv.slice(1);
const store=JSON.parse(fs.readFileSync(storePath,"utf8"));
const data=store.spec.provider.fake.data||[];
const ops=[];
for (const [key,file] of [[sharedKey,sharedFile],[platKey,platFile]]) {
  const value=fs.readFileSync(file,"utf8");
  const i=data.findIndex((d)=>d.key===key);
  if (i>=0) ops.push({op:"replace",path:`/spec/provider/fake/data/${i}`,value:{key,value}});
  else ops.push({op:"add",path:"/spec/provider/fake/data/-",value:{key,value}});
}
fs.writeFileSync(storePath+".patch",JSON.stringify(ops),{mode:0o600});' \
  "${SECRETS_DIR}/.store.json" "$T02_SHARED_KEY" "${SECRETS_DIR}/shared.json" "$T02_PLATFORM_KEY" "${SECRETS_DIR}/platform.json"
pr_kubectl patch clustersecretstore "$STORE_NAME" --type=json --patch-file "${SECRETS_DIR}/.store.json.patch" >/dev/null
rm -f "${SECRETS_DIR}/.store.json" "${SECRETS_DIR}/.store.json.patch"
pr_kubectl get clustersecretstore "$STORE_NAME" -o jsonpath='{range .spec.provider.fake.data[*]}{.key}{"\n"}{end}' >"${EVID}/fake-store-keys.txt"
for pair in api-gateway:ingress-api web:ingress-web; do
  svc="${pair%%:*}"; leaf="${pair##*:}"
  pr_kubectl -n "$PR_NAMESPACE" create secret tls "prt1217-t02-tls-${svc}" \
    --cert="${SECRETS_DIR}/tls/${leaf}.crt" --key="${SECRETS_DIR}/tls/${leaf}.key" --dry-run=client -o yaml \
    | pr_kubectl apply -f - >/dev/null
done
pr_kubectl -n "$PR_NAMESPACE" create configmap prt1217-t02-ca --from-file=ca.crt="${SECRETS_DIR}/tls/ca.crt" \
  --dry-run=client -o yaml | pr_kubectl apply -f - >/dev/null
SUBNET="$(docker network inspect -f '{{(index .IPAM.Config 0).Subnet}}' "$PR_NET")"
[[ "$SUBNET" == 172.28.17.0/24 ]] || pr_die "unexpected ${PR_NET} subnet ${SUBNET}"
cat >"${LANE}/tooling/values-network.generated.yaml" <<YAML
# Generated by cluster-setup.sh: datastores and kind nodes share ${PR_NET} (${SUBNET}).
networkPolicy:
  egressCIDRs:
    - cidr: ${SUBNET}
      ports:
        - { protocol: TCP, port: 5432 }
        - { protocol: TCP, port: 6379 }
        - { protocol: TCP, port: 5672 }
        - { protocol: TCP, port: 9000 }
        - { protocol: TCP, port: 8080 }
  extraIngress:
    # NodePort traffic arrives from the node (kube-proxy SNAT).
    - from:
        - ipBlock: { cidr: ${SUBNET} }
YAML
pr_record cluster-setup "{\"at\":\"$(pr_utc)\",\"namespace\":\"${PR_NAMESPACE}\",\"subnet\":\"${SUBNET}\",\"store\":\"${STORE_NAME}\",\"keys\":[\"${T02_SHARED_KEY}\",\"${T02_PLATFORM_KEY}\"]}"

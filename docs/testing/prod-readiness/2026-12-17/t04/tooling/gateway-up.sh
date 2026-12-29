#!/usr/bin/env bash
# T4: clean Helm install of N (api-gateway) into prt1217-t04 with the production
# invocation shape. The helm argv comes from deploy-service-helm.sh (DRY_RUN=1);
# only the pinned release name (proctira-api-gateway -> prt1217-t04-api-gateway)
# is substituted and --kube-context is added (plan.md §1 rule).
# Usage: gateway-up.sh [template|upgrade]
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
MODE="${1:-upgrade}"
t4_kubectl create namespace "$T4_NS" --dry-run=client -o yaml | t4_kubectl apply -f - >/dev/null
# Lane-owned fake store (the shared prt1217-fake-store is edited by other lanes).
node -e '
const [name, value] = process.argv.slice(1);
process.stdout.write(JSON.stringify({ apiVersion: "external-secrets.io/v1", kind: "ClusterSecretStore",
  metadata: { name }, spec: { provider: { fake: { data: [{ key: "proctira/production/shared", value }] } } } }));' \
  "$T4_STORE" "$(cat "$SECRETS/shared.json")" | t4_kubectl apply -f - >/dev/null
endpoint t04-postgres 5432 "$(ip_of postgres)"
endpoint t04-redis 6379 "$(ip_of redis)"
endpoint t04-rabbitmq 5672 "$(ip_of rabbitmq)"
t4_kns create secret generic proctira-metrics --from-literal=token="$(openssl rand -hex 24)" \
  --dry-run=client -o yaml | t4_kns apply -f - >/dev/null
t4_kns apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Service
metadata: { name: prt1217-t04-api-gateway-nodeport }
spec:
  type: NodePort
  selector: { app.kubernetes.io/name: api-gateway, app.kubernetes.io/instance: ${T4_RELEASE} }
  ports: [{ name: http, port: 3000, targetPort: http, nodePort: ${T4_GW_NODEPORT}, protocol: TCP }]
YAML
mapfile -t ARGV < <(cd "$WT" && DRY_RUN=1 ENVIRONMENT=production NAMESPACE="$T4_NS" \
  IMAGE_REPOSITORY="$GW_IMAGE_REPO" IMAGE_TAG="$GW_TAG" EXTERNAL_SECRET_STORE="$T4_STORE" \
  EXTRA_VALUES_FILES="$TOOL/values-t04.yaml:$SECRETS/values-gateway-extra.yaml" HELM_TIMEOUT=600s \
  bash tools/scripts/deploy-service-helm.sh "$MODE" api-gateway | tail -n +2)
printf '%s\n' "${ARGV[@]}" | sed "s#${SECRETS}#<secrets>#" >"$EV/s2-helm-argv-${MODE}.txt"
[[ "${ARGV[0]}" == helm ]] || die "unexpected argv"
for i in "${!ARGV[@]}"; do
  [[ "${ARGV[$i]}" == proctira-api-gateway ]] && ARGV[$i]="$T4_RELEASE"
done
(cd "$WT" && "${ARGV[@]}" --kube-context "$T4_CTX")

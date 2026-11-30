#!/usr/bin/env bash
# =============================================================================
# Production rehearsal — kind cluster, ESO with the fake store, datastore
# Services/Endpoints and NodePorts (Track 5). Idempotent.
#
#   kind cluster proctira-prodrehearsal (API 127.0.0.1:35690; NodePorts
#   30600 -> 127.0.0.1:35600 gateway, 30601 -> 127.0.0.1:35601 web)
#   node created on the compose network proctira-prodrehearsal_proctira
#   External Secrets Operator ${ESO_CHART_VERSION} (serves v1beta1 and v1)
#   ClusterSecretStore ${STORE_NAME} (fake provider) holding
#   proctira/production/shared = secrets/shared.json
#   namespace proctira-production: selector-less Services + Endpoints for
#   postgres, redis, rabbitmq, minio, keycloak at their compose container IPs;
#   Secret proctira-metrics (metrics bearer token); NodePort Services.
# Usage: kind-up.sh [image ...]   (images are `kind load`ed when given)
# =============================================================================
set -euo pipefail
# shellcheck source=tools/scripts/prod-rehearsal/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

ESO_CHART_VERSION="${ESO_CHART_VERSION:-0.16.2}"
STORE_NAME="${STORE_NAME:-proctira-rehearsal-fake}"
COMPOSE_NET="${PR_PROJECT}_proctira"
command -v kind >/dev/null || pr_die "kind not on PATH"
command -v kubectl >/dev/null || pr_die "kubectl not on PATH"
pr_assert_cluster "$PR_CLUSTER"
pr_assert_port "$PR_KIND_API_PORT"
pr_assert_port "$PR_GATEWAY_PORT"
pr_assert_port "$PR_WEB_PORT"

if ! kind get clusters 2>/dev/null | grep -qx "$PR_CLUSTER"; then
  pr_guard
  cfg="$(mktemp)"
  cat >"$cfg" <<YAML
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
networking:
  apiServerAddress: 127.0.0.1
  apiServerPort: ${PR_KIND_API_PORT}
nodes:
  - role: control-plane
    extraPortMappings:
      - containerPort: ${PR_GATEWAY_NODEPORT}
        hostPort: ${PR_GATEWAY_PORT}
        listenAddress: 127.0.0.1
      - containerPort: ${PR_WEB_NODEPORT}
        hostPort: ${PR_WEB_PORT}
        listenAddress: 127.0.0.1
YAML
  pr_log "creating kind cluster ${PR_CLUSTER} on network ${COMPOSE_NET}"
  # The node is created directly on the compose network: on Docker 25 a
  # `docker network connect` of a second network into the running kind node
  # fails ("cannot program address ... conflicts with existing route"
  # default via the kind bridge), so the node never reaches the datastores.
  KIND_EXPERIMENTAL_DOCKER_NETWORK="$COMPOSE_NET" \
    kind create cluster --name "$PR_CLUSTER" --config "$cfg" --wait 180s
  rm -f "$cfg"
fi
pr_assert_target_container "$PR_NODE"

if ! docker inspect -f '{{json .NetworkSettings.Networks}}' "$PR_NODE" | grep -q "\"${COMPOSE_NET}\""; then
  docker network connect "$COMPOSE_NET" "$PR_NODE"
fi

for img in "$@"; do
  pr_log "kind load ${img}"
  kind load docker-image --name "$PR_CLUSTER" "$img" >/dev/null
done

# --- External Secrets Operator + fake store -----------------------------------
if ! helm --kube-context "kind-${PR_CLUSTER}" status external-secrets -n external-secrets >/dev/null 2>&1; then
  helm repo add external-secrets https://charts.external-secrets.io >/dev/null 2>&1 || true
  helm repo update external-secrets >/dev/null
  helm --kube-context "kind-${PR_CLUSTER}" upgrade --install external-secrets external-secrets/external-secrets \
    --namespace external-secrets --create-namespace --version "$ESO_CHART_VERSION" \
    --set installCRDs=true --wait --timeout 300s
fi
pr_kubectl api-resources --api-group=external-secrets.io -o name >"${REHEARSAL_DIR}/eso-api-resources.txt"
pr_kubectl get crd clustersecretstores.external-secrets.io \
  -o jsonpath='{range .spec.versions[*]}{.name}={.served}{" "}{end}' >"${REHEARSAL_DIR}/eso-served-versions.txt"

SHARED_JSON="$(cat "${SECRETS_DIR}/shared.json")"
STORE_API="external-secrets.io/v1beta1"
grep -q 'v1=true' "${REHEARSAL_DIR}/eso-served-versions.txt" && STORE_API="external-secrets.io/v1"
node -e '
const [api, name, value] = process.argv.slice(1);
process.stdout.write(JSON.stringify({
  apiVersion: api, kind: "ClusterSecretStore", metadata: { name },
  spec: { provider: { fake: { data: [{ key: "proctira/production/shared", value }] } } },
}));' "$STORE_API" "$STORE_NAME" "$SHARED_JSON" | pr_kubectl apply -f - >/dev/null

# --- namespace, datastores, metrics secret, NodePorts --------------------------
pr_kubectl create namespace "$PR_NAMESPACE" --dry-run=client -o yaml | pr_kubectl apply -f - >/dev/null
ip_of() {
  local c="${PR_PROJECT}-$1-1"
  pr_assert_target_container "$c"
  docker inspect -f "{{(index .NetworkSettings.Networks \"${COMPOSE_NET}\").IPAddress}}" "$c"
}
for pair in postgres:5432 redis:6379 rabbitmq:5672 minio:9000 keycloak:8080; do
  name="${pair%%:*}"
  port="${pair##*:}"
  ip="$(ip_of "$name")"
  [[ -n "$ip" ]] || pr_die "no compose IP for ${name}"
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
done
pr_kubectl -n "$PR_NAMESPACE" create secret generic proctira-metrics \
  --from-literal=token="$(openssl rand -hex 24)" --dry-run=client -o yaml | pr_kubectl apply -f - >/dev/null
for pair in api-gateway:3000:${PR_GATEWAY_NODEPORT} web:3001:${PR_WEB_NODEPORT}; do
  IFS=: read -r svc target nodeport <<<"$pair"
  pr_kubectl apply -n "$PR_NAMESPACE" -f - >/dev/null <<YAML
apiVersion: v1
kind: Service
metadata: { name: prodrehearsal-${svc}-nodeport }
spec:
  type: NodePort
  selector: { app.kubernetes.io/name: ${svc}, app.kubernetes.io/instance: proctira-${svc} }
  ports: [{ name: http, port: ${target}, targetPort: http, nodePort: ${nodeport}, protocol: TCP }]
YAML
done

# Subnet for the generated NetworkPolicy values. The kind node sits on the
# compose network (see above), so the datastores and the node share it.
COMPOSE_SUBNET="$(docker network inspect -f '{{(index .IPAM.Config 0).Subnet}}' "$COMPOSE_NET")"
[[ "$COMPOSE_SUBNET" =~ ^[0-9.]+/[0-9]+$ ]] || pr_die "no IPv4 subnet for ${COMPOSE_NET}"
cat >"${REHEARSAL_DIR}/values-rehearsal-network.yaml" <<YAML
# Generated by kind-up.sh: compose + kind node subnet ${COMPOSE_SUBNET}
networkPolicy:
  egressCIDRs:
    - cidr: ${COMPOSE_SUBNET}
      ports:
        - { protocol: TCP, port: 5432 }
        - { protocol: TCP, port: 6379 }
        - { protocol: TCP, port: 5672 }
        - { protocol: TCP, port: 9000 }
        - { protocol: TCP, port: 8080 }
  extraIngress:
    # NodePort traffic arrives from the node (kube-proxy SNAT).
    - from:
        - ipBlock: { cidr: ${COMPOSE_SUBNET} }
YAML
pr_record kind-up "{\"cluster\":\"${PR_CLUSTER}\",\"eso\":\"${ESO_CHART_VERSION}\",\"storeApi\":\"${STORE_API}\",\"composeSubnet\":\"${COMPOSE_SUBNET}\",\"at\":\"$(pr_utc)\"}"

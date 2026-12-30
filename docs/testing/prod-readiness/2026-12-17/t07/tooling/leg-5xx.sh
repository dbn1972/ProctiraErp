#!/usr/bin/env bash
# Leg "5xx spike": the identity provider becomes unreachable for the T7 gateway only.
# The T7 namespace's selector-less `keycloak` Endpoints (a prt1217-t07 object) is pointed
# at a closed port on the T7 redis container; the shared Keycloak container is not touched.
# Traffic: GET /api/v1/students (no token -> 401) 2 rps + POST /api/v1/auth/refresh 1 rps.
# Expected alerts: ServiceErrorRateCritical, ErrorBudgetBurnFast (+ LoginJourneyBurnRateFast).
# Usage: leg-5xx.sh traffic <seconds> | inject | runbook | recover
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
BLACKHOLE_IP="$(awk '$1=="redis"{split($3,a,":"); print a[1]}' "${W2D}/evidence/datastore-endpoints.txt")"
KC_IP="$(awk '$1=="keycloak"{split($3,a,":"); print a[1]}' "${W2D}/evidence/datastore-endpoints.txt")"
set_ep() {
  kt apply -f - <<YAML
apiVersion: v1
kind: Endpoints
metadata: { name: keycloak, namespace: ${NS} }
subsets:
  - addresses: [{ ip: $1 }]
    ports: [{ name: tcp, port: 8080, protocol: TCP }]
YAML
}
case "${1:?traffic|inject|runbook|recover}" in
  traffic)
    secs="${2:?seconds}"
    mark 5xx traffic-start "\"seconds\":${secs}"
    systemd-run --user --unit prt1217-t07-traffic-5xx -p MemoryMax=256M -p CPUQuota=20% \
      node "${L}/tooling/traffic.mjs" "${EV}/traffic-5xx.jsonl" "$secs" \
      'GET:/api/v1/students:2' 'POST:/api/v1/auth/refresh:1:{"refreshToken":"prt1217-t07-not-a-token"}'
    ;;
  inject)
    kt get endpoints keycloak -o json >"${EV}/5xx-endpoints-before.json"
    mark 5xx inject "\"endpoint\":\"${BLACKHOLE_IP}:8080 (closed port)\""
    set_ep "$BLACKHOLE_IP"
    ;;
  runbook)
    # docs/runbooks/alerts/ServiceErrorRateCritical.md (same steps in ErrorBudgetBurnFast.md),
    # NS / PROM_URL / release substituted for the lane. OPERATOR_DATABASE_URL has no
    # provisioned role in the repo; the lane bootstrap URL stands in (counts only).
    q() { curl -sG "$PROM/api/v1/query" --data-urlencode "query=$1" | jq -c '.data.result[] | {metric, value: .value[1]}'; }
    {
      echo "### 1. every route or a few?"
      q 'topk(10, sum by (route, status_code) (rate(http_requests_total{service="api-gateway",status_code=~"5.."}[5m])))'
      q 'sum by (status_code) (rate(http_requests_total{service="api-gateway"}[5m]))'
      echo "### 2. error lines (grep '\"statusCode\":5')"
      kt logs -l app.kubernetes.io/name=api-gateway --since=15m --tail=-1 --prefix | grep '"statusCode":5' | tail -n 5 | cut -c1-600
      echo "### 2b. same window, any line naming the failing route (lane addition to see the error)"
      kt logs -l app.kubernetes.io/name=api-gateway --since=5m --tail=-1 | grep -E '"level":(50|"error")' | tail -n 3 | cut -c1-600
      echo "### 3. readiness"
      kt exec deploy/proctira-api-gateway -- curl -s -w '\nHTTP %{http_code}\n' http://127.0.0.1:3000/health/ready
      echo "### 3b. database (bootstrap URL standing in for OPERATOR_DATABASE_URL)"
      psql "$(sec urls.env BOOTSTRAP_DATABASE_URL | sed 's#@[^/]*/#@127.0.0.1:36600/#')" -Atc "select state, wait_event_type, count(*) from pg_stat_activity where datname = current_database() group by 1, 2 order by 3 desc" 2>&1 | head
      echo "### 4. deploy?"
      helm --kube-context "$CTX" history prt1217-t07-api-gateway -n "$NS" --max 5
      kt rollout history deploy/proctira-api-gateway
    } >"${EV}/5xx-runbook-diagnosis.txt" 2>&1
    mark 5xx runbook-diagnosis
    ;;
  recover)
    # Runbook Mitigation: "Redis or Keycloak down: restore it".
    set_ep "$KC_IP"
    mark 5xx recover "\"endpoint\":\"${KC_IP}:8080\""
    ;;
esac

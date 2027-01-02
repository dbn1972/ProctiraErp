#!/usr/bin/env bash
# Leg "DB down": stop the T7 postgres container (compose project prt1217-t07 only).
# Expected alerts (plan): ReadinessProbeFailing, ServiceErrorRateCritical, ServiceDown.
# Usage: leg-db.sh traffic <seconds> | inject | runbook | recover
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
PG=prt1217-t07-postgres-1
case "${1:?traffic|inject|runbook|recover}" in
  traffic)
    secs="${2:?seconds}"
    mark db traffic-start "\"seconds\":${secs}"
    systemd-run --user --unit prt1217-t07-traffic-db -p MemoryMax=256M -p CPUQuota=20% \
      node "${L}/tooling/traffic.mjs" "${EV}/traffic-db.jsonl" "$secs" \
      'GET:/api/v1/students:2' 'POST:/api/v1/auth/refresh:1:{"refreshToken":"prt1217-t07-not-a-token"}'
    ;;
  inject)
    mark db inject "\"container\":\"${PG}\""
    dk stop "$PG"
    mark db stopped
    ;;
  runbook)
    # docs/runbooks/alerts/ReadinessProbeFailing.md "Diagnosis" (the alert that fired), lane names.
    DEPLOY=proctira-api-gateway
    POD="$(kt get pods -l app.kubernetes.io/name=api-gateway -o jsonpath='{.items[0].metadata.name}')"
    {
      echo "### kubectl -n $NS get deploy $DEPLOY"
      kt get deploy "$DEPLOY"
      echo "### describe deploy | Conditions..Events"
      kt describe deploy "$DEPLOY" | sed -n '/Conditions/,/Events/p'
      echo "### get pods | grep ^$DEPLOY-"
      kt get pods | grep "^$DEPLOY-"
      echo "### describe pod | Readiness / Last State / Reason"
      kt describe pod "$POD" | grep -A3 -E 'Readiness|Last State|Reason'
      echo "### exec curl /health/ready"
      kt exec "$POD" -- curl -s -w '\nHTTP %{http_code}\n' http://127.0.0.1:3000/health/ready
      echo "### events (pods)"
      kt get events --field-selector involvedObject.kind=Pod --sort-by=.lastTimestamp | tail -n 8
      echo "### ServiceDown.md step 1 (targets not up)"
      curl -s "$PROM/api/v1/targets?state=active" | jq -c '.data.activeTargets[] | select(.health!="up") | {job: .labels.job, service: .labels.service, scrapeUrl, lastError}'
    } >"${EV}/db-runbook-diagnosis.txt" 2>&1
    mark db runbook-diagnosis
    ;;
  recover)
    # Runbook Mitigation: "Readiness says the database ... is down: fix the dependency".
    dk start "$PG"
    mark db started
    for ((i = 0; i < 120; i++)); do
      [[ "$(docker inspect -f '{{.State.Health.Status}}' "$PG")" == healthy ]] && break
      sleep 5
    done
    mark db healthy
    kt rollout status deploy/proctira-api-gateway --timeout=600s
    mark db gateway-ready
    ;;
esac

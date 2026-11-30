# ParentPortalJourneyErrorBudgetBurn

| Field       | Value                                                                         |
| ----------- | ----------------------------------------------------------------------------- |
| Severity    | `warning`                                                                     |
| Team        | `engineering`                                                                 |
| Rule        | `infra/observability/alerts/critical_journeys.yml`, group `critical_journeys` |
| Fires after | `10m`                                                                         |

```promql
(
  sum(rate(http_requests_total{service="api-gateway",route=~"/api/v1/parent-portal/.+",status_code=~"5.."}[5m]))
  /
  clamp_min(sum(rate(http_requests_total{service="api-gateway",route=~"/api/v1/parent-portal/.+"}[5m])), 1e-9)
) > 0.02
```

## Meaning

More than 2% of `/api/v1/parent-portal/**` requests at api-gateway returned 5xx
for 10 minutes. The rule selects the parent-portal routes only, not all gateway
traffic.

## Impact

Parents cannot see messages, consents, fees, attendance or report cards for their
children, or cannot pay through the portal.

## Diagnosis

Set these once per shell. Commands only print names, counts and status codes,
never secret values.

```bash
NS=proctira-production            # or proctira-staging
# Compose stack: Prometheus listens on 127.0.0.1:9090. Kubernetes: port-forward
# your Prometheus service to 9090 first.
PROM_URL=http://127.0.0.1:9090
q() { curl -sG "$PROM_URL/api/v1/query" --data-urlencode "query=$1" | jq -c '.data.result[] | {metric, value: .value[1]}'; }
```

1. Which parent-portal routes fail:
   ```bash
   q 'sum by (route, method, status_code) (rate(http_requests_total{service="api-gateway",route=~"/api/v1/parent-portal/.+",status_code=~"5.."}[10m]))'
   ```
2. The log lines:
   ```bash
   kubectl -n "$NS" logs -l app.kubernetes.io/name=api-gateway --since=15m --tail=-1 \
     | grep '"statusCode":5' | grep '/api/v1/parent-portal' | tail -n 50
   ```
3. The parent portal reads the parent-child links and then calls the fees,
   attendance and gradebook stores. A failure on every route points at the link lookup
   or the database; a failure on `/fees/*` only points at fees
   (see [FeesPaymentJourneyBurnRateFast](FeesPaymentJourneyBurnRateFast.md)).
4. Did it start with a deploy?

```bash
# Did this start with a deploy? Compare the alert start time with the last revisions.
helm history proctira-api-gateway -n "$NS" --max 5
kubectl -n "$NS" rollout history deploy/proctira-api-gateway
```

## Mitigation

- Started with a deploy: Roll back the release that introduced the regression with the **Rollback**
  workflow (`.github/workflows/rollback.yml`, inputs `environment`, `services`,
  `revision` or `image_tag`, `dry_run=false`). Break-glass CLI steps are in
  [deploy-rollback.md](../deploy-rollback.md) §3. Prefer Helm over
  `kubectl rollout undo`: the release is Helm-managed, and an undo leaves Helm's
  recorded revision out of step with the cluster.
- Database: see the checks in [ServiceErrorRateCritical](ServiceErrorRateCritical.md).

## Escalation

This is a **warning** alert: Alertmanager posts it to Slack `#proctira-alerts`
(route `severity="warning"`). It does not page. The on-call engineer acknowledges it
in working hours. Raise it to an incident under
[incident-response.md](../incident-response.md) if users report impact or a related
critical alert fires.

## Related

- `FeesPaymentJourneyBurnRateFast`
- `ReportCardsJourneyBurnRateFast`
- `ServiceErrorRateHigh`

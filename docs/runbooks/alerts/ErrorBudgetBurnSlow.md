# ErrorBudgetBurnSlow

| Field       | Value                                                                  |
| ----------- | ---------------------------------------------------------------------- |
| Severity    | `warning`                                                              |
| Team        | `engineering`                                                          |
| Rule        | `infra/observability/alerts/error_rate.yml`, group `error_budget_burn` |
| Fires after | `15m`                                                                  |

```promql
service:http_error_ratio:rate30m > (6 * 0.001)
and
service:http_error_ratio:rate6h > (6 * 0.001)
```

## Meaning

A service's 5xx ratio is above 6 × 0.1% (0.6%) on both the 30-minute and the
6-hour windows, for 15 minutes. The 30-day budget is gone in about five days.

## Impact

A steady trickle of errors, often one broken route or a flaky dependency.
Not an outage, but it will exhaust the monthly budget if left alone.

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

1. Which routes fail (replace the service if it is not the gateway):
   ```bash
   q 'topk(10, sum by (route, method, status_code) (rate(http_requests_total{service="api-gateway",status_code=~"5.."}[5m])))'
   ```
2. The error lines:

```bash
# Kubernetes: 5xx responses the gateway logged in the last 15 minutes ("request failed").
kubectl -n "$NS" logs -l app.kubernetes.io/name=api-gateway --since=15m --tail=-1 --prefix \
  | grep '"statusCode":5' | tail -n 50
# Compose (repository root):
docker compose logs --since 15m api-gateway | grep '"statusCode":5' | tail -n 50
```

3. Readiness and database:

```bash
# Readiness reports the persistence mode and the database probe result.
kubectl -n "$NS" exec deploy/proctira-api-gateway -- \
  curl -s -w '\nHTTP %{http_code}\n' http://127.0.0.1:3000/health/ready
# Compose:
curl -s -w '\nHTTP %{http_code}\n' http://127.0.0.1:3000/health/ready
```

4. Did it start with a deploy?

```bash
# Did this start with a deploy? Compare the alert start time with the last revisions.
helm history proctira-api-gateway -n "$NS" --max 5
kubectl -n "$NS" rollout history deploy/proctira-api-gateway
```

## Mitigation

- Find the route with the most 5xx over 6 hours and fix it like a bug:
  `q 'topk(10, sum by (route, status_code) (increase(http_requests_total{service="api-gateway",status_code=~"5.."}[6h])))'`.
- If a recent deploy started it, roll back. Roll back the release that introduced the regression with the **Rollback**
  workflow (`.github/workflows/rollback.yml`, inputs `environment`, `services`,
  `revision` or `image_tag`, `dry_run=false`). Break-glass CLI steps are in
  [deploy-rollback.md](../deploy-rollback.md) §3. Prefer Helm over
  `kubectl rollout undo`: the release is Helm-managed, and an undo leaves Helm's
  recorded revision out of step with the cluster.

## Escalation

This is a **warning** alert: Alertmanager posts it to Slack `#proctira-alerts`
(route `severity="warning"`). It does not page. The on-call engineer acknowledges it
in working hours. Raise it to an incident under
[incident-response.md](../incident-response.md) if users report impact or a related
critical alert fires.

## Related

- `ErrorBudgetBurnFast`
- `ServiceErrorRateHigh`
- Journey burn alerts (`*JourneyBurnRateSlow`)

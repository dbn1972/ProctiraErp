# ServiceErrorRateHigh

| Field       | Value                                                               |
| ----------- | ------------------------------------------------------------------- |
| Severity    | `warning`                                                           |
| Team        | `engineering`                                                       |
| Rule        | `infra/observability/alerts/availability.yml`, group `availability` |
| Fires after | `5m`                                                                |

```promql
(
  sum by (service) (rate(http_requests_total{status_code=~"5.."}[5m]))
  /
  sum by (service) (rate(http_requests_total[5m]))
) > 0.01
```

## Meaning

More than 1% of the HTTP requests a service answered in the last 5 minutes
were 5xx, for 5 minutes. `service` is the scrape target's service label
(`api-gateway`, `etl`, or a lab service).

## Impact

Some users see errors on some screens. For api-gateway, which hosts every
`/api/v1/*` domain in-process, the failing module can be anything; find it by route.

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

- Started with a deploy: Roll back the release that introduced the regression with the **Rollback**
  workflow (`.github/workflows/rollback.yml`, inputs `environment`, `services`,
  `revision` or `image_tag`, `dry_run=false`). Break-glass CLI steps are in
  [deploy-rollback.md](../deploy-rollback.md) §3. Prefer Helm over
  `kubectl rollout undo`: the release is Helm-managed, and an undo leaves Helm's
  recorded revision out of step with the cluster.
- One module only: check that module's dependency (database tables, queue,
  provider). The journey alerts (`*Journey*`) tell you whether a key journey is hit.
- Database errors in the log (`ECONNREFUSED`, `too many clients`, lock timeouts):
  see the database checks in [ServiceErrorRateCritical](ServiceErrorRateCritical.md).

## Escalation

This is a **warning** alert: Alertmanager posts it to Slack `#proctira-alerts`
(route `severity="warning"`). It does not page. The on-call engineer acknowledges it
in working hours. Raise it to an incident under
[incident-response.md](../incident-response.md) if users report impact or a related
critical alert fires.

## Related

- `ServiceErrorRateCritical`
- `ErrorBudgetBurnFast`
- `ErrorBudgetBurnSlow`
- Dashboard: **ProctiraERP — Service Overview**

# ReportCardsJourneyBurnRateFast

| Field       | Value                                                                   |
| ----------- | ----------------------------------------------------------------------- |
| Severity    | `critical`                                                              |
| Team        | `engineering`                                                           |
| Rule        | `infra/observability/alerts/journeys.yml`, group `journey_report_cards` |
| Fires after | `2m`                                                                    |

```promql
journey:report_cards:error_ratio:rate5m > (14.4 * 0.005)
and journey:report_cards:error_ratio:rate1h > (14.4 * 0.005)
and journey:report_cards:requests:rate1h > (60 / 3600)
```

## Meaning

The report card read journey (`GET /api/v1/report-cards/jobs/**`, `GET /api/v1/gradebook/report-cards[/**]`) is spending its 99.5% 30-day error budget
at more than 14.4 times the sustainable rate, on both the 5-minute and the 1-hour
windows, with at least 60 requests in the last hour. At this rate the whole monthly
budget is gone in about two days. Error = a 5xx response at api-gateway; 4xx does
not count.

## Impact

Teachers, parents and students cannot open or download report cards. Load arrives in bursts right after results are published.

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

1. Which routes and status codes fail:
   ```bash
   q 'sum by (route, method, status_code) (rate(http_requests_total{service="api-gateway",route=~"/api/v1/(report-cards/jobs/.+|gradebook/report-cards(/.+)?)",method="GET",status_code=~"5.."}[15m]))'
   q 'journey:report_cards:error_ratio:rate5m'
   q 'journey:report_cards:error_ratio:rate1h'
   q 'journey:report_cards:error_ratio:rate6h'
   ```
2. The failing requests in the gateway log:

```bash
# Kubernetes: 5xx responses the gateway logged in the last 15 minutes ("request failed").
kubectl -n "$NS" logs -l app.kubernetes.io/name=api-gateway --since=15m --tail=-1 --prefix \
  | grep '"statusCode":5' | tail -n 50
# Compose (repository root):
docker compose logs --since 15m api-gateway | grep '"statusCode":5' | tail -n 50
```

3. Gateway readiness and the database:

```bash
# Readiness reports the persistence mode and the database probe result.
kubectl -n "$NS" exec deploy/proctira-api-gateway -- \
  curl -s -w '\nHTTP %{http_code}\n' http://127.0.0.1:3000/health/ready
# Compose:
curl -s -w '\nHTTP %{http_code}\n' http://127.0.0.1:3000/health/ready
```

```bash
# OPERATOR_DATABASE_URL: the operator read-only role, provisioned outside the
# migrations (README.md, "Operator database access"). Do not paste query text
# that contains literal values into tickets or chat.
psql "$OPERATOR_DATABASE_URL" -c "select state, wait_event_type, count(*) from pg_stat_activity where datname = current_database() group by 1, 2 order by 3 desc"
psql "$OPERATOR_DATABASE_URL" -c "select pid, now() - query_start as age, wait_event_type, left(query, 60) as query from pg_stat_activity where state <> 'idle' and datname = current_database() order by age desc limit 10"
```

4. Journey dependencies:

- **Postgres.** Report-card jobs and their generated output are read from
  Postgres (db/sql/024 report-card job store).
- **Generation.** Report cards are generated asynchronously by the report-card
  queue consumer. A `404` on download is not a 5xx, but a generation backlog shows
  up as `QueueLagHigh` on `tenant.*.report-card.generate`.

5. Did it start with a deploy?

```bash
# Did this start with a deploy? Compare the alert start time with the last revisions.
helm history proctira-api-gateway -n "$NS" --max 5
kubectl -n "$NS" rollout history deploy/proctira-api-gateway
```

## Mitigation

- Started with a deploy: roll back first, investigate after. Roll back the release that introduced the regression with the **Rollback**
  workflow (`.github/workflows/rollback.yml`, inputs `environment`, `services`,
  `revision` or `image_tag`, `dry_run=false`). Break-glass CLI steps are in
  [deploy-rollback.md](../deploy-rollback.md) §3. Prefer Helm over
  `kubectl rollout undo`: the release is Helm-managed, and an undo leaves Helm's
  recorded revision out of step with the cluster.
- Burst after publication: check `kubectl -n "$NS" get hpa`; if the gateway is
  at its maximum replicas and CPU-bound, raise `autoscaling.maxReplicas` in
  `infrastructure/helm/proctira-service/values-production.yaml` through a deploy.
- Download errors only (`/download` routes): check the blob store reads in the
  gateway log and the database activity check.
- After mitigation, watch `journey:report_cards:error_ratio:rate5m` return below the
  threshold; the alert resolves on its own.

## Escalation

This is a **critical** alert: Alertmanager pages the on-call engineer through
PagerDuty (`alertmanager.yml.tpl`, route `severity="critical"`). Declare an incident
and follow [incident-response.md](../incident-response.md) for the severity level,
the incident commander and status updates. If it is not mitigated within 30 minutes,
escalate to the next level in the on-call rotation.

## Related

- `ReportCardsJourneyBurnRateSlow`
- `ReportCardsJourneyLatencyHigh`
- `ServiceErrorRateHigh`, `ErrorBudgetBurnFast`
- [SLI_SLO_CATALOG.md](../../observability/SLI_SLO_CATALOG.md)
- Dashboard: Grafana **ProctiraERP — Journeys** (`proctira-journeys`)

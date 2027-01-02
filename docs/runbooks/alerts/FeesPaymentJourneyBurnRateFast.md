# FeesPaymentJourneyBurnRateFast

| Field       | Value                                                                   |
| ----------- | ----------------------------------------------------------------------- |
| Severity    | `critical`                                                              |
| Team        | `engineering`                                                           |
| Rule        | `infra/observability/alerts/journeys.yml`, group `journey_fees_payment` |
| Fires after | `2m`                                                                    |

```promql
journey:fees_payment:error_ratio:rate5m > (14.4 * 0.001)
and journey:fees_payment:error_ratio:rate1h > (14.4 * 0.001)
and journey:fees_payment:requests:rate1h > (60 / 3600)
```

## Meaning

The fees payment journey (`POST /api/v1/fees/payments`, `POST /api/v1/fees/invoices/:id/pay`, `POST /api/v1/parent-portal/fees/invoices/:id/pay`) is spending its 99.9% 30-day error budget
at more than 14.4 times the sustainable rate, on both the 5-minute and the 1-hour
windows, with at least 60 requests in the last hour. At this rate the whole monthly
budget is gone in about two days. Error = a 5xx response at api-gateway; 4xx does
not count.

## Impact

Parents cannot pay fees online and the fee counter cannot record payments. A failed payment that the provider did capture leaves a reconciliation item, so failures here are money, not only availability.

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
   q 'sum by (route, method, status_code) (rate(http_requests_total{service="api-gateway",route=~"/api/v1/(fees/payments|fees/invoices/:id/pay|parent-portal/fees/invoices/:id/pay)",method="POST",status_code=~"5.."}[15m]))'
   q 'journey:fees_payment:error_ratio:rate5m'
   q 'journey:fees_payment:error_ratio:rate1h'
   q 'journey:fees_payment:error_ratio:rate6h'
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

- **Postgres.** The payment, ledger and receipt writes run in one transaction
  (see the database activity check).
- **Payment adapter.** Until the Razorpay keys are configured (owner input) the
  adapter is the sandbox; with live keys, check the provider status page and the
  gateway log for provider errors.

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
- Do **not** ask parents to retry repeatedly until you know whether the
  provider captured the failed attempts. Check the fees reconciliation screen
  (`/api/v1/fees/reconciliation/batches`) and the provider dashboard first.
- Database lock waits or connection exhaustion: see the database activity check
  and find the transaction holding locks on the fees tables.
- Provider outage: post a status update telling parents to pay later; do not
  switch providers without the owner.
- After mitigation, watch `journey:fees_payment:error_ratio:rate5m` return below the
  threshold; the alert resolves on its own.

## Escalation

This is a **critical** alert: Alertmanager pages the on-call engineer through
PagerDuty (`alertmanager.yml.tpl`, route `severity="critical"`). Declare an incident
and follow [incident-response.md](../incident-response.md) for the severity level,
the incident commander and status updates. If it is not mitigated within 30 minutes,
escalate to the next level in the on-call rotation.

## Related

- `FeesPaymentJourneyBurnRateSlow`
- `FeesPaymentJourneyLatencyHigh`
- `ServiceErrorRateHigh`, `ErrorBudgetBurnFast`
- [SLI_SLO_CATALOG.md](../../observability/SLI_SLO_CATALOG.md)
- Dashboard: Grafana **ProctiraERP — Journeys** (`proctira-journeys`)

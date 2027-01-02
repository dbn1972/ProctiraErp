# ErrorBudgetBurnFast

| Field       | Value                                                                  |
| ----------- | ---------------------------------------------------------------------- |
| Severity    | `critical`                                                             |
| Team        | `engineering`                                                          |
| Rule        | `infra/observability/alerts/error_rate.yml`, group `error_budget_burn` |
| Fires after | `2m`                                                                   |

```promql
service:http_error_ratio:rate5m > (14.4 * 0.001)
and
service:http_error_ratio:rate1h > (14.4 * 0.001)
```

## Meaning

A service's 5xx ratio is above 14.4 × 0.1% (1.44%) on both the 5-minute and the
1-hour windows (recording rules `service:http_error_ratio:rate5m` and `:rate1h`),
for 2 minutes. Against a 99.9% service SLO the 30-day budget is gone in about two
days.

## Impact

Sustained, user-visible errors across the service. Check the journey alerts to
see which key journeys are affected.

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

1. Is it every route or a few?
   ```bash
   q 'topk(10, sum by (route, status_code) (rate(http_requests_total{service="api-gateway",status_code=~"5.."}[5m])))'
   q 'sum by (status_code) (rate(http_requests_total{service="api-gateway"}[5m]))'
   ```
2. The error lines:

```bash
# Kubernetes: 5xx responses the gateway logged in the last 15 minutes ("request failed":
# route and status only).
kubectl -n "$NS" logs -l app.kubernetes.io/name=api-gateway --since=15m --tail=-1 --prefix \
  | grep '"statusCode":5' | tail -n 50
# The cause: "Request error" lines carry err.message (for example
# "fetch failed: connect ECONNREFUSED <host>:<port>"). Most frequent first.
kubectl -n "$NS" logs -l app.kubernetes.io/name=api-gateway --since=15m --tail=-1 \
  | grep '"msg":"Request error"' | grep -oE '"message":"[^"]*"' | sort | uniq -c | sort -rn | head
# Compose (repository root):
docker compose logs --since 15m api-gateway | grep '"statusCode":5' | tail -n 50
docker compose logs --since 15m api-gateway | grep '"msg":"Request error"' \
  | grep -oE '"message":"[^"]*"' | sort | uniq -c | sort -rn | head
```

3. Readiness, then the database:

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

Keycloak (login, refresh and token exchange call the issuer in `KEYCLOAK_ISSUER`;
`ECONNREFUSED` or a timeout to it in the cause lines above points here):

```bash
kubectl -n "$NS" exec deploy/proctira-api-gateway -- sh -c \
  'curl -s -o /dev/null -w "issuer HTTP %{http_code}\n" "$KEYCLOAK_ISSUER/.well-known/openid-configuration"'
```

`issuer HTTP 200` is healthy; `000` means the gateway cannot reach Keycloak. 4. Did it start with a deploy?

```bash
# Did this start with a deploy? Compare the alert start time with the last revisions.
helm history proctira-api-gateway -n "$NS" --max 5
kubectl -n "$NS" rollout history deploy/proctira-api-gateway
```

## Mitigation

- Started with a deploy: roll back now. Roll back the release that introduced the regression with the **Rollback**
  workflow (`.github/workflows/rollback.yml`, inputs `environment`, `services`,
  `revision` or `image_tag`, `dry_run=false`). Break-glass CLI steps are in
  [deploy-rollback.md](../deploy-rollback.md) §3. Prefer Helm over
  `kubectl rollout undo`: the release is Helm-managed, and an undo leaves Helm's
  recorded revision out of step with the cluster.
- Database unreachable or out of connections: restore the database (RDS console or
  the `postgres` compose service); if connections are exhausted, find the client
  holding them in `pg_stat_activity` before restarting the gateway.
- Redis or Keycloak down: restore it; login and rate limiting depend on them.
- Restart only as a last resort, and one replica at a time:
  `kubectl -n "$NS" rollout restart deploy/proctira-api-gateway`.

## Escalation

This is a **critical** alert: Alertmanager pages the on-call engineer through
PagerDuty (`alertmanager.yml.tpl`, route `severity="critical"`). Declare an incident
and follow [incident-response.md](../incident-response.md) for the severity level,
the incident commander and status updates. If it is not mitigated within 30 minutes,
escalate to the next level in the on-call rotation.

## Related

- `ErrorBudgetBurnSlow`
- `ServiceErrorRateCritical`
- Journey burn alerts (`*JourneyBurnRateFast`)
- Dashboard: **ProctiraERP — SLO Tracking**

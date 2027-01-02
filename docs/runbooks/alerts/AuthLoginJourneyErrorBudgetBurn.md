# AuthLoginJourneyErrorBudgetBurn

| Field       | Value                                                                         |
| ----------- | ----------------------------------------------------------------------------- |
| Severity    | `warning`                                                                     |
| Team        | `engineering`                                                                 |
| Rule        | `infra/observability/alerts/critical_journeys.yml`, group `critical_journeys` |
| Fires after | `5m`                                                                          |

```promql
(
  sum(rate(http_requests_total{service="api-gateway",route=~"/api/v1/auth/(login|callback|password|password/mfa|ticket|refresh)",status_code=~"5.."}[5m]))
  /
  clamp_min(sum(rate(http_requests_total{service="api-gateway",route=~"/api/v1/auth/(login|callback|password|password/mfa|ticket|refresh)"}[5m])), 1e-9)
) > 0.01
```

## Meaning

More than 1% of the login routes (`/api/v1/auth/{login,callback,password,password/mfa,ticket,refresh}`)
returned 5xx at api-gateway for 5 minutes. It is the simple threshold alert that
predates the SLO burn alerts and fires earlier than
[LoginJourneyBurnRateFast](LoginJourneyBurnRateFast.md).

## Impact

Users cannot sign in or their sessions cannot refresh. Every other journey depends on this one; staff who cannot sign in during the first period cannot mark attendance.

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
   q 'sum by (route, method, status_code) (rate(http_requests_total{service="api-gateway",route=~"/api/v1/auth/(login|callback|password|password/mfa|ticket|refresh)",status_code=~"5.."}[15m]))'
   q 'journey:login:error_ratio:rate5m'
   q 'journey:login:error_ratio:rate1h'
   q 'journey:login:error_ratio:rate6h'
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

- **Keycloak.** The gateway exchanges the password or authorisation code with
  the issuer in `KEYCLOAK_ISSUER`:
  ```bash
  kubectl -n "$NS" exec deploy/proctira-api-gateway -- sh -c \
    'curl -s -o /dev/null -w "issuer HTTP %{http_code}\n" "$KEYCLOAK_ISSUER/.well-known/openid-configuration"'
  ```
- **Redis.** One-time login tickets, MFA completion tickets and the password
  failure budget live in Redis (PRC-M500, PRC-H043). Check `REDIS_URL` reachability
  and the Redis pod or ElastiCache status.
- **Postgres.** The identity store and tenant directory (see the readiness check).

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
- Keycloak down or slow: fix Keycloak first. The gateway cannot sign anyone in
  without it.
- Redis down: restore Redis. Login tickets cannot be redeemed on another replica
  without it.
- One route only (for example `/api/v1/auth/refresh`): read that route's error
  lines in the gateway log; a recent deploy that changed `packages/backend/auth` is
  the usual cause.
- After mitigation, watch `journey:login:error_ratio:rate5m` return below the
  threshold; the alert resolves on its own.

## Escalation

This is a **warning** alert: Alertmanager posts it to Slack `#proctira-alerts`
(route `severity="warning"`). It does not page. The on-call engineer acknowledges it
in working hours. Raise it to an incident under
[incident-response.md](../incident-response.md) if users report impact or a related
critical alert fires.

## Related

- `LoginJourneyBurnRateFast`
- `LoginJourneyBurnRateSlow`
- `AuthAuditWriteFailing`

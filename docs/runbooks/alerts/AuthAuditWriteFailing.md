# AuthAuditWriteFailing

| Field       | Value                                                                  |
| ----------- | ---------------------------------------------------------------------- |
| Severity    | `warning`                                                              |
| Team        | `security`                                                             |
| Rule        | `infra/observability/alerts/critical_journeys.yml`, group `auth_audit` |
| Fires after | `5m`                                                                   |

```promql
sum(increase(auth_audit_events_total{outcome="failed"}[15m])) > 0
or
count(auth_audit_events_total{outcome="failed"} > 0 unless auth_audit_events_total{outcome="failed"} offset 15m) > 0
```

## Meaning

api-gateway counted auth audit events with `outcome="failed"`
(`auth_audit_events_total`) in the last 15 minutes. Each sign-in, refresh or logout
is audited after the response is sent; `failed` means the audit sink was missing or
the write threw. `stored` and `log_only` (no tenant audit chain, for example a
platform-scope event) are normal. The alert also fires once when a pod reports its
first-ever failure, because Prometheus cannot see the first increment of a new
series. A new series that is still at 0 (a counter initialised on pod start)
does not fire it.

## Impact

Sign-in keeps working (the audit write never blocks login), but those events
are only in the gateway log, not in the tamper-evident audit table
(`audit_log_entries`). The security audit trail has a gap for the alert window.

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

1. How many and where:
   ```bash
   q 'sum by (pod) (increase(auth_audit_events_total{outcome="failed"}[15m]))'
   q 'sum by (outcome) (increase(auth_audit_events_total[1h]))'
   ```
2. The cause is in the log line next to each failure:
   ```bash
   kubectl -n "$NS" logs -l app.kubernetes.io/name=api-gateway --since=30m --tail=-1 --prefix \
     | grep -E 'auth audit (write failed|sink missing) \(PRC-M501\)' | tail -n 20
   # Compose:
   docker compose logs --since 30m api-gateway | grep -E 'auth audit (write failed|sink missing)'
   ```
   - `sink missing`: the gateway started without the audit service (no
     `DATABASE_URL`, or the audit plugin failed to register). Check the boot log.
   - `write failed` with a database error: see the readiness and database checks:

```bash
# Readiness reports the persistence mode and the database probe result.
kubectl -n "$NS" exec deploy/proctira-api-gateway -- \
  curl -s -w '\nHTTP %{http_code}\n' http://127.0.0.1:3000/health/ready
# Compose:
curl -s -w '\nHTTP %{http_code}\n' http://127.0.0.1:3000/health/ready
```

## Mitigation

- Restore the database or fix the audit service configuration; new events are
  stored again as soon as writes succeed.
- For the gap: export the gateway log lines for the alert window (they carry the
  action and request id, and are PII-redacted) and attach them to the incident
  record so the trail can be reconstructed. Do not back-fill `audit_log_entries` by
  hand; the hash chain would no longer verify.
- The alert resolves 15 minutes after the last failure.

## Escalation

This is a **warning** alert: Alertmanager posts it to Slack `#proctira-alerts`
(route `severity="warning"`). It does not page. The on-call engineer acknowledges it
in working hours. Raise it to an incident under
[incident-response.md](../incident-response.md) if users report impact or a related
critical alert fires.

## Related

- `AuthLoginJourneyErrorBudgetBurn`
- `docs/runbooks/audit.md`
- #805 S-N2 (`apps/api-gateway/src/auth-audit.ts`)

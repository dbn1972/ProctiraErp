# ServiceDown

| Field       | Value                                                               |
| ----------- | ------------------------------------------------------------------- |
| Severity    | `critical`                                                          |
| Team        | `ops`                                                               |
| Rule        | `infra/observability/alerts/availability.yml`, group `availability` |
| Fires after | `2m`                                                                |

```promql
up{job!~"prometheus"} == 0
```

## Meaning

Prometheus has failed to scrape a target (`up == 0`) for 2 minutes. The
alert carries the target's `job`, `instance` and `service` labels. The `prometheus`
job is excluded.

## Impact

That process is down, deadlocked or unreachable. For api-gateway every API is
affected; for `etl` pipelines stop running.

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

1. The scrape error:
   ```bash
   curl -s "$PROM_URL/api/v1/targets?state=active" \
     | jq -c '.data.activeTargets[] | select(.health!="up") | {job: .labels.job, service: .labels.service, scrapeUrl, lastError}'
   ```
2. The process (replace `api-gateway` with the alert's `service`):
   ```bash
   kubectl -n "$NS" get pods -l app.kubernetes.io/name=api-gateway
   kubectl -n "$NS" describe pod <pod> | sed -n '/State:/,/Ready:/p'
   kubectl -n "$NS" logs <pod> --previous --tail=100   # last crash
   # Compose:
   docker compose ps
   docker compose logs --tail 200 api-gateway
   ```
3. Common boot refusals in the log: missing `CORS_ORIGINS` or
   `TRUSTED_PROXY_CIDRS` (PRC-M524), `MFA_EXPOSE_OTP=true` in production (G-731), no
   durable store in production (W1-SEC-12, PRC-H052). `OOMKilled` as the last state
   means [ProcessMemoryHigh](ProcessMemoryHigh.md).
4. Lab services (`student`, `assessment`, `examination`, `report`) are only scraped
   when `PROMETHEUS_EXTRA_SCRAPE_DIR=./scrape-lab` is set; if they fire outside the
   lab stack, that variable is set by mistake.

## Mitigation

- Configuration refusal after a deploy: roll back. Roll back the release that introduced the regression with the **Rollback**
  workflow (`.github/workflows/rollback.yml`, inputs `environment`, `services`,
  `revision` or `image_tag`, `dry_run=false`). Break-glass CLI steps are in
  [deploy-rollback.md](../deploy-rollback.md) §3. Prefer Helm over
  `kubectl rollout undo`: the release is Helm-managed, and an undo leaves Helm's
  recorded revision out of step with the cluster.
- Crash loop on a dependency: restore the dependency; the pod recovers on its next
  restart.
- Hung process (running but not answering): `kubectl -n "$NS" delete pod <pod>`; the
  Deployment replaces it. Capture `kubectl logs` first.

## Escalation

This is a **critical** alert: Alertmanager pages the on-call engineer through
PagerDuty (`alertmanager.yml.tpl`, route `severity="critical"`). Declare an incident
and follow [incident-response.md](../incident-response.md) for the severity level,
the incident commander and status updates. If it is not mitigated within 30 minutes,
escalate to the next level in the on-call rotation.

## Related

- `GatewayScrapeAbsent`
- `ReadinessProbeFailing`
- `ProcessMemoryHigh`

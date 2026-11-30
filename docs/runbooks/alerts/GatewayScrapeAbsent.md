# GatewayScrapeAbsent

| Field       | Value                                                               |
| ----------- | ------------------------------------------------------------------- |
| Severity    | `critical`                                                          |
| Team        | `ops`                                                               |
| Rule        | `infra/observability/alerts/availability.yml`, group `availability` |
| Fires after | `5m`                                                                |

```promql
absent(up{service="api-gateway"} == 1)
```

## Meaning

For 5 minutes no scrape job (the static `api-gateway` job or Kubernetes pod
discovery) has reported a successful `up{service="api-gateway"}` sample. Either
every gateway replica is down, or Prometheus is not discovering or not authorised to
scrape them.

## Impact

If the gateway is really down, every user-facing API is down. If it is a
discovery or authorisation problem, the platform may be fine but **every
gateway-based alert, including all journey alerts, is blind**.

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

1. What Prometheus sees:
   ```bash
   q 'up{service="api-gateway"}'
   curl -s "$PROM_URL/api/v1/targets?state=active" \
     | jq -c '.data.activeTargets[] | select(.labels.service=="api-gateway") | {scrapeUrl, health, lastError}'
   ```
   - No targets at all: discovery. Check the pod annotations
     (`prometheus.io/scrape|port|path`, set by the chart) and that the namespace is in
     the `kubernetes-pods` job's namespace list in `infra/observability/prometheus.yml`.
   - `lastError` mentions 401 or 403: the bearer token Prometheus reads from
     `/etc/prometheus/secrets/proctira-metrics/token` does not match the gateway's
     `METRICS_BEARER_TOKEN` (both come from the `proctira-metrics` Secret), or the
     NetworkPolicy does not allow the Prometheus namespace.
   - Connection refused or timeout: the gateway is not serving.
2. Are the pods there and ready?
   ```bash
   kubectl -n "$NS" get deploy proctira-api-gateway
   kubectl -n "$NS" get pods -l app.kubernetes.io/name=api-gateway -o wide
   kubectl -n "$NS" get events --sort-by=.lastTimestamp | tail -n 20
   # Compose:
   docker compose ps api-gateway
   ```
3. From outside: request `/health` on the public API hostname (owner input) to tell
   a monitoring fault from an outage.

## Mitigation

- Gateway down: follow [ServiceDown](ServiceDown.md) and roll back if a deploy
  caused it. Roll back the release that introduced the regression with the **Rollback**
  workflow (`.github/workflows/rollback.yml`, inputs `environment`, `services`,
  `revision` or `image_tag`, `dry_run=false`). Break-glass CLI steps are in
  [deploy-rollback.md](../deploy-rollback.md) §3. Prefer Helm over
  `kubectl rollout undo`: the release is Helm-managed, and an undo leaves Helm's
  recorded revision out of step with the cluster.
- Token mismatch: re-sync the `proctira-metrics` Secret into the Prometheus
  namespace from the same secret-manager entry; never paste the value into a
  ConfigMap or annotation.
- Discovery: fix the annotation or namespace list; Prometheus picks it up on its next
  service-discovery refresh.

## Escalation

This is a **critical** alert: Alertmanager pages the on-call engineer through
PagerDuty (`alertmanager.yml.tpl`, route `severity="critical"`). Declare an incident
and follow [incident-response.md](../incident-response.md) for the severity level,
the incident commander and status updates. If it is not mitigated within 30 minutes,
escalate to the next level in the on-call rotation.

## Related

- `ServiceDown`
- `ReadinessProbeFailing`
- `QueueMetricsAbsent`

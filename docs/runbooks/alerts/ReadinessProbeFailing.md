# ReadinessProbeFailing

| Field       | Value                                                               |
| ----------- | ------------------------------------------------------------------- |
| Severity    | `warning`                                                           |
| Team        | `ops`                                                               |
| Rule        | `infra/observability/alerts/availability.yml`, group `availability` |
| Fires after | `10m`                                                               |

```promql
(
  max by (exported_namespace, deployment) (kube_deployment_status_replicas_available{deployment=~"proctira-.*"})
  /
  max by (exported_namespace, deployment) (kube_deployment_spec_replicas{deployment=~"proctira-.*"} > 0)
) < 1
```

## Meaning

A `proctira-*` Deployment has had fewer available replicas than desired for 10
minutes (`kube_deployment_status_replicas_available / kube_deployment_spec_replicas < 1`,
from kube-state-metrics). Pods are failing their readiness probe, crash-looping, or
cannot be scheduled. Deployments scaled to zero are ignored.

## Impact

Capacity is reduced and a rolling update may be stuck. If all replicas go
unready, `ServiceDown` or `GatewayScrapeAbsent` follows. With fewer replicas than the
PodDisruptionBudget allows, node drains block.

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

```bash
DEPLOY=<deployment from the alert>
NS=<exported_namespace from the alert>
kubectl -n "$NS" get deploy "$DEPLOY"
kubectl -n "$NS" describe deploy "$DEPLOY" | sed -n '/Conditions/,/Events/p'
kubectl -n "$NS" get pods | grep "^$DEPLOY-"
kubectl -n "$NS" describe pod <unready-pod> | grep -A3 -E 'Readiness|Last State|Reason'
```

Ask the pod why it is not ready (Fastify services answer `/health/ready` on port 3000;
the Next.js apps answer their `/api/...` readiness path from the chart):

```bash
kubectl -n "$NS" exec <unready-pod> -- curl -s -w '\nHTTP %{http_code}\n' http://127.0.0.1:3000/health/ready
```

Pending pods: `kubectl -n "$NS" get events --field-selector involvedObject.kind=Pod --sort-by=.lastTimestamp | tail -n 20`
(insufficient CPU or memory, image pull errors, missing Secret).

## Mitigation

- Readiness says the database or another dependency is down: fix the
  dependency; the pods become ready by themselves.
- Stuck rollout of a new version: roll back. Roll back the release that introduced the regression with the **Rollback**
  workflow (`.github/workflows/rollback.yml`, inputs `environment`, `services`,
  `revision` or `image_tag`, `dry_run=false`). Break-glass CLI steps are in
  [deploy-rollback.md](../deploy-rollback.md) §3. Prefer Helm over
  `kubectl rollout undo`: the release is Helm-managed, and an undo leaves Helm's
  recorded revision out of step with the cluster.
- Unschedulable: add node capacity or lower the requested resources in the
  environment values file through a reviewed change.

## Escalation

This is a **warning** alert: Alertmanager posts it to Slack `#proctira-alerts`
(route `severity="warning"`). It does not page. The on-call engineer acknowledges it
in working hours. Raise it to an incident under
[incident-response.md](../incident-response.md) if users report impact or a related
critical alert fires.

## Related

- `ServiceDown`
- `GatewayScrapeAbsent`
- [deploy-rollback.md](../deploy-rollback.md)

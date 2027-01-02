# DeploymentUnavailable

| Field       | Value                                                               |
| ----------- | ------------------------------------------------------------------- |
| Severity    | `critical`                                                          |
| Team        | `ops`                                                               |
| Rule        | `infra/observability/alerts/availability.yml`, group `availability` |
| Fires after | `2m`                                                                |

```promql
(
  max by (exported_namespace, deployment) (kube_deployment_status_replicas_available{deployment=~"proctira-.*"}) == 0
)
and on (exported_namespace, deployment)
(
  max by (exported_namespace, deployment) (kube_deployment_spec_replicas{deployment=~"proctira-.*"}) > 0
)
```

## Meaning

A `proctira-*` Deployment that should run at least one replica has had **no**
available replica for 2 minutes (kube-state-metrics). Every pod is failing its
readiness probe, crash-looping or not scheduled. The Service behind it has no ready
endpoint.

The pods can still be alive and scraped (`up == 1`), so `ServiceDown` does not fire,
and requests stop at the ingress, so the gateway's 5xx-ratio alerts see no traffic.
The most common cause is a shared dependency that every replica checks in its
readiness probe: with the database down, each gateway replica answers
`/health/ready` with 503 (`"database":"down"`), whatever the replica count.

## Impact

Full outage of that Deployment. For `proctira-api-gateway` every client request
fails: the ingress answers 503 and NodePort or in-cluster clients time out. For a
worker (`proctira-platform-etl-worker`) its jobs stop. `EndpointProbeFailing` usually
fires for the same host.

## Diagnosis

Set these once per shell. Commands only print names, counts and status codes,
never secret values.

```bash
DEPLOY=<deployment from the alert>
NS=<exported_namespace from the alert>
```

1. What the Deployment and its pods report:

   ```bash
   kubectl -n "$NS" get deploy "$DEPLOY"
   kubectl -n "$NS" get pods -o wide | grep "^$DEPLOY-"
   kubectl -n "$NS" get events --sort-by=.lastTimestamp | grep "$DEPLOY" | tail -n 20
   ```

   `Readiness probe failed: HTTP probe failed with statuscode: 503` means the pods
   run and report a dependency as down (step 2). `CrashLoopBackOff`, `OOMKilled`,
   `ImagePullBackOff` or `FailedScheduling` mean the pods do not run (step 3).

2. Ask a pod which dependency is down (Fastify services answer `/health/ready` on
   port 3000; the Next.js apps answer `/api/ready`):

   ```bash
   POD=$(kubectl -n "$NS" get pods -o name | grep "/$DEPLOY-" | head -n 1)
   kubectl -n "$NS" exec "$POD" -- curl -s -w '\nHTTP %{http_code}\n' http://127.0.0.1:3000/health/ready
   ```

   The body names each dependency, for example
   `{"status":"down","dependencies":{"database":"down","redis":"up"}}`.

3. Pods not running:

   ```bash
   kubectl -n "$NS" describe pod "${POD#pod/}" | grep -A5 -E 'Last State|Reason|Events'
   kubectl -n "$NS" logs "$POD" --previous --tail=50
   ```

4. Did it start with a deploy?

   ```bash
   # Release: proctira-<service> for the thin chart, proctira-platform for the workers.
   helm history <release> -n "$NS" --max 5
   kubectl -n "$NS" rollout history deploy/"$DEPLOY"
   ```

## Mitigation

- Database down (`"database":"down"`): restore the database first (RDS console, or the
  `postgres` compose service). Check reachability from the cluster and the connection
  limit. The pods become ready by themselves within one readiness period (10 s) once
  it answers; no restart is needed.
- Redis down: restore Redis; the pods recover the same way.
- Started with a deploy: roll back with the **Rollback** workflow
  (`.github/workflows/rollback.yml`, inputs `environment`, `services`, `revision` or
  `image_tag`, `dry_run=false`). Break-glass CLI steps are in
  [deploy-rollback.md](../deploy-rollback.md) §3.
- Crash loop or OOM: read the previous container log, then roll back or raise the
  memory limit through a reviewed values change.
- Unschedulable: add node capacity.

The alert resolves when at least one replica is available again.

## Escalation

This is a **critical** alert: Alertmanager pages the on-call engineer through
PagerDuty (`alertmanager.yml.tpl`, route `severity="critical"`). Declare an incident
and follow [incident-response.md](../incident-response.md) for the severity level,
the incident commander and status updates. If it is not mitigated within 30 minutes,
escalate to the next level in the on-call rotation.

## Related

- `ReadinessProbeFailing` (some, not all, replicas unavailable)
- `EndpointProbeFailing`
- `ServiceDown`
- [deploy-rollback.md](../deploy-rollback.md)

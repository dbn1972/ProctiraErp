# DrCronJobFailed

| Field       | Value                                                               |
| ----------- | ------------------------------------------------------------------- |
| Severity    | `critical`                                                          |
| Team        | `ops`                                                               |
| Rule        | `infra/observability/alerts/availability.yml`, group `availability` |
| Fires after | `0m`                                                                |

```promql
kube_job_failed{job_name=~"proctira-.*(pg-backup|phi-retention).*"} == 1
```

## Meaning

A disaster-recovery Job created by the `proctira-platform-pg-backup` or
`proctira-platform-phi-retention` CronJob reported a failed condition
(`kube_job_failed` from kube-state-metrics). The alert's `job_name` is the Job.

## Impact

- **pg-backup failed:** no new logical backup. The recovery point grows by one
  day per missed run (schedule `0 2 * * *` UTC, `docs/BACKUP_RESTORE.md`).
- **phi-retention failed:** health records past their retention period were not
  purged. That is a privacy-compliance gap, not an outage.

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
JOB=<job_name from the alert>
# Job conditions (`kubectl describe job` has no Conditions section on current kubectl).
kubectl -n "$NS" get job "$JOB" \
  -o jsonpath='{range .status.conditions[*]}{.type}={.status} {.reason}{"\n"}{end}'
kubectl -n "$NS" describe job "$JOB" | sed -n '/Pods Statuses/,$p'
kubectl -n "$NS" logs "job/$JOB" --tail=200
kubectl -n "$NS" get cronjob proctira-platform-pg-backup proctira-platform-phi-retention \
  -o custom-columns=NAME:.metadata.name,LAST_SUCCESS:.status.lastSuccessfulTime,LAST_RUN:.status.lastScheduleTime
```

- `pg-backup.sh` exits `2` when the database role cannot run a consistent dump
  (`docs/BACKUP_RESTORE.md`, "pg-backup.sh exits 2"); the log says which privilege is
  missing.
- Offsite upload errors mean the bucket or credentials in the platform Secret
  (`PLATFORM_EXISTING_SECRET`) are wrong or missing.
- No log at all: the pod never started; check `kubectl -n "$NS" get events` for image
  pull or Secret mount errors.

## Mitigation

1. Fix the cause (role privilege, Secret key, bucket permission).
2. Run the job again by hand:
   ```bash
   kubectl -n "$NS" create job --from=cronjob/proctira-platform-pg-backup \
     "proctira-platform-pg-backup-manual-$(date +%s)"
   ```
   (use `proctira-platform-phi-retention` for the retention job).
3. When the manual run succeeds, delete the failed Job so the alert resolves:
   `kubectl -n "$NS" delete job "$JOB"`. `kube_job_failed` stays 1 for as long as the
   failed Job object exists.
4. If backups have failed for more than one day, tell the incident commander: the
   recovery point objective in `docs/BACKUP_RESTORE.md` §2 is no longer met.

## Escalation

This is a **critical** alert: Alertmanager pages the on-call engineer through
PagerDuty (`alertmanager.yml.tpl`, route `severity="critical"`). Declare an incident
and follow [incident-response.md](../incident-response.md) for the severity level,
the incident commander and status updates. If it is not mitigated within 30 minutes,
escalate to the next level in the on-call rotation.

## Related

- `docs/BACKUP_RESTORE.md`
- `.github/workflows/restore-drill.yml`

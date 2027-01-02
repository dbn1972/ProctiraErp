# T7 defects (RUN, 2026-12-29, base 18d5c55a9)

| Id        | Severity | Summary                                                                                                                        | Evidence                                                      | Lenses |
| --------- | -------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- | ------ |
| PRT-T07-1 | High     | DB down is a full API outage with no critical alert. Only the warning ReadinessProbeFailing fires, after 11 min                | `evidence/db-*`, `traffic-db.jsonl`, `poll.jsonl` 22:26-22:42 | infra  |
| PRT-T07-2 | High     | No certificate-expiry alert and no TLS/endpoint probe. An expired ingress certificate broke every client with no alert         | `evidence/cert-*`                                             | infra  |
| PRT-T07-3 | Medium   | The RabbitMQ adapter ignores a broker consumer cancel, so the consumer is lost with no log line and no reconnect               | `evidence/queue-*`, timeline `leg=queue`                      | none   |
| PRT-T07-4 | Medium   | DUPLICATE of PRT-T02-4 (residual): no lag series exists for `tenant.*.exam.document.generate`, so a backlog there cannot alert | `evidence/baseline-*`, gateway `/metrics` topics              | infra  |
| PRT-T07-5 | Low      | Runbook defects found while following them live (4 items)                                                                      | `evidence/*-runbook-diagnosis.txt`                            | none   |
| PRT-T07-6 | Low      | Page and Slack text do not name the failing object for several alerts                                                          | `evidence/sink-all.json`                                      | infra  |

## PRT-T07-1: DB down pages nobody (High)

- **Evidence:** `evidence/db-runbook-diagnosis.txt`, `evidence/db-alerts-at-recover.json`, `evidence/traffic-db.jsonl`,
  `evidence/poll.jsonl` (22:26-22:42), `evidence/sink-all.json`.
- **Repro:**
  1. `docker stop prt1217-t07-postgres-1` (22:26:11). The gateway pod goes Ready=False 32 s later; the process stays up and
     `/metrics` is still scraped (`up{service="api-gateway"}=1`).
  2. The Service has no ready endpoint, so clients time out on the NodePort and get nginx 503 on the ingress.
     The gateway records 0 requests, so `ServiceErrorRateCritical`, `ErrorBudgetBurnFast` and the journey burn alerts
     cannot fire. `ServiceDown` and `GatewayScrapeAbsent` watch scrape health, which stays good.
  3. After 11m04s the warning `ReadinessProbeFailing` posts to Slack. No page was sent during the 12m07s outage.
     With 3 production replicas the result is the same, because all replicas fail the same readiness check.
- **Proposed fix:**
  - A critical rule for "no available replica", for example `GatewayNoReadyReplicas` / `DeploymentUnavailable`:
    `max by (exported_namespace, deployment) (kube_deployment_status_replicas_available{deployment=~"proctira-.*"}) == 0 and max by (exported_namespace, deployment) (kube_deployment_spec_replicas{deployment=~"proctira-.*"}) > 0`, `for: 2m`, `severity: critical`.
  - A dependency signal that does not depend on traffic reaching a ready pod. Either the gateway exports a readiness
    gauge per dependency (for example `proctira_dependency_up{dependency="database"}`, sampled on a timer) with a critical
    `DatabaseUnavailable`, or a blackbox probe of `/health/ready` through the Service or ingress (this shares the probe
    job with PRT-T07-2).
  - A runbook for each new alert, promtool tests in `infra/observability/alerts/tests/`, and
    `node --test tools/scripts/observability-alert-rules.test.mjs` green.
- **Review lenses:** infra (rules, scrape config, chart). If the gauge option is chosen, add a gateway code review.

## PRT-T07-2: no certificate-expiry alert, no TLS probe (High)

- **Evidence:** `evidence/cert-check.txt`, `evidence/cert-short.txt`, `evidence/cert-alerts-before-recover.json`; repo
  search: no rule in `infra/observability/alerts/*.yml` uses `probe_*`, `ssl` or `cert*`, and `prometheus.yml` has no probe job.
- **Repro:**
  1. The ingress TLS secret for `api.prt1217-t07.test` was replaced by a certificate valid for 12 min.
  2. A lane-added blackbox probe showed the expiry approaching (679 s → 130 s) with nothing pending.
  3. After expiry (22:18:11) ingress-nginx kept serving the expired certificate. Every client failed TLS
     (curl rc 60) and `probe_success` was 0. The gateway saw no traffic, so no alert of any kind fired for 6m09s.
- **Proposed fix:**
  - Ship a probe: blackbox-exporter as a chart dependency or documented manifest, plus a `blackbox-ingress` scrape job in
    `prometheus.yml` for each public host.
  - Rules: `TLSCertificateExpiringSoon` (warning, `probe_ssl_earliest_cert_expiry - time() < 21d`, `for: 1h`),
    `TLSCertificateExpiryCritical` (critical, `< 7d`) and `EndpointProbeFailing` (critical, `probe_success == 0`, `for: 2m`).
    With cert-manager (the chart's `clusterIssuer`), also `certmanager_certificate_expiration_timestamp_seconds`.
  - Runbooks for the new alerts, and promtool tests.
- **Review lenses:** infra.

## PRT-T07-3: broker consumer cancel silently drops the consumer (Medium)

- **Evidence:** `evidence/queue-before.txt`, `evidence/queue-runbook-diagnosis.txt`, timeline `leg=queue` (consumers
  1 → 0 at 22:02:38 and still 0 at 22:16:39); 0 gateway log lines matching `rabbitmq|cancel` after the cancel.
- **Repro:**
  1. Delete and re-declare a consumed queue through the management API. Any broker-side consumer cancel has the same
     effect, for example a queue deleted by an operator or a policy, or a node maintenance drain.
  2. amqplib calls the consume callback with `null`. `rabbitmq-adapter.ts` `consumeQueue` handles that with
     `if (!msg) return;`, so the consumer is gone, the channel stays open, no reconnect starts and nothing is logged.
  3. The depth sampler still reports the queue, so QueueLag alerts fire after 10 min. Recovery needs a pod restart.
- **Proposed fix:** on a `null` delivery, log a warning with the queue name and re-register that consumer (or treat it
  as an unexpected close, so the PRC-M364 reconnect path re-creates every consumer). Add a unit test with a fake channel
  that invokes the consume callback with `null` and asserts that the consumer is re-registered and the log is written.
- **Review lenses:** none (queue resilience; no auth, tenancy, schema or infra change).

## PRT-T07-4: exam-document queue backlog cannot alert (Medium), DUPLICATE of PRT-T02-4 (residual)

- **Evidence:** gateway `/metrics` at baseline exports `slo_queue_lag_messages` for 7 topics and not
  `tenant.*.exam.document.generate`. That queue's only consumer is the exam-document-worker, which serves no `/metrics`
  (`wave1/open-defects.md`, PRT-T02-4 residual). The QueueLagCritical runbook says so too.
- **Repro:** none run. With no series, `QueueLagCritical` and `QueueMetricsAbsent` cannot fire for that queue, because
  `QueueMetricsAbsent` is satisfied by the gateway's other topics.
- **Proposed fix:** as PRT-T02-4: a `/metrics` endpoint on the worker (with the metrics bearer guard), scrape annotations
  in the platform chart, and the worker's adapter depth sampler exported through `registerQueueObservability`.
- **Review lenses:** infra. Owner is the same as PRT-T02-4.

## PRT-T07-5: runbook defects (Low)

These were found by following the runbooks against the live injections. None blocked diagnosis or recovery.

- **(a) DrCronJobFailed:** `kubectl describe job "$JOB" | sed -n '/Conditions/,$p'` prints nothing on kubectl v1.32.3,
  because `describe job` has no Conditions section (`evidence/backup-runbook-diagnosis.txt`). Use
  `kubectl get job "$JOB" -o jsonpath='{range .status.conditions[*]}{.type}={.status} {.reason}{"\n"}{end}'`, or
  `sed -n '/Pods Statuses/,$p'`.
- **(b) ServiceErrorRateCritical and ErrorBudgetBurnFast:**
  - The step 2 grep `"statusCode":5` returns only the `request failed` lines (route and status). The cause is on the
    `Request error` lines (`err.message`, for example `fetch failed: connect ECONNREFUSED <keycloak>`), and the grep
    misses them.
  - Keycloak is named in Mitigation but has no check step. LoginJourneyBurnRateFast step 4 has a working one
    (`evidence/5xx-login-runbook-step4.txt`); copy it.
- **(c)** Several runbooks use `psql "$OPERATOR_DATABASE_URL"` ("your operator (read-only) database role"). No such
  role or variable is provisioned or documented anywhere else in the repo (`grep -rn OPERATOR_DATABASE_URL` matches only
  runbooks).
- **(d) QueueLagCritical:** the step 3 grep cannot show a broker-cancelled consumer, because nothing is logged
  (PRT-T07-3). The case "consumers = 0 while the gateway is healthy" is covered only indirectly through ServiceDown's
  "Hung process". Name it and give the restart command.

- **Proposed fix:** edit the runbooks. Docs-only PRs cannot merge, so this rides on the PRT-T07-1/-2 infra PR.
- **Review lenses:** none.

## PRT-T07-6: notifications do not name the failing object (Low)

- **Evidence:** `evidence/sink-all.json`.
- **Repro:**
  - The PagerDuty description template is `{{ .CommonLabels.alertname }} on {{ .CommonLabels.service }}`. It renders
    "DrCronJobFailed on kube-state-metrics" (the job name is only in custom_details) and "LoginJourneyBurnRateFast on "
    (journey alerts carry no `service` label).
  - The Slack text uses `CommonLabels.service` and `CommonAnnotations.description`. For ReadinessProbeFailing with two
    deployments in one group (`group_by: [alertname, service, tenant_id]`), both fields are empty, so the message does
    not say which deployment.
- **Proposed fix:**
  - Use the summary annotation (`{{ .CommonAnnotations.summary }}`, or a range over `.Alerts` printing `.Annotations.summary`).
  - Add `deployment` and `job_name` to `group_by`, or template per alert.
  - Run `amtool check-config` and a template test.
- **Review lenses:** infra.

## CODE pass 1 status (2026-12-29)

| Id        | Status                         | PR                   | Fix                                                                                                                                                      | Residual                                                                                                                                                                               |
| --------- | ------------------------------ | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PRT-T07-1 | FIXED on branch                | #938                 | critical `DeploymentUnavailable`; the DB-down probe through the ingress also fails (`EndpointProbeFailing`); runbook; promtool tests                     | live: paged in 2m23s from Ready=False (window 2m45s)                                                                                                                                   |
| PRT-T07-2 | FIXED on branch                | #938                 | `blackbox-ingress` job (Ingress discovery), `blackbox/blackbox.yml`, `endpoint_probes.yml` (4 alerts), chart probe annotations, runbooks, promtool tests | live: 7-day page in 10m31s (window 10m45s), probe page 2m31s after expiry (window 2m45s). Production needs the exporter and RBAC installed (O7); cert-manager metrics not scraped (O3) |
| PRT-T07-3 | FIXED on branch                | #939                 | re-register the consumer on a broker cancel, falling back to reconnect; unit and live tests                                                              | in-cluster queue replay on a rebuilt gateway image not done (D13)                                                                                                                      |
| PRT-T07-4 | DUPLICATE (PRT-T02-4 residual) | none                 | none                                                                                                                                                     | still open; owner is workers/observability (`wave1/open-defects.md`)                                                                                                                   |
| PRT-T07-5 | FIXED on branch                | #938 (a-c), #939 (d) | runbook edits; the operator role is documented                                                                                                           | provisioning the operator role is owner item O6                                                                                                                                        |
| PRT-T07-6 | FIXED on branch                | #938                 | `group_by` + deployment, job_name; PagerDuty description from the summary; Slack text per alert; template check                                          | none                                                                                                                                                                                   |

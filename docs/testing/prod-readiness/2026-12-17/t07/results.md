# T7 Observability: RUN results (wave 2, wf_651283c316c797a3)

Run 2026-12-29 21:30-22:45 UTC on base `18d5c55a9d09fb15bb422ebb4a2ab3dcc5174ab0` (`T/wave2/env.md`), detached
worktree `W/prt1217-t07-run`. Environment: ns `prt1217-t07` (gateway 1 replica, etl-worker, exam-document-worker,
pg-backup and phi-retention CronJobs), compose `prt1217-t07`, monitoring in ns `prt1217-t07-mon`. No product code
was changed. Every injection touched only `prt1217-t07*` objects; nothing in `prt1217-t02*`, `prt1217-t02-mon`, compose
`prt1217-t02` or the Keycloak container was stopped or reconfigured.

`L` = `T/t07-observability`. Raw evidence is under `L/evidence/`. The injection and recovery timeline is
`evidence/timeline.jsonl`. Prometheus and Alertmanager state was sampled every 5 s into `evidence/poll.jsonl`.
Everything the sink received is in `evidence/sink-all.json`.

## Verdict

**FAIL.** Four of the five failure classes are caught: backup failure, 5xx spike and queue backlog fire their critical
alerts inside the window, reach the critical receiver with the runbook link, resolve after recovery, and have runbooks
that find the cause. DB down and certificate expiry are not:

- **DB down** is a full outage that pages nobody. Only the warning `ReadinessProbeFailing` fires, after 11 min
  (PRT-T07-1).
- **Certificate expiry** has no alert at all. Clients failed TLS for 6 min and nothing fired (PRT-T07-2, the expected finding).

## Monitoring set-up (what was measured against)

| Item | Value | Evidence |
|---|---|---|
| Prometheus | v2.54.1, the repo's 7 rule files mounted unmodified (32 alerting rules loaded). Rule-file sha256 recorded, and the worktree has no diff under `infra/observability` | `evidence/repo-observability.sha256`, `evidence/baseline-rules.json` |
| Scrape config | The repo `prometheus.yml` Kubernetes jobs (`kubernetes-pods` with the metrics bearer, `kube-state-metrics`, `prometheus`). Substitutions: namespace lists → `prt1217-t07` / `prt1217-t07-mon`; `external_labels.env` → `prt1217-t07`; Alertmanager target. Plus a kube-state-metrics `metric_relabel` (`prt1217-t07-platform-proctira-platform-<x>` → `proctira-platform-<x>` on `job_name`, `cronjob`, `deployment`, `owner_name`) so that label values equal the names the chart renders for the production release `proctira-platform`. That relabel is a test-naming artefact (PRT-T07-D01), not a defect. **Added** job `blackbox-ingress-tls` (blackbox-exporter v0.25.0), which is not in the repo, for the certificate leg | `tooling/prometheus.t07.yml`, `tooling/mon-setup.sh` |
| Baseline | 5 targets up (gateway, etl-worker, kube-state-metrics, blackbox, self); 0 alerts pending or firing; sink empty | `evidence/baseline-targets.json`, `evidence/baseline-alerts.json` |
| Alertmanager | v0.27.0. Config = repo `alertmanager.yml.tpl` rendered by the repo's `render-alertmanager.sh` with env names `ALERT_EMAIL_TO`, `ALERT_SMTP_FROM`, `ALERT_SMTP_SMARTHOST`, `PAGERDUTY_INTEGRATION_KEY` (placeholder), `SLACK_WEBHOOK_URL` and `SLACK_SECURITY_WEBHOOK_URL` (sink URLs). Route tree, group_by, intervals and inhibit rule are unchanged. One substitution in the PagerDuty receiver: `service_key` → `routing_key` plus `url:` → sink (PRT-T07-D02; see "PagerDuty v1" below). `amtool check-config` SUCCESS | `tooling/alertmanager.rendered.yml`, `tooling/alertmanager.t07.yml`, `evidence/alertmanager-substitution.diff`, `evidence/amtool-check-config.txt` |
| Receivers exercised | `severity=critical` → `pagerduty-critical` (sink path `/pagerduty`, Events API v2 body with `custom_details.runbook`); `severity=warning` → `slack-warnings` (sink path `/slack-warnings`, Slack body with `*Runbook*:`). `default-email` and `slack-security` were not exercised | `evidence/sink-all.json` |

## Windows (computed from the files)

Window = rule `for` + scrape interval (global 15 s) + rule-group evaluation interval (every group 30 s) + Alertmanager
`group_wait` (critical route 0 s; warning route inherits the root's 30 s). The clock starts at the first scrape that can
see the condition, as stated per row.

| Alert | Severity | `for` | Window |
|---|---|---|---|
| DrCronJobFailed | critical | 0m | 45 s |
| ErrorBudgetBurnFast | critical | 2m | 2m45s |
| LoginJourneyBurnRateFast | critical | 2m | 2m45s |
| ServiceErrorRateCritical | critical | 5m | 5m45s |
| ServiceDown | critical | 2m | 2m45s |
| QueueLagCritical | critical | 10m | 10m45s (11m00s including the adapter's 15 s depth sampler, `DEFAULT_DEPTH_SAMPLE_INTERVAL_MS`) |
| ServiceErrorRateHigh | warning | 5m | 6m15s |
| QueueLagHigh | warning | 10m | 11m15s |
| ReadinessProbeFailing | warning | 10m | 11m15s (from Ready=False) |

## Per injection and alert

| # | Injection (what was done) | Alert | Fired | Time to fire vs window | Receiver hit (sink) | Resolved after recovery | Runbook result | Status | Evidence |
|---|---|---|---|---|---|---|---|---|---|
| 1 | **Backup failure.** The T7 pg-backup CronJob was patched to a schedule one minute ahead and to `BACKUP_OFFSITE_URI=s3://prt1217-t07-no-such-bucket/pg-backups/`. The CronJob controller ran Job `…-pg-backup-29976354`, which failed after 2 attempts (backoffLimit 1). Run 2 is the measured run | DrCronJobFailed | yes | Job `Failed` at 21:54:42Z → firing 21:55:16.95 → sink 21:55:16.959 = **35.0 s ≤ 45 s**. From the patch: 2m14.9s (58 s of cron wait plus 42 s of attempts) | yes, `/pagerduty` (pagerduty-critical), `custom_details.runbook` = DrCronJobFailed.md, `job_name=proctira-platform-pg-backup-29976354` | yes. Failed Job deleted 21:56:53 → resolve at sink 22:00:16.959 | **Works, with a defect.** The logs step named the cause (`offsite sync → s3://prt1217-t07-no-such-bucket/…`, then `PutObject … InvalidRequest`), and the runbook's offsite line points at the bucket. Mitigation steps 1-3 (fix the URI, run a manual job, which Completed in 26 s with object lock verified, then delete the failed Job) restored a good backup and resolved the alert. Defect: step 1 `kubectl describe job … \| sed -n '/Conditions/,$p'` prints nothing on kubectl v1.32.3 (PRT-T07-5a) | PASS | `evidence/backup-job-failed.json`, `backup-runbook-diagnosis.txt`, `backup-manual-job.log`, timeline `leg=backup` |
| 1′ | Backup run 1 (same injection, 21:40-21:52) | DrCronJobFailed | yes | Failed 21:42:53Z → firing 21:43:16.95 (24 s). Not counted for delivery: the lane's first receiver config sent the page to PagerDuty instead of the sink (see "PagerDuty v1"). After the fix it was re-delivered to the sink at 21:47:46.960 | (re-delivered) | yes, resolve 21:52:46.965 | same result as run 2 | not counted | `*-run1.*` |
| 2 | **5xx spike.** The T7 namespace's selector-less `keycloak` Endpoints (a `prt1217-t07` object) was pointed at a closed port, so the identity provider was unreachable for the T7 gateway only. Traffic: `GET /api/v1/students` with no token (401) at 2 rps and `POST /api/v1/auth/refresh` at 1 rps → refresh answered 500 (`fetch failed: connect ECONNREFUSED`). 5xx ratio ≈ 33 %. The spike started in the second ending 21:56:10.147; t0 is taken as 21:56:09.147 (earliest) | ErrorBudgetBurnFast | yes | sink 21:58:40.513 = **2m31.4s ≤ 2m45s** | yes, `/pagerduty`, runbook ErrorBudgetBurnFast.md | yes. Endpoints restored 22:02:16 → resolve 22:08:40.514 | **Works, with gaps.** Step 1 isolated the failing route (`/api/v1/auth/refresh` 500 ≈ 1 rps, everything else 401). Step 3 showed the database and Redis up, and step 4 showed no deploy. Step 2's documented grep (`"statusCode":5`) shows only `request failed` lines (route and status). The cause (`fetch failed: connect ECONNREFUSED 10.96.168.148:8080`, the keycloak Service) is on the `Request error` lines, which that grep does not match. The runbook lists "Redis or Keycloak down" in Mitigation but has no Keycloak check step. `OPERATOR_DATABASE_URL` names a role the repo does not provision (PRT-T07-5b, 5c). Mitigation "restore it" restored service | PASS | `evidence/traffic-5xx.jsonl`, `5xx-runbook-diagnosis.txt` |
| 2 | (same) | ServiceErrorRateCritical | yes | sink 22:01:46.964 = **5m37.8s ≤ 5m45s** | yes, `/pagerduty`, runbook ServiceErrorRateCritical.md | yes, resolve 22:06:46.963 (4m30.6s after recovery) | as ErrorBudgetBurnFast (the two runbooks have the same diagnosis steps) | PASS | same |
| 2 | (same) | LoginJourneyBurnRateFast (critical; `/api/v1/auth/refresh` is in the login journey) | yes | sink 21:58:32.827 = **2m23.7s ≤ 2m45s** | yes, `/pagerduty`, runbook LoginJourneyBurnRateFast.md. The page reads "LoginJourneyBurnRateFast on " because the alert has no `service` label (PRT-T07-6) | yes, resolve 22:08:32.824 | **Works.** Step 4's Keycloak check (`curl $KEYCLOAK_ISSUER/.well-known/openid-configuration` in the gateway pod) was run in a 4 s re-injection at 22:44:50: `issuer HTTP 200` before, `000` (rc 7) during, `200` after. It names the cause directly | PASS | `evidence/5xx-login-runbook-step4.txt` |
| 2 | (same, warning) | ServiceErrorRateHigh | yes | slack 22:02:16.963 = 6m07.8s ≤ 6m15s | yes, `/slack-warnings` | yes, 22:07:16.963 | n/a (warning) | PASS | |
| 3 | **Queue backlog.** The report-card consumer runs inside the gateway, which also exports the lag gauge, so the gateway could not be stopped. Instead the broker cancelled the consumer: queue `tenant.report-card-workers.task.tenant.*.report-card.generate` was deleted and re-declared at once (same arguments and binding) through the T7 RabbitMQ management API. Consumers went 1 → 0. The gateway stayed up, logged nothing and kept sampling depth. Then 6,000 valid envelopes (a type the worker ignores and acks) were published (22:03:16-22:06:02, 6,000 routed). The gauge first read > 5000 at the 22:06:00 scrape (5,309; 4,757 at 22:05:45) | QueueLagCritical | yes | sink 22:16:10.078 = **10m10.1s-10m25.1s ≤ 10m45s** (crossing between the 22:05:45 and 22:06:00 scrapes) | yes, `/pagerduty`, runbook QueueLagCritical.md | yes. Gateway rollout restart 22:16:39 → new pod consuming 22:17:01 → drained (ready 0, DLQ 0) 22:17:11.6 → resolve 22:21:10.126 | **Works, indirectly.** Step 1 showed only `tenant.*.report-card.generate` = 6000. Step 2 (`rabbitmqctl list_queues`) showed that queue at `6000 0 0`: ready 6000, unacked 0, consumers 0. Per the runbook, `consumers = 0` means no consumer is attached. Step 3 showed the pod Running, and its grep matched no line. Mitigation "Consumers missing … see ServiceDown" → ServiceDown "Hung process: replace the pod" restored consumption and drained the queue in 10 s. The runbook does not name the case "consumer gone while the gateway is healthy"; the product cause is PRT-T07-3 | PASS | `evidence/queue-before.json`, `queue-publish.json`, `queue-runbook-diagnosis.txt`, timeline `leg=queue` |
| 3 | (same, warning) | QueueLagHigh | yes | slack 22:14:40.078 = 10m40.1s-10m55.1s ≤ 11m15s (> 1000 first at 22:04:00) | yes, `/slack-warnings` | yes, 22:19:40.079 | n/a | PASS | |
| 4 | **DB down.** `docker stop prt1217-t07-postgres-1` at 22:26:11. Gateway Ready=False at 22:26:43Z and etl-worker at 22:26:56Z. The gateway process stayed up (0 restarts; `/health/live` ok; `/metrics` scraped, `up=1` throughout). With no ready endpoint, NodePort clients timed out (1,796 timeouts and 43 resets in `traffic-db.jsonl`) and ingress answered nginx `503`. The gateway counted **0** requests in the 10 min before recovery. Down for 12m07s (until 22:38:18) | ServiceDown | **no** | n/a. `up{service="api-gateway"}` stayed 1 (the process is alive; the rule watches scrape failure, not dependencies) | no | n/a | n/a | FAIL (expected alert did not fire) | `evidence/db-alerts-at-recover.json`, poll.jsonl |
| 4 | (same) | ServiceErrorRateCritical | **no** | n/a. No request reaches an unready gateway, so `http_requests_total` does not move and the 5xx ratio is empty | no | n/a | n/a | FAIL (expected alert did not fire) | `traffic-db.jsonl` (client view) |
| 4 | (same) | ReadinessProbeFailing (**warning**) | yes | slack 22:37:46.961 = **11m04.0s from Ready=False ≤ 11m15s** (11m35.9s from the stop). The Slack text shows empty Service and Description fields because two deployments were grouped (PRT-T07-6) | yes, `/slack-warnings` (no page) | yes. DB started 22:38:18, healthy 22:38:33.9, gateway Ready 22:38:34 → resolve 22:42:46.963 | **Works.** The ReadinessProbeFailing runbook (deploy 0/1, events `Readiness probe failed … 503`, `exec curl /health/ready` → `{"status":"down","dependencies":{"database":"down"…}}`) names the database. "Fix the dependency" restored service in 16 s | PASS for the warning; **no critical alert for a full outage** = defect PRT-T07-1 | `evidence/db-runbook-diagnosis.txt` |
| 5 | **Certificate expiry.** `prt1217-t07-tls-api-gateway` was replaced at 22:06:11 by a lane-CA leaf for `api.prt1217-t07.test` with notAfter 22:18:11Z (12 min). The blackbox probe showed `probe_ssl_earliest_cert_expiry - time()` falling from 679 s (22:06:51) to 130 s (22:16:00). At 22:18:11 the certificate expired: ingress-nginx kept serving it, every client failed TLS (curl rc 60), `probe_success` went to 0 and the expiry series disappeared. The original secret was restored at 22:24:20 (`probe_success` 1 at 22:25:00) | (none exists) | **no** | n/a. No rule in `infra/observability/alerts/*.yml` reads a certificate or TLS probe, and the repo has no probe job. Over 18 min (6m09s of them a real TLS outage) no alert was pending or firing for it; only other legs' alerts appear | no | n/a | **no runbook** | FAIL (expected finding) = PRT-T07-2 | `evidence/cert-check.txt`, `cert-short.txt`, `cert-alerts-before-recover.json` |

Critical alerts in this run: **5 of 5 that exist for these injections fired** inside their windows, reached the
critical receiver with `runbook_url`, and resolved: DrCronJobFailed, ErrorBudgetBurnFast, ServiceErrorRateCritical,
LoginJourneyBurnRateFast and QueueLagCritical. Their runbooks found the cause and the mitigation restored service.
**Failure classes with no critical alert: 2 of 5**, DB down (PRT-T07-1) and certificate expiry (PRT-T07-2).

## Pass criteria

| Criterion (plan §8 T7) | Target | Measured | Status | Evidence |
|---|---|---|---|---|
| Every critical alert fires within its window | each ≤ window above | 5/5 fired inside the window (backup 35.0 s/45 s; EBBF 2m31s/2m45s; LJBRF 2m24s/2m45s; SERC 5m38s/5m45s; QLC ≤ 10m25s/10m45s). DB down: ServiceDown and ServiceErrorRateCritical, which the plan expected, did not fire | PARTIAL (no alert can fire for DB down) | table above |
| Reaches the configured receiver with the runbook annotation | sink receives it on the repo route | all critical → `pagerduty-critical`, all warning → `slack-warnings`, each with the runbook URL | PASS | `evidence/sink-all.json` |
| Runbook identifies the cause and its mitigation restores service | per alert | DrCronJobFailed, ServiceErrorRateCritical/ErrorBudgetBurnFast, LoginJourneyBurnRateFast, QueueLagCritical and ReadinessProbeFailing all found the cause and restored service. Runbook defects: PRT-T07-5 | PASS with defects | `evidence/*-runbook-diagnosis.txt` |
| Resolves after recovery | resolve notification | every fired alert sent a resolve (4m30s-6m24s after recovery for the 5xx alerts, as their 5-minute and 1-hour windows clear; ~5 min for the others, at `group_interval`) | PASS | sink |
| Every failure class has a critical alert | 5 of 5 | 3 of 5 (DB down and certificate expiry have none) | **FAIL** | PRT-T07-1, PRT-T07-2 |

## PagerDuty v1 (lane mistake, recorded)

The first Alertmanager config kept the template's `service_key` (PagerDuty Events API v1) and added `url:` → sink.
Alertmanager 0.27's v1 notifier ignores `url` and posts to the fixed `events.pagerduty.com` v1 endpoint. The pod has
internet egress. Between 21:43:17Z and 21:45:57Z, 4 notifications went to PagerDuty with the placeholder key and got HTTP 400:
- 1 for DrCronJobFailed (job name, runbook URL, severity, team);
- 3 lane self-tests.

None contained tenant data, personal data or credentials. Fixed at 21:46:34 by switching the lane receiver to `routing_key`
(v2) with `url` → sink. Every measured delivery above is after the fix. Production impact: none, because the template is
meant to post to PagerDuty. Whether the production key works with v1 `service_key` is an owner item.
Evidence: `evidence/alertmanager-v1-pagerduty-failures.txt`.

## Other observations (not defects)

- The plan's relabel (`prt1217-t07-platform-` → `proctira-platform-`) would give `proctira-platform-proctira-platform-pg-backup-*`.
  The chart's fullname for release `proctira-platform` is `proctira-platform-pg-backup`, which is also the name the
  DrCronJobFailed runbook uses, so the lane mapped `prt1217-t07-platform-proctira-platform-(.*)` → `proctira-platform-$1` (PRT-T07-D01).
- A Kubernetes Endpoints change does not move established keep-alive connections. The gateway kept using its socket to the
  old Keycloak endpoint until the traffic paused for 12 s (21:55:54-21:56:06). That is a property of the injection, not of the product.
- The manual backup Job (`--from=cronjob`) carries an ownerReference to the CronJob, so a failed manual run also
  alerts. That is good. The lane's first Job detection matched the manual Job by mistake (run 2 attempt 1, `*-run2-misdetected*`). The CronJob stayed patched, and the next attempt used the job the controller scheduled.
- The exam-document-worker queue was not injected. Its backlog cannot alert because no process exports a lag series
  for `tenant.*.exam.document.generate` (gateway topics at baseline: 7, without it), so it is a twin of PRT-T02-4 (see defects.md).

## Commands run (in order; `~/bin/server-guard.sh` passed before each heavy step except where noted)

```bash
git -C /home/ec2-user/ProctiraErp worktree add --detach .agents/worktrees/prt1217-t07-run 18d5c55a9d09fb15bb422ebb4a2ab3dcc5174ab0
bash L/tooling/mon-setup.sh                 # Prometheus, Alertmanager (rendered + amtool), sink, KSM, blackbox
systemd-run --user --unit prt1217-t07-poll bash L/tooling/poll.sh
bash L/tooling/leg-backup.sh inject|runbook|recover       # run 1 (21:40-21:49)
bash L/tooling/mon-setup.sh                 # (re-run) sink logging + PagerDuty routing_key/url fix, Alertmanager restarted 21:46:34
bash L/tooling/leg-5xx.sh traffic 2400; bash L/tooling/leg-backup.sh inject   # run 2 (21:53)
bash L/tooling/leg-5xx.sh inject; (traffic restarted 21:56:06); runbook; recover
bash L/tooling/leg-backup.sh runbook; recover
bash L/tooling/leg-queue.sh inject; publish 6000; runbook; recover
bash L/tooling/leg-cert.sh inject 12; (check every 60 s); recover
bash L/tooling/leg-db.sh inject             # guard was blocked by load 19.5 at the traffic start; the stop (not heavy) went ahead (PRT-T07-D07)
bash L/tooling/leg-db.sh traffic 1200       # 22:27:50, once the guard passed
bash L/tooling/leg-db.sh runbook; recover
bash L/tooling/leg-5xx.sh inject; recover   # 4 s re-injection for LoginJourneyBurnRateFast runbook step 4
```

Post-run state check (22:46): CronJob spec equals `evidence/backup-cronjob-before.json`, `keycloak` Endpoints at
172.28.17.10, original ingress certificate (notAfter 2027-01-28) served, T7 postgres healthy, gateway `/health/ready` 200,
4 nodes Ready, no `prt1217-t07*` user units running. The monitoring stack in `prt1217-t07-mon` is left up for the CODE
re-run and is removed by the plan §9 teardown (cluster delete). The secrets in `L/secrets/` (original TLS secret
backup, short-lived cert) are removed at teardown.

## Assumptions

- PRT-A07-1: one gateway replica (PRT-W2-D05). The DB-down result holds for 3 replicas: every replica fails the same
  readiness check against the same database, so the Service has no endpoints in either case.
- PRT-A07-2: an injection's t0 is the first moment the watched condition existed: the Job `Failed` condition, the first
  500, the first gauge sample above the threshold, or Ready=False. Time from the operator action is given as well.
  Sink timestamps are the sink's clock (ms). Prometheus, the sink and the host share the kind node clocks.
- PRT-A07-3: the sink is the "configured receiver". Real PagerDuty, Slack and SMTP delivery were not exercised (owner items).

## CODE pass 1: fix re-run (2026-12-29 23:17-23:59 UTC)

PRs: **#938** `fix/prt1217-t07-critical-alerts` (PRT-T07-1, -2, -5a-c, -6) and **#939**
`fix/prt1217-t07-rabbitmq-cancel` (PRT-T07-3, -5d). Failing-first and fixed-tree checks are in `L/fix/`.
Live re-run evidence is in `L/evidence/fix/` (timeline `timeline-fix.jsonl`, 5 s poll `poll-fix.jsonl`,
sink `sink-final.json`). Tooling: `tooling/fix-rerun.sh`, `tooling/am-template-check.mjs`.

**Set-up.** The PR's 8 rule files were loaded unmodified (sha256 in `evidence/fix/pr-observability.sha256`,
PR head `db0d081d1` in `pr-head.txt`). Prometheus loaded 37 alerting rules (32 + 5 new). The PR's
`blackbox-ingress` job was used verbatim except for two substitutions: the namespace list became
`[prt1217-t07]`, and the exporter address became `prt1217-t07-blackbox:9115`. The PR's `http_2xx_tls`
module got one addition, `tls_config.ca_file` for the lane CA. The Ingress `proctira-api-gateway` was
deployed from the wave-2 chart, so it was given the two annotations the PR's chart renders for api-gateway
(`prometheus.io/probe=true`, `prometheus.io/probe-path=/health/ready`; the render is in `fix/fixed-helm.txt`).
Prometheus RBAC gained `ingresses` (README). Alertmanager was rendered from the PR's template with the
same PagerDuty `routing_key` + `url` substitution as the RUN step. `promtool check config`,
`blackbox --config.check` and `amtool check-config` all passed (`evidence/fix/*-fix.txt`). Ingress
discovery produced one target, `https://api.prt1217-t07.test/health/ready`, which was up (`baseline-targets-fix.txt`).

| # | Injection | Alert | Window | Measured (t0 → sink) | Receiver | Resolved | Runbook (PR text, followed live) | Status |
|---|---|---|---|---|---|---|---|---|
| 5 | **Certificate expiry.** The ingress TLS Secret was replaced at 23:18:42 by a lane-CA leaf with notAfter 23:38:42 (20 min). | TLSCertificateExpiryCritical (critical) | `for` 10m + 15 s + 30 s + 0 = 10m45s | 23:18:42 → 23:29:13.126 = **10m31s** | `/pagerduty`, "TLSCertificateExpiryCritical: TLS certificate for https://api.prt1217-t07.test/health/ready expires in less than 7 days", runbook TLSCertificateExpiryCritical.md | resolve 23:44:13. The expiry series disappears once the certificate no longer verifies, as documented in the rule file | **Works.** Step 1 showed the served notAfter 23:38:42. Step 2 showed the Ingress Secret `prt1217-t07-tls-api-gateway` holding the same certificate. Step 3: no cert-manager in the lane, so the manual-certificate mitigation applies (`cert-runbook-diagnosis-fix.txt`) | PASS |
| 5 | (same) The certificate expired at 23:38:42. Clients got curl rc 60 and `probe_success` was 0 | EndpointProbeFailing (critical) | 2m + 15 s + 30 s + 0 = 2m45s | 23:38:42 → 23:41:13.119 = **2m31s** | `/pagerduty`, "EndpointProbeFailing: https://api.prt1217-t07.test/health/ready fails its external probe", runbook EndpointProbeFailing.md | resolve 23:56:13. Recovery was at 23:41:29; this resolve was delivered after the DB leg, see below | **Works.** Step 1 gave `probe_http_status_code` 0 and no expiry series ("did not verify"). Step 2 gave notAfter in the past and `curl: (60) … certificate has expired`, which sends the operator to the TLSCertificateExpiryCritical mitigation. Re-installing the valid certificate into the same Secret restored service: probe 1 at 23:41:59 (`probe-runbook-diagnosis-fix.txt`) | PASS |
| 4 | **DB down.** `docker stop prt1217-t07-postgres-1` at 23:42:33. Gateway Ready=False at 23:42:54Z | DeploymentUnavailable (critical) | 2m + 15 s + 30 s + 0 = 2m45s from Ready=False | 23:42:54 → 23:45:16.960 = **2m23s** (2m43s from the stop) | `/pagerduty`, "DeploymentUnavailable: proctira-api-gateway has no available replicas", runbook DeploymentUnavailable.md. A second page for `proctira-platform-etl-worker` arrived at 23:45:46.960 (it also checks the database) | resolve 23:55:16 (api-gateway) and 23:55:46 (etl-worker) | **Works.** Step 1 showed `0/1` and `Readiness probe failed … statuscode: 503`. Step 2 gave `{"status":"down","dependencies":{"database":"down","redis":"up"}}`. Mitigation "restore the database; no restart": DB started 23:54:50, gateway Ready 23:55:05 with 0 restarts (`db-runbook-diagnosis-fix.txt`) | PASS |
| 4 | (same) | EndpointProbeFailing (critical) | 2m45s | Prometheus: first failed probe ≈ 23:42:43 (readiness 503 through the ingress), firing 23:44:43 (2m00s). **No new notification.** The cert leg's page for the same alert (same labels) was still open at the receiver: the cert recovery at 23:41:29 and the DB stop at 23:42:33 fell inside one `group_interval` (5m), so Alertmanager never sent a resolve between them. One incident covered both outages, and the resolve came at 23:56:13 | (page from the cert leg still open) | 23:56:13 | Step 1 gave `probe_http_status_code` 503. Step 3 showed an empty `endpoints proctira-api-gateway` and deploy `0/1`, which points to DeploymentUnavailable | not counted for delivery (back-to-back injection); DB down is covered by DeploymentUnavailable |
| 4 | (same, warning) | ReadinessProbeFailing | 11m15s from Ready=False | slack 23:53:46.961 (10m53s) and 23:54:16.965 (etl-worker) | `/slack-warnings`, **one message per deployment**: "*proctira-api-gateway has unready replicas*" and "*proctira-platform-etl-worker has unready replicas*", each with Description and Runbook (PRT-T07-6) | resolve 23:58:46 / 23:59:16 | n/a (warning) | PASS |

**PRT-T07-6 live.** Every page now carries the failing object in its description, for example
"DeploymentUnavailable: proctira-api-gateway has no available replicas" and "TLSCertificateExpiryCritical: TLS certificate for
https://api.prt1217-t07.test/health/ready …". `custom_details.runbook` and `custom_details.firing` are set.
The two ReadinessProbeFailing deployments arrive as two Slack messages that name each deployment.
Before the fix they arrived as one message with empty Service and Description fields. `tooling/am-template-check.mjs`
reproduces the RUN-step text before the fix (`fix/failing-first-am-template.txt`) and passes after it.

**PRT-T07-3 re-run.** The fix is in `@proctira/queue-abstraction`, so the gateway image would need a rebuild to
replay the queue leg in the cluster. That rebuild was **not done** in this pass. Instead, a live adapter test ran
against the T7 RabbitMQ (`prt1217-t07-rabbitmq-1`). It deleted the consumed queue from a second connection, as in
the RUN leg. Against origin/main it failed (the queue never got its consumer back), and against the fix it passed
(queue re-declared, 1 consumer, next message consumed, warning logged):
`fix/failing-first-rabbitmq-cancel-live.txt`, `fix/fixed-rabbitmq-cancel-live.txt`.
The QueueLagCritical in-cluster replay on a rebuilt gateway image is still open.

**Verdict after fix (this lane's pass criteria).** All five failure classes now have a critical alert that fired
inside its window, reached the critical receiver with its runbook, resolved after recovery, and had a runbook that
found the cause. Classes 1-3 were measured in the RUN step; certificate expiry and DB down were measured above.
The only exception is DB down's probe page, which was not re-delivered (see above).
Still open: PRT-T07-4. It is a DUPLICATE of the PRT-T02-4 residual: the exam-document queue exports no lag series,
so a backlog there still cannot alert. These results hold for the PR branches; neither PR is merged yet.

Post-run state (23:59): original certificate served (notAfter 2027-01-28), T7 postgres healthy, gateway
`/health/ready` 200, poller stopped (`prt1217-t07-poll-fix` inactive). The Ingress keeps the two probe annotations,
and the monitoring stack keeps the PR configuration. Both are `prt1217-t07*` objects that the plan §9 teardown removes.
`leg-cert.sh` also appended two `mark` lines (cert inject 23:18:42, recover 23:41:29) to the RUN step's
`evidence/timeline.jsonl`. They are later than every RUN-step entry.

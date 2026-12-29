# T2 product defects

Found by the wave-1 T2 RUN (prod-like Helm install on kind `prt1217`). Each was re-checked on origin/main
`baf55c2a2` (2026-12-28). Lane/tooling problems (MinIO memory cap, `kind load` disk use, script bugs) are in
`results.md` § Lane issues, not here.

| Id        | Severity                                              | Summary                                                                                                                                | Present on origin/main | Review lenses   |
| --------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | --------------- |
| PRT-T02-1 | High (blocks the production `deploy-platform` job)    | etl-worker refuses to start in production without `JWT_SECRET` (PRC-M030), but the platform chart gives it no `JWT_SECRET`             | yes                    | infra, security |
| PRT-T02-2 | High (blocks the production `deploy-platform` job)    | exam-document-worker exits at start: the chart sets `QUEUE_BACKEND=rabbitmq` but no `RABBITMQ_EXCHANGE`                                | yes                    | infra           |
| PRT-T02-3 | High (no gateway metrics in any deployed environment) | Gateway `GET /metrics` answers 500 to every scrape, with or without the metrics bearer                                                 | yes                    | security, infra |
| PRT-T02-4 | Medium                                                | Platform workers (etl-worker, exam-document-worker) carry no Prometheus scrape annotations and no scrape job covers them on Kubernetes | yes                    | infra           |

## PRT-T02-1: etl-worker has no JWT_SECRET in the platform chart

- Evidence: `logs/p1-attempt2/p1-platform.log` (`helm upgrade --atomic` timed out after 600 s and uninstalled
  `prt1217-t02-platform`), `logs/watch-p1.log` (pod logs:
  `Error: etl-worker: JWT_SECRET is required in production (PRC-M030). at readEtlAuthConfig (apps/etl-worker/src/auth.ts:39)`).
- Cause: `apps/etl-worker/src/auth.ts` l.35-39 throws in production when `JWT_SECRET`/`JWT_SECRET_PREVIOUS` are empty.
  `infrastructure/helm/proctira-platform/templates/etl-worker/deployment.yaml` maps only `DATABASE_URL`, `RABBITMQ_URL`,
  `KAFKA_BROKERS`, `REDIS_URL` from the platform Secret, and `proctira.platformSecretKeys` (`_helpers.tpl` l.146-168)
  does not list `JWT_SECRET`, so the ExternalSecret does not copy it either. The only way to pass it with the chart
  as it is, is a plaintext `etlWorker.env.JWT_SECRET` value, which puts the token-signing secret in the Helm release.
- Impact: `deploy.yml` `deploy-platform` (`deploy-platform-helm.sh upgrade`, `--atomic`) fails on every production
  install, so no pg-backup CronJob exists; from the second deploy on, `predeploy-backup.sh` refuses to migrate
  (PRC-M258: "no pg-backup CronJob … refusing to migrate"). The 2026-11-30 rehearsal did not see this because it ran
  the platform release with both workers off.
- Repro: `deploy-platform-helm.sh upgrade` with `values-production.yaml` + `values-workers-only.yaml` and any
  Secret holding the 9 `platformSecretKeys`; watch `kubectl logs deploy/<release>-proctira-platform-etl-worker`.
- Proposed fix: add `JWT_SECRET` (required) and `JWT_SECRET_PREVIOUS` (optional) `secretKeyRef`s to the etl-worker
  Deployment and to `proctira.platformSecretKeys` when `etlWorker.enabled`; extend
  `tools/scripts/check-platform-deploy-render.test.mjs` (failing first: assert the rendered etl-worker env has a
  `JWT_SECRET` secretKeyRef); add `JWT_SECRET` to the platform key list in `docs/operations/secrets-inventory.md`.
- Lenses: infra (chart), security (signing secret placement).

## PRT-T02-2: exam-document-worker has no RABBITMQ_EXCHANGE

- Evidence: `logs/watch-p1.log` (pod logs: `Error: RABBITMQ_URL and RABBITMQ_EXCHANGE environment variables are
required for RabbitMQ backend. at createQueueAdapterFromEnv (packages/shared/queue-abstraction/src/factory.ts:153)`),
  same failed release as PRT-T02-1.
- Cause: `infrastructure/helm/proctira-platform/values.yaml` `examDocumentWorker.env.QUEUE_BACKEND: 'rabbitmq'`
  and no `RABBITMQ_EXCHANGE`. `workers/exam-document/src/main.ts` l.92-95 defaults the exchange to `proctira.events`
  only when `QUEUE_BACKEND` is unset, so setting it in the chart switches the default off. Compose sets
  `RABBITMQ_EXCHANGE: ${RABBITMQ_EXCHANGE:-proctira.events}` (`docker-compose.yml` l.317), which is why compose and
  UAT never hit it. (The etl-worker source reads no RabbitMQ env, so it is not affected today.)
- Impact: together with PRT-T02-1, `deploy-platform` cannot succeed on Kubernetes.
- Repro: as PRT-T02-1; `kubectl logs deploy/<release>-proctira-platform-exam-document-worker`.
- Proposed fix: set `RABBITMQ_EXCHANGE: proctira.events` in `examDocumentWorker.env` in the
  platform `values.yaml`, or default the exchange in `main.ts` whenever the backend is RabbitMQ; render test that every
  worker with `QUEUE_BACKEND=rabbitmq` also has `RABBITMQ_EXCHANGE` (failing first on the current chart).
- Lens: infra.

## PRT-T02-3: gateway /metrics returns 500 to every request

- Evidence: `evidence/health-p1-n1.json` (`prometheusUp`: three `api-gateway` targets `value 0`), Prometheus target
  error `server returned HTTP status 500 Internal Server Error` (`evidence/health-p1-n1/prom-up.json`), and the run log
  of a manual check from inside a gateway pod (`results.md` § P1): both a correct `Authorization: Bearer
<METRICS_BEARER_TOKEN>` and a wrong one get `500 {"code":"INTERNAL_ERROR",…}`. Gateway log:
  `"url":"/metrics" … "message":"\"error\" is required!"` at `fast-json-stringify` from `reply.send` in
  `apps/api-gateway/src/app.ts` l.848 (N-1), the global `onRequest` auth hook.
- Cause: the gateway's global auth hook (`app.ts` "7b. Global auth enforcement via onRequest hook") runs for
  `/metrics` because `authExcludePaths` (`app.ts` l.574-600 on N, l.576 on origin/main) does not list it. The metrics
  bearer is not a JWT, so the hook answers 401 `{code,message,statusCode}`. The `/metrics` route
  (`packages/shared/observability/src/fastify-plugin.ts` l.221-250) declares a 401 response schema that requires
  `error` and `message`, so serialization throws and the client gets 500. The W1-SEC-07 bearer check in
  `authorizeMetricsAccess` is never reached.
- Impact: no gateway metrics in staging/production. Every gateway-based alert in `infra/observability/alerts/*.yml`
  (`job="api-gateway"` appears 31 times in the rule files) is blind, and `ServiceDown` (`up == 0`) fires
  permanently. T1 (load) and T7 (alerting) in wave 2 depend on this.
- Repro: any deployed gateway (`NODE_ENV=production`, Keycloak or HS mode):
  `curl -H "Authorization: Bearer $METRICS_BEARER_TOKEN" http://<pod>:3000/metrics` → 500.
- Proposed fix: add `/metrics` to `authExcludePaths` (the route keeps its own fail-closed bearer/allowlist/loopback
  guard, `authorizeMetricsAccess`), and add a gateway test that builds the app with `NODE_ENV=production` and a
  metrics token and asserts 200 with the token and 401 (not 500) without it (failing first on current main). Also
  check `/slo` (`registerServiceSLO`, "metrics-access protected") for the same pattern.
- Lenses: security (auth exclusion list), infra (observability).

## PRT-T02-4: platform workers are not scraped on Kubernetes

- Evidence: `evidence/health-p1-n1.json` (`prometheusUp` has no etl-worker or exam-document-worker target);
  `infrastructure/helm/proctira-platform/templates/etl-worker/deployment.yaml` pod annotations carry only
  `checksum/*`; `infra/observability/prometheus.yml` scrapes `etl-worker:3010` only as a compose static target.
- Impact: worker health, queue consumption and `queue_delivery_failures_total` from workers are invisible on
  Kubernetes; worker alerts can only come from kube-state-metrics.
- Proposed fix: render `prometheus.io/scrape|port|path` on both worker pod templates when the worker serves
  `/metrics` (confirm the exam-document-worker does), with the same bearer handling as the gateway; render test.
- Lens: infra.
- Status after PR (fix/prt1217-t02-platform-workers-r2): PARTIAL. etl-worker is annotated and scraped (re-run: `up{service="etl-worker"}` = 1 on both pods). exam-document-worker serves no `/metrics` (its health server has only health routes), so it is still not scraped; adding the endpoint is open in wave-1 `open-defects.md`.

# API Gateway Runbook

## Overview

The API Gateway is the single ingress for all platform traffic. It terminates TLS, enforces authentication and per-tenant rate limits, applies CORS, and routes versioned URLs (/api/v1/...) to the appropriate backend service.

| Field         | Value                                                                        |
| ------------- | ---------------------------------------------------------------------------- |
| Service slug  | `api-gateway`                                                                |
| Default port  | `3000`                                                                       |
| Owner team    | Platform Engineering                                                         |
| Slack channel | #proctira-platform                                                           |
| On-call group | `api-gateway-oncall`                                                         |
| Source        | `packages/backend/../apps/api-gateway` (or `apps/api-gateway` if applicable) |

## Dependencies

Upstream services and infrastructure required for `api-gateway` to operate:

- auth
- tenant
- every backend service downstream
- Redis (rate limit store)

If any of the above are unhealthy, expect cascading failures here. Check
their dashboards before declaring `api-gateway` itself the root cause.

## Auth boot prerequisites (PRC-M011)

In a deployed environment (`NODE_ENV=production`, which every gateway image
sets, or `APP_ENV`/`DEPLOY_ENV` of `staging`/`production`) the gateway refuses
to start unless:

| Variable                                | Source                                                                              |
| --------------------------------------- | ----------------------------------------------------------------------------------- |
| `KEYCLOAK_ISSUER`, `KEYCLOAK_CLIENT_ID` | Helm values: `gatewayAuth.*` (proctira-service) / `config.auth.*` (platform)        |
| `KEYCLOAK_REDIRECT_URI` (not localhost) | Helm values, e.g. `https://api.<domain>/api/v1/auth/callback`                       |
| `NEXT_PUBLIC_WEB_URL` (not localhost)   | Helm values (`webUrl`); the gateway needs it too, not only the web app              |
| `KEYCLOAK_CLIENT_SECRET` (confidential) | Env Secret only: `envFromSecrets`/`externalSecret`, or `secrets.*`/`existingSecret` |

`values-staging.yaml` and `values-production.yaml` ship these as empty
placeholders (client id `proctira-gateway`). Set them per cluster before the
first rollout that includes PRC-M011, or the gateway pods crashloop with a
`(PRC-M011)` boot error. `ALLOW_LOCAL_HS_AUTH=1` (HS-JWT, no Keycloak) is only
for an approved headless deployment and must not be used to bypass this.

Rollout notes for the same change: idempotency keys moved to
`idempotency:{tenant}:{sub}:{key}`, so entries written before the deploy are
not read; a client retry that spans the rollout re-executes once.

## Service Level Objectives

| SLI            | SLO                        | Window  | Alert rule                            |
| -------------- | -------------------------- | ------- | ------------------------------------- |
| Availability   | 99.9% successful (non-5xx) | 30d     | `ServiceErrorRateHigh`, `ServiceDown` |
| Latency (P95)  | < 500 ms                   | 5m      | `ServiceP95LatencyHigh`               |
| Latency (P99)  | < 2 s                      | 5m      | `ServiceP99LatencyHigh`               |
| Error budget   | burn rate < 14.4x          | 1h / 5m | `ErrorBudgetBurnFast`                 |
| CPU saturation | < 85% of one core          | 5m      | `ProcessCPUHigh`                      |
| Memory         | < 90% of heap              | 5m      | `ProcessMemoryHigh`                   |

## Common Failure Modes

### 1. Elevated 5xx error rate

- **Symptom**: `ServiceErrorRateHigh` / `ServiceErrorRateCritical` firing.
- **Likely cause**: downstream dependency outage, recent deploy, or DB
  connection exhaustion.
- **Remediation**:
  1. Check the _Service Overview_ Grafana dashboard for the spike onset.
  2. Correlate with recent deploys (`git log --since=1h`).
  3. Inspect logs in Loki / pino with `service="api-gateway"`.
  4. If a recent deploy is implicated, follow **Rollback** below.

### 2. Latency regression

- **Symptom**: `ServiceP95LatencyHigh` firing while error rate is normal.
- **Likely cause**: slow dependency (DB, queue), saturated event loop,
  or noisy neighbour tenant.
- **Remediation**:
  1. Find the hot route on the _Service Overview_ dashboard (HTTP metrics carry
     no tenant label, W1-SEC-07); find the tenant in the gateway logs for that route.
  2. Check the _Dependencies_ dashboard for DB / queue latency.
  3. Consider scaling out additional replicas while you investigate.

### 3. Service down (scrape failing)

- **Symptom**: `ServiceDown` firing; `up{service="api-gateway"}` is 0.
- **Likely cause**: process crashed, network partition, or container OOM.
- **Remediation**:
  1. `kubectl get pods -l app=api-gateway` (or `docker compose ps`).
  2. Inspect the most recent crash log.
  3. If OOM, follow **Memory saturation** below.
  4. If hard-down, restart the deployment and capture a heap dump first
     when feasible.

### 4. Memory saturation / OOM

- **Symptom**: `ProcessMemoryHigh` then `ServiceDown`.
- **Likely cause**: leak after a recent change, oversized payloads, or
  unbounded cache growth.
- **Remediation**:
  1. Capture a heap snapshot (`kill -SIGUSR2 <pid>` for Node).
  2. Restart to recover; file a follow-up incident.
  3. Roll back if a recent deploy is implicated.

### 5. CPU / event-loop saturation

- **Symptom**: `ProcessCPUHigh` or `EventLoopLagHigh`.
- **Likely cause**: hot-loop in code, sync I/O, large synchronous JSON
  parse / serialize.
- **Remediation**:
  1. Capture a CPU profile (`node --prof` or `clinic flame`).
  2. Throttle the offending tenant via the api-gateway rate limit override.
  3. Scale horizontally while diagnosing.

## Rollback Procedure

1. Follow the [release runbook](./release.md#4-rollback): Actions → Rollback
   (`.github/workflows/rollback.yml`), `revision=0`, `dry_run=true` first. Backend
   domains run inside the `api-gateway` release (in-process gateway), so roll back
   `api-gateway`; edge apps roll back their own `proctira-<app>` release.
2. Do not use `kubectl rollout undo`: it bypasses Helm (the next deploy reverts it)
   and a hand-written `helm upgrade` drops the ExternalSecret.
3. Confirm `up{service="api-gateway"} == 1` and that the error rate has dropped
   in Grafana.
4. Open a post-incident ticket with the offending commit range.

## Escalation

| Step | Action                                           | Time-to-page |
| ---- | ------------------------------------------------ | ------------ |
| 1    | Primary on-call (`api-gateway-oncall` PagerDuty) | Immediately  |
| 2    | Secondary on-call                                | +15 min      |
| 3    | Team lead, Platform Engineering                  | +30 min      |
| 4    | Engineering manager + Incident Commander         | +60 min      |
| 5    | CTO bridge (P1 incidents only)                   | +90 min      |

Coordination happens in #proctira-platform. Use `/incident declare`
in Slack to spin up a dedicated incident channel for P1/P2 events.

## References

- Dashboards
  - [Service Overview](https://grafana.proctira.org/d/proctira-service-overview)
  - [SLO Tracking](https://grafana.proctira.org/d/proctira-slo-tracking)
  - [Dependencies](https://grafana.proctira.org/d/proctira-dependencies)
- Alert definitions: `infra/observability/alerts/`; per-alert runbooks:
  [alerts/README.md](./alerts/README.md)
- Release and rollback: [release](./release.md); incidents: [incident-response](./incident-response.md)
- Source: `packages/backend/../apps/api-gateway/`
- Charter: Section 38 (SLO, SLI, Service Operations)

# ProctiraERP Observability Stack

Self-contained Prometheus, Alertmanager, and Grafana configuration for the
ProctiraERP Unified Platform. Backed by the metrics that every service exports
through `@proctira/observability` (`GET /metrics`).

## What's in here

```
infra/observability/
├── prometheus.yml                    # Scrape config + rule_files + alerting
├── alerts/
│   ├── availability.yml              # 5xx rate, ServiceDown, DR CronJobs, DeploymentUnavailable, ReadinessProbeFailing
│   ├── latency.yml                   # P95 / P99 alerts
│   ├── error_rate.yml                # Multi-window multi-burn-rate budget
│   ├── saturation.yml                # CPU, memory vs limit, event loop lag
│   ├── queue_lag.yml                 # Gateway queue lag, dead letters, metrics-absent guard
│   ├── critical_journeys.yml         # Route-scoped login / parent portal, auth audit failures
│   ├── journeys.yml                  # Journey SLIs/SLOs + burn alerts (docs/observability/SLI_SLO_CATALOG.md)
│   ├── endpoint_probes.yml           # Public endpoint probe + TLS certificate expiry (blackbox-ingress job)
│   └── tests/                        # promtool unit tests, one per rule file
├── blackbox/blackbox.yml             # blackbox-exporter modules for the blackbox-ingress job
├── alertmanager.yml.tpl              # Routing tree template (PagerDuty / Slack / Email)
├── render-alertmanager.sh            # envsubst renderer → alertmanager.yml (git-ignored)
├── grafana/
│   ├── provisioning/
│   │   ├── datasources.yml
│   │   └── dashboards.yml
│   └── dashboards/
│       ├── service-overview.json
│       ├── slo-tracking.json
│       ├── journeys.json             # Login, attendance, fees payment, report cards SLOs
│       └── dependencies.json
├── docker-compose.observability.yml  # Brings the whole stack up
└── README.md                         # This file
```

## Running locally

```bash
docker compose -f infra/observability/docker-compose.observability.yml up -d
```

Open:

Set a Grafana admin password first — compose refuses to start without it:

```bash
export GRAFANA_ADMIN_PASSWORD='<strong-password>'
```

Open (all three bind to 127.0.0.1 only — PRC-H072):

- Prometheus → http://localhost:9090
- Alertmanager → http://localhost:9093
- Grafana → http://localhost:3050 (user `admin`, password from `GRAFANA_ADMIN_PASSWORD`)

From another machine use an SSH tunnel (`ssh -L 3050:127.0.0.1:3050 <host>`) or an
authenticated reverse proxy/ingress; do not publish these ports publicly. Prometheus's admin
API and lifecycle endpoints (`/-/reload`, `/-/quit`, TSDB admin) are disabled, so restart the
container to pick up config changes.

**Upgrading an existing install:** Grafana applies `GF_SECURITY_ADMIN_PASSWORD` only when its
database is first created. If a `grafana_data` volume already exists (it may still use
`admin/admin`), reset the password once:

```bash
docker exec proctira-grafana grafana cli admin reset-admin-password "$GRAFANA_ADMIN_PASSWORD"
```

The compose stack joins the `proctira` Docker network used by the main
`docker-compose.yml` / `infrastructure/docker/docker-compose.services.yml` so
that Prometheus can reach `api-gateway:3000`, `etl-worker:3010` and the
standalone `*-service:302x` containers. Override with environment variables
when running standalone:

```bash
OBSERVABILITY_NETWORK=mynet \
OBSERVABILITY_NETWORK_EXTERNAL=true \
docker compose -f infra/observability/docker-compose.observability.yml up
```

## What is (and is not) collected — honest scope (G-725)

| Signal  | Status                | Where                                                                                                                                                                                                                                                                                                                                      |
| ------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Metrics | Live                  | `@proctira/observability` → `/metrics` on api-gateway, etl-worker and the 9 standalone backend services; Prometheus scrapes only those targets                                                                                                                                                                                             |
| Logs    | Live                  | Pino JSON to stdout (`@proctira/logging`), request-id correlated; ship with your platform's log agent                                                                                                                                                                                                                                      |
| Alerts  | Live                  | `alerts/*.yml` → Alertmanager; receivers rendered from env (below)                                                                                                                                                                                                                                                                         |
| Traces  | App-wired (W1-OPS-13) | `@proctira/observability` `initTracing` + Fastify `tracingPlugin` on api-gateway / etl-worker (and any service using `observabilityPlugin`). Exports OTLP/HTTP when `OTEL_EXPORTER_OTLP_ENDPOINT` (or `_TRACES_ENDPOINT`) is set; **fail-safe no-op** when unset. This repo does **not** ship a collector — configure yours in production. |

Next.js apps (web, portals, admin console) expose `/api/health` but no
`/metrics`; they are observed through the gateway's `http_*` series and
availability probes. Any scrape job pointing at them would be permanently down,
so none exists.

## Distributed tracing (W1-OPS-13)

Set on api-gateway / etl-worker (compose pass-through and Helm `config.tracing`):

| Variable                             | Effect                                                      |
| ------------------------------------ | ----------------------------------------------------------- |
| `OTEL_EXPORTER_OTLP_ENDPOINT`        | Base OTLP/HTTP URL; traces go to `{base}/v1/traces`         |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Full traces URL (overrides base)                            |
| `OTEL_EXPORTER_OTLP_HEADERS`         | Optional `k=v,k2=v2` exporter headers                       |
| `OTEL_SERVICE_NAME`                  | Resource `service.name` (compose/Helm also set per service) |
| `TRACING_ENABLED=false`              | Force off even when an endpoint is set                      |

Local/dev: leave endpoints unset — span APIs and Fastify hooks still run against the no-op provider (no network). Production: point at your collector; **no live collector proof is claimed by this repository**.

Evidence pack: `docs/audits/OPS_W1_OPS_13_OTEL.md`.

## Endpoint and certificate probes (PRT-T07-2)

The gateway's metrics only see requests that reach a ready gateway pod. An expired
certificate, a broken ingress or a Deployment with no ready replica fails every
client before that point. The `blackbox-ingress` job in `prometheus.yml` probes
each public host from outside the service, and `alerts/endpoint_probes.yml` pages on
it (`EndpointProbeFailing`, `TLSCertificateExpiryCritical`) or warns
(`TLSCertificateExpiringSoon`, `EndpointProbesAbsent`).

- **Targets:** every Ingress in `proctira-staging` / `proctira-production` with the
  annotation `prometheus.io/probe: "true"`. The proctira-service chart sets it on each
  service's site Ingress, with `prometheus.io/probe-path` set to that service's
  readiness path (`/health/ready` for the gateway, `/api/ready` for the Next.js
  apps). The probe URL is `https://<host><probe-path>`.
- **Exporter:** install blackbox-exporter in the Prometheus namespace (`monitoring`)
  so it answers as `blackbox-exporter.monitoring.svc:9115`, with
  `blackbox/blackbox.yml` as its configuration. With the prometheus-community
  `prometheus-blackbox-exporter` chart, set `fullnameOverride: blackbox-exporter` and
  copy the file's `modules:` block under the chart's `config:` value. The exporter
  needs egress to the public hosts (through the load balancer, as a client would).
- **Prometheus RBAC:** the job uses Kubernetes Ingress discovery, so the Prometheus
  service account needs `get`, `list` and `watch` on `ingresses` in the
  `networking.k8s.io` API group, in addition to `pods`.
- **Certificate source:** the module verifies the certificate against the system CA
  bundle, as browsers do. If the certificate is managed by cert-manager, its own
  `certmanager_certificate_expiration_timestamp_seconds` metric is a useful second
  signal; it is not scraped here (owner decision PRT-T07-O3).

Check the exporter configuration with
`blackbox_exporter --config.check --config.file=infra/observability/blackbox/blackbox.yml`.

## Alertmanager receivers from the environment

`alertmanager.yml` is **generated**, never committed. `render-alertmanager.sh`
substitutes these variables into `alertmanager.yml.tpl`:

| Variable                     | Required | Effect when unset                                    |
| ---------------------------- | -------- | ---------------------------------------------------- |
| `ALERT_EMAIL_TO`             | yes      | renderer exits 1                                     |
| `ALERT_SMTP_FROM`            | no       | `alertmanager@localhost`                             |
| `ALERT_SMTP_SMARTHOST`       | no       | `localhost:25`                                       |
| `PAGERDUTY_INTEGRATION_KEY`  | no       | `severity=critical` routes to email (warning logged) |
| `SLACK_WEBHOOK_URL`          | no       | `severity=warning` routes to email                   |
| `SLACK_SECURITY_WEBHOOK_URL` | no       | `team=security` routes to email                      |

The compose stack runs the renderer in the `alertmanager-config` init container;
in Kubernetes run the same script in an init container writing to an emptyDir
that Alertmanager mounts as `/etc/alertmanager`.

```bash
ALERT_EMAIL_TO=ops@example.org PAGERDUTY_INTEGRATION_KEY=... \
  sh infra/observability/render-alertmanager.sh
```

## Validating configs

`observability-config.yml` runs these on every change to this directory:

```bash
promtool check config infra/observability/prometheus.yml
promtool check rules infra/observability/alerts/*.yml
promtool test rules infra/observability/alerts/tests/*.yml   # one test file per rule file
ALERT_EMAIL_TO=ci@example.org sh infra/observability/render-alertmanager.sh \
  infra/observability/alertmanager.yml.tpl /tmp/alertmanager.yml
amtool check-config /tmp/alertmanager.yml
node --test tools/scripts/observability-alert-rules.test.mjs  # severity + runbook contract
node tools/scripts/validate-observability.mjs
```

## Defining new SLIs

1. Add a metric in `@proctira/observability` (Counter / Histogram / Gauge).
2. Emit it from the relevant service.
3. Add a scrape job in `prometheus.yml` if the service is new.
4. Add an alert rule under `alerts/` with `severity`, `summary`, `description` and
   `runbook_url`, plus a promtool test in `alerts/tests/`.
5. Write its runbook in `docs/runbooks/alerts/<AlertName>.md`.
6. Add a panel to the appropriate Grafana dashboard JSON.

Journey SLOs (login, attendance, fees payment, report cards):
`docs/observability/SLI_SLO_CATALOG.md`.

## Runbooks

Every alert's `runbook_url` annotation points at its own runbook in
`docs/runbooks/alerts/` (index: `docs/runbooks/alerts/README.md`).
Per-service runbooks live in `docs/runbooks/`.

Critical journey SLO table: `docs/observability/SLO_CRITICAL_JOURNEYS.md` (G-502).

There is no per-tenant dashboard: the HTTP metrics deliberately carry no
`tenant_id` label (W1-SEC-07), so the old `tenant-overview.json` could never show
data and was removed.

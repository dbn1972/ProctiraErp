# Runbook — Helm deploy rollback (W1-OPS-09)

**Owner:** platform / SRE  
**Supported deploy mode:** **single-wave** Helm release per service  
(`helm upgrade --install … --atomic --wait` via `.github/workflows/deploy.yml`, through
`tools/scripts/deploy-service-helm.sh`, which `rollback.yml` also uses)  
**Full release checklist:** [release](./release.md)  
**Progressive delivery:** optional annotation hooks only — **not** a production
canary/Flagger/Argo path in this repo. Do not claim live canary proof from tip CI.

---

## 1. What “atomic” means here

| Path                             | Atomic behaviour                                                                                                                                                                   |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deploy (`deploy.yml`)            | `deploy-service-helm.sh upgrade`: `helm upgrade --install … --atomic --wait --timeout 300s` by signed digest — failed release **auto-rolls back** to the prior successful revision |
| Manual rollback → prior revision | `deploy-service-helm.sh rollback`: `helm rollback proctira-<svc> <rev>` (revision `0` = previous) + `kubectl rollout status`                                                       |
| Manual rollback → known-good tag | `cosign verify` of the tag's digest, then `deploy-service-helm.sh upgrade` at that tag — same flags as deploy, **ExternalSecret kept**                                             |
| Platform release (workers, DR)   | `platform=true`: `deploy-platform-helm.sh rollback` (revision) or `deploy-platform-helm.sh upgrade` (tag)                                                                          |

Before prod-readiness c1 the image-tag rollback ran an inline `helm upgrade` without the
`externalSecret.*` flags; the ExternalSecret (creationPolicy Owner) and its Secret were
pruned and the pods lost `DATABASE_URL` / `JWT_SECRET`. The shared script makes that
impossible: every upgrade passes `externalSecret.enabled=true`, the store and the shared key.

Single-wave progressive baseline (chart default):

- `strategy.type: RollingUpdate`
- `rollingUpdate.maxUnavailable: 0` (never drop ready pods before replacements)
- `progressiveDelivery.canary.enabled: false` by default

---

## 2. Automated rollback (preferred)

GitHub Actions → **Actions → Rollback** (`.github/workflows/rollback.yml`):

| Input         | Guidance                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `environment` | `staging` or `production` (GitHub Environment protection applies); production must be dispatched from `main`                                                                                                                                                                                                                                                                                                                             |
| `services`    | Comma-separated thin-chart services, e.g. `api-gateway,web`; empty with `platform=true`                                                                                                                                                                                                                                                                                                                                                  |
| `platform`    | `true` rolls back the `proctira-platform` release (workers + DR CronJobs)                                                                                                                                                                                                                                                                                                                                                                |
| `revision`    | Helm revision (`0` = previous successful). Ignored if `image_tag` set                                                                                                                                                                                                                                                                                                                                                                    |
| `image_tag`   | Optional known-good tag; `cosign verify` then `--atomic --wait` instead of `helm rollback`. Tags built before deploy-time signing existed fail verification: use `revision`. Web-family tags built before #832 (`324e6a06c`) have no `/api/ready`, so main's chart never sees them ready and `--atomic` reverts the rollback (seen in the 2026-12-01 rehearsal): use `revision`, which re-applies the stored manifest with its old probe |
| `dry_run`     | **Defaults to `true`** (fail-closed / plan-only). Set `false` only to apply                                                                                                                                                                                                                                                                                                                                                              |

The workflow always checks out `main`. Dry-run prints the exact Helm argv (the scripts in
`DRY_RUN=1` mode) and exits 0 without cluster access.

Apply (`dry_run=false`) requires `secrets.KUBECONFIG` for the target Environment;
missing kubeconfig fails the job (no soft-success).

Local / CI dry-run gate (no cluster):

```bash
./tools/scripts/deploy-rollback-check.sh
```

Wired in `.github/workflows/helm-template.yml` alongside Helm template checks.

---

## 3. Operator CLI (break-glass)

```bash
NAMESPACE=proctira-staging   # or proctira-production
RELEASE=proctira-api-gateway

helm history "$RELEASE" -n "$NAMESPACE"
helm rollback "$RELEASE" 0 -n "$NAMESPACE" --wait --timeout 300s
kubectl rollout status "deployment/${RELEASE}" -n "$NAMESPACE" --timeout=120s
```

Known-good image tag — use the shared script, never a hand-written `helm upgrade`
(it would drop the ExternalSecret). `IMAGE_NAMESPACE` is `vars.IMAGE_NAMESPACE` or the
GitHub repository owner, lowercased (`ghcr.io/<owner>/proctira/api-gateway`):

```bash
ENVIRONMENT=staging \
IMAGE_REPOSITORY="$(bash tools/scripts/image-repository.sh "$REGISTRY" "$IMAGE_NAMESPACE" api-gateway)" \
IMAGE_TAG="<known-good-tag>" EXTERNAL_SECRET_STORE="<store name>" \
  bash tools/scripts/deploy-service-helm.sh upgrade api-gateway
# add DRY_RUN=1 to print the argv first
```

---

## 4. When **not** to use image rollback alone

| Situation                          | Prefer                                                                |
| ---------------------------------- | --------------------------------------------------------------------- |
| App regression, schema unchanged   | This runbook (Helm revision / prior tag)                              |
| Bad migration / data shape         | [database-migration-rollback](./database-migration-rollback.md) first |
| Provider outage (IdP / PSP / SMTP) | Kill switch / sandbox honesty — not Helm rollback                     |

---

## 5. Progressive delivery residual (honesty)

Optional chart values stamp Flagger/Argo-style annotations when
`progressiveDelivery.canary.enabled=true`. **No controller, AnalysisTemplate,
or production canary exercise is proven in this repository.** Ship path remains
single-wave RollingUpdate + atomic Helm. Enabling canary without an installed
progressive-delivery controller is a no-op for traffic splitting.

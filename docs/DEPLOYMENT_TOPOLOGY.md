# Deployment topology (W1-OPS-16)

## Canonical (production)

**In-process API gateway.** Domain logic from `packages/backend/*` is mounted inside `apps/api-gateway` under `/api/v1`. Do not run parallel standalone domain pods for those prefixes in production — the gateway already excludes them from the service-router proxy set.

```text
Clients → web / portals → api-gateway (in-process domains) → Postgres / Redis / S3
                         ↘ etl-worker
```

| Layer  | Deployable                    | Chart / compose                                      |
| ------ | ----------------------------- | ---------------------------------------------------- |
| API    | `api-gateway`                 | `proctira-service` (deploy.yml) or platform umbrella |
| UI     | `web`, portals                | same                                                 |
| Worker | `etl-worker`                  | same                                                 |
| Data   | Postgres, Redis, object store | external / compose infra                             |

**Source of truth for mounts:** `docs/audits/GATEWAY_MOUNT_MATRIX.md`.

## Non-prod / lab (split-service)

Standalone domain services exist for experiments and future cutovers:

| Artifact                                                                          | Role                                                   |
| --------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `infrastructure/docker/docker-compose.services.yml`                               | Lab compose — **not** production                       |
| Helm `studentService`, `assessmentService`, `examinationService`, `reportService` | Rendered only when `*.enabled=true` (defaults **off**) |
| `infrastructure/k8s/components/split-domain-services`                             | Opt-in kustomize component                             |
| `Dockerfile.backend-service`                                                      | Builds lab images                                      |

Enable split Helm mode only with an explicit override (example):

```bash
helm template proctira ./infrastructure/helm/proctira-platform \
  --set topology.mode=split \
  --set studentService.enabled=true \
  # … other domain services as needed
```

## CI honesty

`tools/scripts/check-topology-canonical.sh` fails when production Helm values or the production kustomize overlay reintroduce enabled split-domain services as the default path.

`tools/scripts/check-replica-policy.sh` (W1-OPS-17) fails when production Helm / Kustomize drift below the HA floors in `infrastructure/ops/production-replica-policy.yaml` (min replicas + PDB coherence).

`tools/scripts/kubeconform-check.sh` (run by `.github/workflows/helm-template.yml`) schema-validates every kustomize overlay, including `lab-split`, and every Helm render the deploy paths use.

## Production deployment contracts

The thin chart (`infrastructure/helm/proctira-service`) that `deploy.yml` uses renders, per release: a preStop drain, `/api/ready` readiness for the Next.js apps, `CORS_ORIGINS` / `TRUSTED_PROXY_CIDRS` for the gateway (`gatewayNetwork.*`), an optional Ingress with cert-manager TLS (`ingress.*`, off until DNS exists), private datastore egress (`networkPolicy.datastoreEgress[]`) and the ESO `external-secrets.io/v1` ExternalSecret. The platform chart adds an opt-in `ClusterSecretStore` (AWS Secrets Manager via IRSA, or Vault) and an ExternalSecret for its worker/DR Secret. Keys and defaults: `infrastructure/helm/proctira-service/README.md` and `infrastructure/helm/proctira-platform/README.md`. Secret names: `docs/operations/secrets-inventory.md`.

## Object storage lifecycle

The storage adapters (`packages/shared/storage/src/adapters/s3-adapter.ts` and `minio-adapter.ts`) tag each object with `x-proctira-lifecycle` = `temporary`, `permanent` or `archive` (PRC-M366). Nothing expires until the bucket has a lifecycle configuration that filters on that tag. `infrastructure/ops/s3-object-lifecycle.json` is that configuration:

| Tag value   | Rule                                                                                                      |
| ----------- | --------------------------------------------------------------------------------------------------------- |
| `temporary` | expire after 7 days; on a versioned bucket, noncurrent versions expire 1 day after they become noncurrent |
| `archive`   | transition to `GLACIER_IR` after 30 days                                                                  |
| `permanent` | no rule (kept until the application deletes it)                                                           |

On a versioned bucket, `Expiration` only adds a delete marker and keeps the old version, so the `temporary` rule also carries `NoncurrentVersionExpiration`. Tag filters do not match delete markers; if marker count matters, add a separate bucket-wide rule with `ExpiredObjectDeleteMarker`.

Apply it to the application storage bucket (owner input `<BUCKET>`; not the backup bucket, which has its own Object Lock policy). `put-bucket-lifecycle-configuration` replaces the bucket's whole lifecycle configuration, so merge any existing rules first. The merge below keeps every existing rule except earlier `proctira-lifecycle-*` rules, which the file replaces:

```bash
if aws s3api get-bucket-lifecycle-configuration --bucket <BUCKET> > current-lifecycle.json; then
  jq -s '{Rules: ((.[0].Rules // []) | map(select(.ID | startswith("proctira-lifecycle-") | not))) + .[1].Rules}' \
    current-lifecycle.json infrastructure/ops/s3-object-lifecycle.json > merged-lifecycle.json
else
  # NoSuchLifecycleConfiguration: the bucket has no rules yet.
  cp infrastructure/ops/s3-object-lifecycle.json merged-lifecycle.json
fi
aws s3api put-bucket-lifecycle-configuration \
  --bucket <BUCKET> \
  --lifecycle-configuration file://merged-lifecycle.json
aws s3api get-bucket-lifecycle-configuration --bucket <BUCKET>
```

On MinIO, use `mc ilm rule add` with `--tags "x-proctira-lifecycle=temporary"` and `--expire-days 7` (and a transition tier for `archive`). `tools/scripts/__tests__/s3-lifecycle-policy.test.ts` keeps the policy's tag key and values in sync with the storage package. Live expiry is not verified in CI: it needs a real bucket.

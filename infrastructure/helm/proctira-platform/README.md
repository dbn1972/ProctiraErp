# ProctiraERP Platform Helm Chart

Helm chart for deploying the ProctiraERP Unified Platform on Kubernetes.

## Topology (W1-OPS-16)

**Canonical:** `topology.mode=in-process` — domains run inside `api-gateway`.
Backend `*Service` values default to `enabled: false` and stay disabled in
`values-production.yaml`.

**Non-prod / lab:** set `topology.mode=split` and enable individual
`studentService` / `assessmentService` / … only for experiments. Prefer the
per-service `proctira-service` chart + `deploy.yml` for production releases of
canonical deployables. See `docs/DEPLOYMENT_TOPOLOGY.md`.

## Prerequisites

- Kubernetes 1.25+
- Helm 3.10+
- NGINX Ingress Controller (for ingress)
- cert-manager (for TLS)
- metrics-server (for HPA)

## Installation

```bash
# Development
helm install proctira ./proctira-platform -f values-development.yaml -n proctira-dev --create-namespace

# Staging
helm install proctira ./proctira-platform -f values-staging.yaml -n proctira-staging --create-namespace

# Production
helm install proctira ./proctira-platform -f values-production.yaml -n proctira --create-namespace
```

## Upgrade

```bash
helm upgrade proctira ./proctira-platform -f values-production.yaml -n proctira
```

## Key Features

### Zero-Downtime Deployments (Req 20.5)

All services use a rolling update strategy with `maxUnavailable: 0` and
`maxSurge: 1`, ensuring at least the current number of pods remain available
during deployments.

### Horizontal Pod Autoscaling (Req 20.3)

Stateless API services (api-gateway, web, etl-worker) have HPA configured
to scale based on CPU and memory utilization. Scale-up is aggressive (60s
stabilization) while scale-down is conservative (300s stabilization) to
prevent flapping.

### Multi-Tenancy

The chart supports namespace-per-tenant isolation via the `multiTenancy`
values section. Tenant subdomains are resolved by the API Gateway and
routed through the shared ingress.

### Pod Disruption Budgets

Critical services have PDBs configured to ensure minimum availability
during voluntary disruptions (node drains, cluster upgrades).

## Configuration

See `values.yaml` for the full list of configurable parameters.

| Parameter                            | Description             | Default                                          |
| ------------------------------------ | ----------------------- | ------------------------------------------------ |
| `topology.mode`                      | `in-process` \| `split` | `in-process`                                     |
| `global.domain`                      | Platform domain         | `proctira.io`                                    |
| `global.environment`                 | Environment name        | `production`                                     |
| `dr.enabled`                         | Render DR CronJobs      | `false` (environment overlays enable explicitly) |
| `apiGateway.replicaCount`            | API Gateway replicas    | `2`                                              |
| `apiGateway.autoscaling.enabled`     | Enable HPA              | `true`                                           |
| `apiGateway.autoscaling.maxReplicas` | Max HPA replicas        | `10`                                             |
| `web.replicaCount`                   | Web frontend replicas   | `2`                                              |
| `ingress.enabled`                    | Enable ingress          | `true`                                           |
| `secrets.existingSecret`             | Use pre-created secret  | `""`                                             |

## Secrets Management

For production deployments, use one of:

- [external-secrets-operator](https://external-secrets.io/) — syncs from AWS Secrets Manager, Vault, etc.
- [sealed-secrets](https://sealed-secrets.netlify.app/) — encrypted secrets in Git

Set `secrets.existingSecret` to the name of your pre-created Secret resource.

### External Secrets Operator switch (Track 2)

Both switches are off by default, so default and `values-workers-only.yaml`
renders do not change.

| Values key                                                                       | Purpose                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `secretStore.enabled`, `secretStore.provider` (`aws` or `vault`)                 | Renders a `ClusterSecretStore` (`external-secrets.io/v1`, name `proctira-<environment>` unless `secretStore.name` is set) restricted to the release namespace, plus a token-less reader ServiceAccount `proctira-secrets-reader`.                                                                                                                                                              |
| `secretStore.aws.region`, `secretStore.aws.roleArn`                              | AWS Secrets Manager through IRSA: the role ARN is the ServiceAccount's `eks.amazonaws.com/role-arn` annotation. No static AWS keys.                                                                                                                                                                                                                                                            |
| `secretStore.vault.server`, `.path`, `.version`, `.auth.mountPath`, `.auth.role` | HashiCorp Vault KV (v2 by default) with Kubernetes auth bound to the reader ServiceAccount.                                                                                                                                                                                                                                                                                                    |
| `secrets.externalSecret.enabled`, `.remoteKey`                                   | Renders an `ExternalSecret` that writes `secrets.existingSecret` (for example `proctira-prod-secrets`). It copies only the keys the enabled templates read (workers: `DATABASE_URL`, `RABBITMQ_URL`, `KAFKA_BROKERS`, `REDIS_URL`; DR: `BACKUP_DATABASE_URL`, `BACKUP_AGE_RECIPIENT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `PHI_RETENTION_DATABASE_URL`) plus `secrets.externalSecret.extraKeys`. |
| `secrets.externalSecret.creationPolicy`                                          | `Owner` (default) or `Merge` to adopt a Secret that already exists.                                                                                                                                                                                                                                                                                                                            |

Every missing input (`roleArn`, `region`, `server`, `role`, `remoteKey`,
`existingSecret`, a store) fails the render. The names and sources of every
secret are in [`docs/operations/secrets-inventory.md`](../../../docs/operations/secrets-inventory.md);
rotation is in [`docs/runbooks/secret-rotation.md`](../../../docs/runbooks/secret-rotation.md).
ESO >= 0.16 is required for `external-secrets.io/v1`; set
`secretStore.apiVersion` / `secrets.externalSecret.apiVersion` to
`external-secrets.io/v1beta1` only for an older operator.

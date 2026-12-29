# Secrets inventory (names only)

This file lists every secret and secret-adjacent setting the production
deploy paths use: where each one comes from, whether it is required, how it
rotates and which runbook section covers it. It contains **names only**. Never
add a value, an example value or a fragment of one. `tools/scripts/check-secrets-inventory.mjs`
(run by `tools/scripts/helm-template-check.sh` in CI) fails when a name the
charts or the gateway allowlist use, a `secrets.*` name of `deploy.yml` or
`rollback.yml`, or a store-selecting variable (`WORKFLOW_VARS` in the checker)
is missing here, or when this file contains anything value-shaped. Other
workflow `vars.*` are plain settings and may be listed but are not required.

## Sources

| Short name                 | Meaning                                                                                                                                                                                                                                                                             |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SM shared                  | AWS Secrets Manager (or Vault) object `proctira/<env>/shared`, read property by property by the thin chart's ExternalSecret (`externalSecret.sharedRemoteKey`, set by `deploy.yml`). Only the keys in `externalSecret.serviceKeys.<service>` are copied into a workload (PRC-M279). |
| SM platform                | Provider object named by `secrets.externalSecret.remoteKey` in `infrastructure/helm/proctira-platform/values-<env>.yaml`, materialised as `secrets.existingSecret` (`proctira-prod-secrets` in production). Without the switch the operator creates that Secret by hand.            |
| GH env secret / GH env var | GitHub Environment (`staging`, `production`) secret or variable read by `.github/workflows/deploy.yml` or `rollback.yml`.                                                                                                                                                           |
| k8s Secret                 | A Kubernetes Secret created by the operator (for example `proctira-metrics`).                                                                                                                                                                                                       |
| Operator                   | Kept outside the cluster by the operator (workstation, vault, password manager).                                                                                                                                                                                                    |
| kustomize ES               | `infrastructure/k8s/overlays/<env>/external-secret.yaml`, one remote key per secret (`proctira/<env>/<kebab-name>`).                                                                                                                                                                |

## Rotation classes

| Class                      | Meaning                                                                                                                                    | Runbook                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| R1 dual-key                | Old and new value are accepted together during the change; no user impact.                                                                 | [JWT dual key](../runbooks/secret-rotation.md#jwt-dual-key)                 |
| R2 restart                 | Replace the value, then a rolling restart. Brief reconnects or one re-login at most.                                                       | [Restart rotation](../runbooks/secret-rotation.md#restart-rotation)         |
| R3 invalidates outstanding | No previous-key reader exists. Links, challenges or artifacts signed with the old value stop verifying at rotation.                        | [Signing secrets](../runbooks/secret-rotation.md#signing-secrets)           |
| R4 data key                | Encrypts stored data. Changing the key material without re-encryption makes existing data unreadable. Do not rotate the material in place. | [Data encryption keys](../runbooks/secret-rotation.md#data-encryption-keys) |
| R5 coordinated             | Two parties must change together (provider dashboard plus app, or workload plus scraper).                                                  | the row's own section                                                       |

## api-gateway (thin chart `proctira-service`, SM shared)

Required: `externalSecret.serviceKeys.api-gateway` in `infrastructure/helm/proctira-service/values.yaml`. A missing property fails ESO sync and the rollout.

| Name                              | Required                                                               | Class                                         | Runbook                                                                           |
| --------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------- |
| `DATABASE_URL`                    | required (runtime role `proctira_app`, NOSUPERUSER NOBYPASSRLS)        | R2                                            | [database-role-passwords](../runbooks/secret-rotation.md#database-role-passwords) |
| `REDIS_URL`                       | required                                                               | R2                                            | [restart-rotation](../runbooks/secret-rotation.md#restart-rotation)               |
| `KAFKA_BROKERS`                   | required                                                               | R2                                            | [restart-rotation](../runbooks/secret-rotation.md#restart-rotation)               |
| `RABBITMQ_URL`                    | required                                                               | R2                                            | [restart-rotation](../runbooks/secret-rotation.md#restart-rotation)               |
| `JWT_SECRET`                      | required                                                               | R1                                            | [jwt-dual-key](../runbooks/secret-rotation.md#jwt-dual-key)                       |
| `JWT_SECRET_PREVIOUS`             | required property (may be empty outside a rotation)                    | R1                                            | [jwt-dual-key](../runbooks/secret-rotation.md#jwt-dual-key)                       |
| `COOKIE_SECRET`                   | required                                                               | R2 (users sign in again)                      | [restart-rotation](../runbooks/secret-rotation.md#restart-rotation)               |
| `PHI_ENCRYPTION_KEY`              | required property; production reads PHI keys through KMS (`PHI_KMS_*`) | R4                                            | [data-encryption-keys](../runbooks/secret-rotation.md#data-encryption-keys)       |
| `S3_ACCESS_KEY`                   | required                                                               | R2                                            | [restart-rotation](../runbooks/secret-rotation.md#restart-rotation)               |
| `S3_SECRET_KEY`                   | required                                                               | R2                                            | [restart-rotation](../runbooks/secret-rotation.md#restart-rotation)               |
| `KEYCLOAK_CLIENT_SECRET`          | required                                                               | R5                                            | [keycloak-client-secrets](../runbooks/secret-rotation.md#keycloak-client-secrets) |
| `KEYCLOAK_ADMIN_CLIENT_SECRET`    | required                                                               | R5                                            | [keycloak-client-secrets](../runbooks/secret-rotation.md#keycloak-client-secrets) |
| `SCHOLARSHIP_DOC_URL_SECRET`      | required                                                               | R3                                            | [signing-secrets](../runbooks/secret-rotation.md#signing-secrets)                 |
| `TRANSCRIPT_SIGNING_SECRET`       | required (unless KMS signing is configured)                            | R3                                            | [signing-secrets](../runbooks/secret-rotation.md#signing-secrets)                 |
| `SIS_BOARD_EXPORT_SIGNING_SECRET` | required                                                               | R3                                            | [signing-secrets](../runbooks/secret-rotation.md#signing-secrets)                 |
| `REPORT_DOWNLOAD_SIGNING_SECRET`  | required                                                               | R3                                            | [signing-secrets](../runbooks/secret-rotation.md#signing-secrets)                 |
| `LMS_FILE_SIGNING_SECRET`         | required                                                               | R3                                            | [signing-secrets](../runbooks/secret-rotation.md#signing-secrets)                 |
| `ADMISSIONS_OFFER_SIGNING_SECRET` | required                                                               | R3                                            | [signing-secrets](../runbooks/secret-rotation.md#signing-secrets)                 |
| `REGISTRATION_CHALLENGE_SECRET`   | required                                                               | R3 (open bot challenges fail; visitors retry) | [signing-secrets](../runbooks/secret-rotation.md#signing-secrets)                 |
| `ETL_CONNECTOR_SECRET_KEY`        | required                                                               | R4                                            | [data-encryption-keys](../runbooks/secret-rotation.md#data-encryption-keys)       |
| `WEBHOOK_SIGNING_KMS_KEY_ID`      | required (KMS key identifier, not key material)                        | R5                                            | [data-encryption-keys](../runbooks/secret-rotation.md#data-encryption-keys)       |

Optional (`externalSecret.optionalServiceKeys.api-gateway`): not rendered. When a cluster turns the feature on, move the names into `serviceKeys` in that environment's values file and add the properties to SM shared first.

| Name                             | Used when                                                 | Class | Runbook                                                                           |
| -------------------------------- | --------------------------------------------------------- | ----- | --------------------------------------------------------------------------------- |
| `PHI_KMS_KEY_ID`                 | PHI envelope in KMS mode (production)                     | R4    | [data-encryption-keys](../runbooks/secret-rotation.md#data-encryption-keys)       |
| `PHI_KMS_WRAPPED_ROOT_KEY`       | PHI envelope in KMS mode (production)                     | R4    | [data-encryption-keys](../runbooks/secret-rotation.md#data-encryption-keys)       |
| `TRANSCRIPT_SIGNING_KMS_KEY_REF` | transcript signing through KMS                            | R5    | [data-encryption-keys](../runbooks/secret-rotation.md#data-encryption-keys)       |
| `TRANSCRIPT_SIGNING_KEY_ID`      | transcript signing through KMS                            | R5    | [data-encryption-keys](../runbooks/secret-rotation.md#data-encryption-keys)       |
| `POSTGRES_READ_REPLICA_URL`      | read replica configured                                   | R2    | [database-role-passwords](../runbooks/secret-rotation.md#database-role-passwords) |
| `KAFKA_SASL_USERNAME`            | Kafka SASL                                                | R2    | [restart-rotation](../runbooks/secret-rotation.md#restart-rotation)               |
| `KAFKA_SASL_PASSWORD`            | Kafka SASL                                                | R2    | [restart-rotation](../runbooks/secret-rotation.md#restart-rotation)               |
| `RAZORPAY_KEY_SECRET`            | live PSP (`RAZORPAY_KEY_ID` set; owner input)             | R5    | [psp-and-provider-keys](../runbooks/secret-rotation.md#psp-and-provider-keys)     |
| `RAZORPAY_WEBHOOK_SECRET`        | live PSP webhooks (owner input)                           | R5    | [psp-and-provider-keys](../runbooks/secret-rotation.md#psp-and-provider-keys)     |
| `MSG91_AUTH_KEY`                 | live SMS, `PROVIDER_MODE=live` (owner input)              | R5    | [psp-and-provider-keys](../runbooks/secret-rotation.md#psp-and-provider-keys)     |
| `FCM_PRIVATE_KEY`                | live push, `PROVIDER_MODE=live` (owner input)             | R5    | [psp-and-provider-keys](../runbooks/secret-rotation.md#psp-and-provider-keys)     |
| `FCM_CLIENT_EMAIL`               | live push (service-account identity, paired with the key) | R5    | [psp-and-provider-keys](../runbooks/secret-rotation.md#psp-and-provider-keys)     |
| `AWS_ACCESS_KEY_ID`              | live SES email, `PROVIDER_MODE=live` (owner input)        | R5    | [psp-and-provider-keys](../runbooks/secret-rotation.md#psp-and-provider-keys)     |
| `AWS_SECRET_ACCESS_KEY`          | live SES email, paired with the key id (owner input)      | R5    | [psp-and-provider-keys](../runbooks/secret-rotation.md#psp-and-provider-keys)     |
| `AWS_SESSION_TOKEN`              | live SES email with temporary credentials (optional)      | R5    | [psp-and-provider-keys](../runbooks/secret-rotation.md#psp-and-provider-keys)     |
| `OTEL_EXPORTER_OTLP_HEADERS`     | OTLP collector needs auth headers (ops input)             | R2    | [restart-rotation](../runbooks/secret-rotation.md#restart-rotation)               |

SES live email (`loadSesConfigFromEnv` in `packages/backend/notification/src/live-channel-senders.ts`)
signs with static keys only; it has no IRSA path. It also needs the plain
settings `SES_REGION` and `SES_FROM_ADDRESS` (`env.SES_REGION`, `env.SES_FROM_ADDRESS`
in `infrastructure/helm/proctira-service/values-production.yaml`). Static
`AWS_*` keys in the gateway env take precedence over the pod IAM role (IRSA)
for every AWS SDK client that uses the default credential chain, for example
the PHI KMS client (`packages/backend/health/src/aws-kms-phi-client.ts`) and
the S3 adapter when no S3 keys are passed. The IAM principal behind the SES
keys then needs those permissions too, or KMS/S3 calls fail after the switch.

Names the gateway reads that deliberately do **not** come from SM shared
(`NOT_FROM_SHARED_BUNDLE` in `tools/scripts/check-gateway-secret-allowlist.mjs`;
each has a recorded reason there):
`SQS_ACCESS_KEY_ID`, `SQS_SECRET_ACCESS_KEY`, `INSTALL_TOKEN`, `TEST_DATABASE_URL`,
`PHI_KMS_STUB_SECRET`, `WEBHOOK_SIGNING_KMS_STUB_SECRET`, `ALLOW_WEBHOOK_KMS_STUB`,
`PHI_KMS_CLIENT`, `PHI_KMS_REGION`, `PHI_KMS_KEY_VERSION`, `WEBHOOK_SIGNING_KMS_CLIENT`,
`WEBHOOK_SIGNING_KMS_REGION`, `S3_SSE_KMS_KEY_ID`. The static AWS keys for
SES are optional allowlist keys (above), not exceptions.

## Workers and DR (platform chart `proctira-platform`, SM platform or hand-made Secret)

The workers and DR CronJobs read single keys (`secretKeyRef`) from
`secrets.existingSecret`; none uses `envFrom`. With
`secrets.externalSecret.enabled` the chart copies exactly the keys below
(`proctira.platformSecretKeys`).

| Name                         | Reader                                                | Required                                   | Class | Runbook                                                                           |
| ---------------------------- | ----------------------------------------------------- | ------------------------------------------ | ----- | --------------------------------------------------------------------------------- |
| `DATABASE_URL`               | etl-worker, exam-document-worker (runtime role)       | required                                   | R2    | [database-role-passwords](../runbooks/secret-rotation.md#database-role-passwords) |
| `RABBITMQ_URL`               | etl-worker, exam-document-worker                      | required                                   | R2    | [restart-rotation](../runbooks/secret-rotation.md#restart-rotation)               |
| `KAFKA_BROKERS`              | etl-worker                                            | optional key ref                           | R2    | [restart-rotation](../runbooks/secret-rotation.md#restart-rotation)               |
| `REDIS_URL`                  | etl-worker                                            | optional key ref                           | R2    | [restart-rotation](../runbooks/secret-rotation.md#restart-rotation)               |
| `JWT_SECRET`                 | etl-worker (verifies gateway tokens, PRC-M030)        | required (same value as the gateway's)     | R1    | [jwt-dual-key](../runbooks/secret-rotation.md#jwt-dual-key)                       |
| `JWT_SECRET_PREVIOUS`        | etl-worker (rotation window)                          | SM property (may be empty); optional ref   | R1    | [jwt-dual-key](../runbooks/secret-rotation.md#jwt-dual-key)                       |
| `BACKUP_DATABASE_URL`        | pg-backup CronJob (BYPASSRLS role `proctira_backup`)  | required when DR backup is on              | R2    | [database-role-passwords](../runbooks/secret-rotation.md#database-role-passwords) |
| `PHI_RETENTION_DATABASE_URL` | phi-retention CronJob (role `proctira_phi_retention`) | required when retention is on              | R2    | [database-role-passwords](../runbooks/secret-rotation.md#database-role-passwords) |
| `BACKUP_AGE_RECIPIENT`       | pg-backup CronJob (age public key)                    | required in production                     | R4    | [backup-age-keys](../runbooks/secret-rotation.md#backup-age-keys)                 |
| `S3_ACCESS_KEY`              | pg-backup offsite copy                                | required in production (`optional: false`) | R2    | [restart-rotation](../runbooks/secret-rotation.md#restart-rotation)               |
| `S3_SECRET_KEY`              | pg-backup offsite copy                                | required in production (`optional: false`) | R2    | [restart-rotation](../runbooks/secret-rotation.md#restart-rotation)               |

A full-platform install (not the CI path) also envFroms the platform Secret
into its api-gateway; the chart-managed Secret then carries `COOKIE_SECRET`
and `KEYCLOAK_CLIENT_SECRET` as well (list them in
`secrets.externalSecret.extraKeys`; `JWT_SECRET` is already copied for the
etl-worker).

The etl-worker also reads `METRICS_BEARER_TOKEN` from the `proctira-metrics`
Secret (`metrics.bearerTokenSecret` in the platform chart), the same Secret
as the thin chart (PRT-T02-4).

`BACKUP_AGE_IDENTITY` (the age private key that decrypts backups) is
**Operator** only: it is used by `tools/scripts/backup-crypto.sh` during a
restore (or `BACKUP_AGE_IDENTITY_FILE`) and is never stored in the cluster.

## Edge apps (thin chart)

| Name                       | App                                  | Source                                                                                  | Required                                                     | Class | Runbook                                                                       |
| -------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ----- | ----------------------------------------------------------------------------- |
| `METRICS_BEARER_TOKEN`     | api-gateway, etl-worker (`/metrics`) | k8s Secret `proctira-metrics`, key `token`, in the workload and `monitoring` namespaces | required in staging/production                               | R5    | [metrics-bearer-token](../runbooks/secret-rotation.md#metrics-bearer-token)   |
| `CONTACT_WEBHOOK_URL`      | public-website                       | SM shared, `externalSecret.serviceKeys.public-website` (may carry a token)              | required in production (`/api/ready` answers 503 without it) | R5    | [psp-and-provider-keys](../runbooks/secret-rotation.md#psp-and-provider-keys) |
| `INSTALL_BOOTSTRAP_SECRET` | install-wizard                       | Operator, one-off install                                                               | required to start an install                                 | R2    | [restart-rotation](../runbooks/secret-rotation.md#restart-rotation)           |

web, registration-portal and admin-console have an empty `serviceKeys` list:
they get no ExternalSecret and no secret `envFrom`.

## Deploy pipeline (GitHub Environments)

| Name                       | Kind                                  | Used by                                                             | Class | Runbook                                                                           |
| -------------------------- | ------------------------------------- | ------------------------------------------------------------------- | ----- | --------------------------------------------------------------------------------- |
| `REGISTRY_USERNAME`        | GH env secret                         | deploy.yml, rollback.yml (image push/pull)                          | R2    | [deploy-credentials](../runbooks/secret-rotation.md#deploy-credentials)           |
| `REGISTRY_PASSWORD`        | GH env secret                         | deploy.yml, rollback.yml                                            | R2    | [deploy-credentials](../runbooks/secret-rotation.md#deploy-credentials)           |
| `MIGRATOR_DATABASE_URL`    | GH env secret                         | deploy.yml migrate-database job (table-owning role `proctira`)      | R2    | [database-role-passwords](../runbooks/secret-rotation.md#database-role-passwords) |
| `DATABASE_URL`             | GH env secret                         | deploy.yml runtime-role gate (must be `proctira_app`)               | R2    | [database-role-passwords](../runbooks/secret-rotation.md#database-role-passwords) |
| `KUBECONFIG`               | GH env secret                         | deploy.yml, rollback.yml                                            | R2    | [deploy-credentials](../runbooks/secret-rotation.md#deploy-credentials)           |
| `SLACK_WEBHOOK_URL`        | GH env secret (also Alertmanager env) | deploy.yml notifications                                            | R5    | [alerting-receivers](../runbooks/secret-rotation.md#alerting-receivers)           |
| `TURBO_TOKEN`              | GH secret                             | remote cache for builds                                             | R2    | [deploy-credentials](../runbooks/secret-rotation.md#deploy-credentials)           |
| `EXTERNAL_SECRET_STORE`    | GH env var (not secret)               | deploy.yml: ClusterSecretStore name; deploy fails closed when unset | n/a   | [deploy-credentials](../runbooks/secret-rotation.md#deploy-credentials)           |
| `PLATFORM_EXISTING_SECRET` | GH env var (not secret)               | deploy.yml: platform Secret name (`proctira-prod-secrets`)          | n/a   | [deploy-credentials](../runbooks/secret-rotation.md#deploy-credentials)           |
| `CONTAINER_REGISTRY`       | GH env var (not secret)               | image repository host                                               | n/a   | n/a                                                                               |
| `IMAGE_NAMESPACE`          | GH env var (not secret)               | image repository owner                                              | n/a   | n/a                                                                               |
| `TURBO_TEAM`               | GH var (not secret)                   | remote cache team                                                   | n/a   | n/a                                                                               |

## Alerting receivers (`infra/observability/render-alertmanager.sh`)

| Name                         | Required                                | Class         | Runbook                                                                 |
| ---------------------------- | --------------------------------------- | ------------- | ----------------------------------------------------------------------- |
| `ALERT_EMAIL_TO`             | required (default receiver)             | n/a (address) | [alerting-receivers](../runbooks/secret-rotation.md#alerting-receivers) |
| `ALERT_SMTP_FROM`            | optional                                | n/a (address) | [alerting-receivers](../runbooks/secret-rotation.md#alerting-receivers) |
| `ALERT_SMTP_SMARTHOST`       | optional                                | n/a (host)    | [alerting-receivers](../runbooks/secret-rotation.md#alerting-receivers) |
| `PAGERDUTY_INTEGRATION_KEY`  | optional (critical falls back to email) | R5            | [alerting-receivers](../runbooks/secret-rotation.md#alerting-receivers) |
| `SLACK_WEBHOOK_URL`          | optional (warning falls back to email)  | R5            | [alerting-receivers](../runbooks/secret-rotation.md#alerting-receivers) |
| `SLACK_SECURITY_WEBHOOK_URL` | optional                                | R5            | [alerting-receivers](../runbooks/secret-rotation.md#alerting-receivers) |

## Where secrets must never appear

- Helm values files, kustomize bases and any file in Git. The thin chart refuses
  a plaintext `METRICS_BEARER_TOKEN` in production values (W1-SEC-07).
- Container images. Dockerfiles set only non-secret `ENV` defaults. No CI job
  scans built images for secrets today; the 2026-11-29 production-readiness
  run scanned the main-built images once with gitleaks: 0 leaks. `next build`
  writes per-build Next.js preview-mode keys into `.next`; no app uses draft or
  preview mode, and a rebuild replaces them.
- Logs. The shared logger redacts credential paths
  (`packages/shared/logging/src/logger.ts`); `/api/ready` returns setting names only.

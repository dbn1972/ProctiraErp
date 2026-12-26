# Go-live checklist (cutover, legacy data migration, hypercare)

**Owner:** release owner + the owner's project lead. **Cutover date:** `<GO_LIVE_DATE>`
(owner input; also sets `dr.backup.offsite.objectLock.governanceUntil` = go-live + 30 days
in `infrastructure/helm/proctira-platform/values-production.yaml`).

## 1. T-14 days — readiness

- [ ] Owner inputs filled (the "Owner inputs" checklist of the production-readiness report):
      provider keys, DNS/TLS, AWS account/VPC CIDRs, secrets manager, backup bucket, GitHub
      org and branch protection, on-call names, DPO/legal approver.
- [ ] Production cluster built; `deploy.yml` has deployed the go-live SHA to **staging** and
      then **production** (staging-first is enforced for manual production deploys).
- [ ] First production install ran against an empty database (`predeploy-backup` summary:
      "not needed (fresh database)"); the next deploy shows a pre-deploy backup artifact.
- [ ] Release rehearsal passed on the go-live candidate (`bash tools/scripts/prod-rehearsal/run.sh`;
      downtime, rollback and restore figures in [release-rehearsal](./release-rehearsal.md)).
- [ ] `restore-drill.yml` green, including `restore-drill-volume`, within the last 7 days.
- [ ] Alerts route to the on-call (test page sent and acknowledged); SLO dashboard live.
- [ ] Incident roles and comms channels set ([incident response](../runbooks/incident-response.md)).
- [ ] DPDP breach procedure approved by the legal owner.
- [ ] Keycloak-sent password-reset and invite emails (X3, D-UFG-06/07/08): the gateway has
      `KEYCLOAK_ADMIN_URL`, `KEYCLOAK_ADMIN_CLIENT_ID` and `KEYCLOAK_ADMIN_CLIENT_SECRET` from
      the secret store; that client is confidential, service-account only, and holds the
      realm-management roles `view-users` and `manage-users` only, with the `kc-admin-api` default client scope on Keycloak 26.8+; the realm SMTP is the real
      mail provider. Without them reset requests still answer 202 and send nothing, and
      invites answer `emailSent: false`. With them, invites answer `emailSent: true` (accepted
      for delivery) before Keycloak is called; refusals and failures are logged as
      `invite email processed (X3)` outcome codes only.
- [ ] Forgot-password per-IP limit behind the web BFF (X3 B1): `web` and `api-gateway` both get
      the same `BFF_CLIENT_IP_HMAC_KEY` (at least 32 characters) from the secret store, so each
      browser IP has its own bucket. Without it every web user shares the web server's bucket
      (5 requests per 15 minutes). The web edge proxy must set `X-Forwarded-For` to the client
      address (the BFF signs the last entry).
- [ ] Absence-alert SMS (X2, D-UFG-04/05) is off until each school sets
      `absenceAlertSmsTemplateId` in its attendance settings (`PUT /api/v1/attendance/settings`)
      with an SMS template it owns (DLT-registered for MSG91 in India). Guardians receive it
      only after turning on attendance SMS in their own notification preferences (default off).

## 2. Single-node compose (only if a school runs the single-node posture)

Secrets live in an env file outside the repo (`/etc/proctira/compose.env`, mode 0600). Every
variable the production overlay requires (`${VAR:?}`) must be set: `POSTGRES_PASSWORD`,
`MIGRATOR_PASSWORD`, `APP_ROLE_PASSWORD`, `REDIS_PASSWORD`, `RABBITMQ_DEFAULT_PASS`,
`MINIO_ROOT_PASSWORD`, `KEYCLOAK_ADMIN`, `KEYCLOAK_ADMIN_PASSWORD`, `KEYCLOAK_HOSTNAME`,
`KEYCLOAK_DB_PASSWORD`, `DATABASE_URL`, `REDIS_URL`, `RABBITMQ_URL`, `JWT_SECRET`,
`COOKIE_SECRET`, `CORS_ORIGINS`, `TRUSTED_PROXY_CIDRS`, `S3_ENDPOINT`, `S3_REGION`,
`S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `KEYCLOAK_ISSUER`, `KEYCLOAK_CLIENT_SECRET`,
`KEYCLOAK_REDIRECT_URI`, `NEXT_PUBLIC_WEB_URL`, `GATEWAY_URL`, `KEYCLOAK_REALM_FILE`.

`KEYCLOAK_REALM_FILE` is the realm Keycloak imports on first start: a copy of
`infra/keycloak/proctira-realm.json` with its `users` removed (the export carries the
`india-admin` development user and password), the `proctira-gateway` client `secret` set to
`KEYCLOAK_CLIENT_SECRET`, and the production redirect URI and web origins. Keep it outside the
repo with the env file (mode 0600, readable by the Keycloak container user, uid 1000).
Keep the realm's brute-force detection on (`bruteForceProtected: true`, `permanentLockout:
false`, `failureFactor: 10`, as in the repo realm). Keycloak imports the file only on first
start, so for a realm that already exists check Realm settings → Security defenses → Brute force
detection in the admin console (AIT-T09-003).

```bash
docker compose -f docker-compose.yml -f infrastructure/docker/docker-compose.production.yml \
  --env-file /etc/proctira/compose.env config -q     # fails on any missing variable
```

The overlay keeps datastores unpublished, binds apps to 127.0.0.1 (put the TLS reverse proxy
in front), runs Keycloak `start`, disables sandbox providers and Kafka auto-create.

## 3. Legacy data migration (if the school comes from another system)

Tooling: `tools/migrations` (`@proctira/migrations`, MySQL → PostgreSQL). Build once, then run
the stages; each stage is idempotent and writes a report.

```bash
pnpm --filter @proctira/migrations run build
pnpm --filter @proctira/migrations run migrate:bulk          # pgloader bulk copy into staging
pnpm --filter @proctira/migrations run migrate:transform     # map legacy rows to the Proctira schema
pnpm --filter @proctira/migrations run migrate:uuids         # stable UUIDs for legacy ids
pnpm --filter @proctira/migrations run migrate:tenant        # assign tenant_id
pnpm --filter @proctira/migrations run migrate:constraints   # FK / CHECK validation
pnpm --filter @proctira/migrations run migrate:validate      # row counts and checksums vs source
pnpm --filter @proctira/migrations run migrate:report        # sign-off report
pnpm --filter @proctira/migrations run migrate:cdc-sync      # catch-up of changes since the bulk copy
pnpm --filter @proctira/migrations run migrate:signoff       # record the school's sign-off
pnpm --filter @proctira/migrations run migrate:purge-staging # drop staging data after sign-off
```

(`pnpm --filter @proctira/migrations run migrate:all` runs the pipeline end to end; the
package's tests run in CI job `migrations-tools`.)

Rules:

- Run a full dress rehearsal on staging with a copy of the legacy database; the school
  signs off the `migrate:report` counts before production.
- After any set-based load, `ANALYZE` the loaded tables before joins in the same window
  (the 308 plan finding, `c/l091-308.md` in the release evidence: 20x–150x slower joins on
  unanalysed tables).
- Personal data in the legacy dump is handled under the DPDP procedure: encrypted at rest,
  deleted from staging after sign-off (`migrate:purge-staging`).

## 4. Cutover plan (T-0)

| Time (IST) | Step                                                                                                                                                  | Owner                 | Done |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ---- |
| T-48 h     | Announce the freeze and the cutover window to schools                                                                                                 | comms                 | [ ]  |
| T-2 h      | Freeze: legacy system read-only; no deploys except the go-live SHA                                                                                    | release owner         | [ ]  |
| T-90 min   | Final CDC sync (`migrate:cdc-sync`) and `migrate:validate`; counts match                                                                              | data lead             | [ ]  |
| T-60 min   | Final backup: Actions → Deploy for the go-live SHA (runs `predeploy-backup`) or `bash tools/scripts/predeploy-backup.sh`; note the artifact           | release owner         | [ ]  |
| T-45 min   | Migrate + deploy (`deploy.yml`); verify checklist ([release §3](../runbooks/release.md#3-verify-checklist-within-15-minutes-of-the-deploy-finishing)) | release owner         | [ ]  |
| T-20 min   | Smoke per school: login, attendance mark, fee view/pay (sandbox off), report card view                                                                | school champions      | [ ]  |
| T-0        | **DNS switch** to the production ingress (owner input: zone, records, TTL lowered to 60 s at T-48 h)                                                  | owner                 | [ ]  |
| T+15 min   | External checks from outside the VPC; certificate valid; alerts quiet                                                                                 | on-call               | [ ]  |
| T+30 min   | **Go / no-go decision point** (below)                                                                                                                 | release owner + owner | [ ]  |

**Rollback decision point (T+30 min):** roll back if any of: a SEV1/SEV2 open; login or
attendance failing for any school; data validation mismatch. Rollback = DNS back to the
legacy system (still read-only, so no data diverged), keep production running for analysis,
reschedule. After T+24 h the legacy system is no longer authoritative and rollback means
the normal [release rollback](../runbooks/release.md#4-rollback) plus restore.

## 5. Hypercare (2 weeks from go-live)

- Daily triage 09:30 IST: new incidents, error-budget burn, support tickets, slow queries
  (top 10 by total time), queue depths; owner + engineering + school champions.
- Watch the SLO dashboard (PR (b): login, attendance, fees payment, report cards) and the
  alerts in `infra/observability/alerts/`; any SEV1/SEV2 gets a postmortem.
- On-call doubled (primary + secondary engineer awake for the first 72 h of the school day).
- Freeze on non-fix deploys for the first 5 school days; fixes go through `deploy.yml`
  (staging first).
- Exit criteria: 5 consecutive school days without SEV1/SEV2, error budget within target,
  backlog of hypercare tickets triaged. Record the exit in the release ticket.

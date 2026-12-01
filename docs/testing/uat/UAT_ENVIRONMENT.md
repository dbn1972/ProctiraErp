# UAT environment on the EC2 host

Status: deployed and smoke-tested on commit `6ede559a` (30 Nov 2026; first deploy `219093a4`, 21 Nov 2026). Release-plan row E3 is **PARTIAL** (MET 8, UNMET 1, EXTERNALLY_BLOCKED 5); the unmet and owner-blocked items are listed in "Smoke results (E3 evidence)" and in `docs/testing/uat/UAT_RELEASE_PLAN.md` row E3.

This page describes the ProctiraERP UAT stack that runs on the shared EC2 build host: what is deployed, how to reach it, the role users, and how to redeploy, reset, back up, restore and tear it down. It names secrets only. Every value lives in the host-only secrets folder.

## Architecture

The stack is the repository's canonical single-host topology (`docker-compose.yml`, W1-OPS-16): every backend domain runs as a Fastify plugin inside one `api-gateway` container, next to the Next.js apps, the two workers and the datastores. One overlay, `infrastructure/uat-ec2/docker-compose.uatenv.yml`, adapts it to this host:

- compose project `proctira-uatenv`, so containers are `proctira-uatenv-<service>-1` and volumes are `proctira-uatenv_*`;
- every published port is on `127.0.0.1` inside 29000-29099; Redis, AMQP, Kafka and the MinIO API are not published;
- production images built locally from the Release workflow Dockerfiles (`infrastructure/docker/Dockerfile.*`, `workers/exam-document/Dockerfile`), tagged `proctira/<service>:uatenv-<sha12>`, never pushed. `NODE_ENV=production`; the gateway runs its `dist/server.js` bundle and the Next.js apps run their standalone `server.js`;
- CPU and memory limits on every service (about 5.4 CPU and 10.6 GB for the core set);
- Keycloak in production mode (`start --import-realm`) on its own `keycloak` Postgres database;
- one nginx reverse proxy (`proxy`, `nginxinc/nginx-unprivileged`, digest-pinned) on `127.0.0.1:29080` with host-based routing. It has the fixed network address `UATENV_PROXY_IP` (`172.29.90.250`), overwrites `X-Forwarded-For` with the peer address, and is the only proxy the gateway trusts (`TRUSTED_PROXY_CIDRS=172.29.90.250/32`), so a client-supplied `X-Forwarded-For` never becomes the gateway's client IP;
- json-file logs, 20 MB x 5 files per container;
- MinIO serves TLS from a UAT-internal CA, because the gateway's MinIO adapter refuses plaintext in production (PRC-M542); the gateway trusts the CA through `NODE_EXTRA_CA_CERTS`;
- a stop-gap image layer for UATENV-D01 (see "Defects found while deploying").

The running stack depends only on the host folder `UATENV_HOME` (`/home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-uat-environment-ec2`), never on a git worktree:

| Path under `UATENV_HOME`      | Contents                                                                                                                   |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `runtime/releases/<sha>/`     | source of the deployed commit (`git archive`), the image build context and host `pnpm` tree                                |
| `runtime/current`             | symlink to the deployed release                                                                                            |
| `runtime/tooling/`            | copy of `tools/scripts/uatenv/` and `infrastructure/uat-ec2/` the stack and timer use                                      |
| `runtime/generated/nginx/`    | rendered proxy config (no secrets)                                                                                         |
| `runtime/generated/tls/`      | UAT-internal CA and MinIO certificates, public parts only (used by MinIO and api-gateway)                                  |
| `runtime/bin/`                | `gpg` and `gpg-agent` from the signed Amazon Linux `gnupg2` package, used by backup and restore (see "Backup and restore") |
| `runtime/state/deployed.json` | deployed SHA, image tag, time, services, CI run                                                                            |
| `runtime/logs/`               | deploy, build, migration, backup and drill logs                                                                            |
| `secrets/` (mode 700)         | env files, rendered realm, role-user credentials, backup gpg key (files mode 600)                                          |
| `backups/` (mode 700)         | encrypted nightly dumps                                                                                                    |
| `evidence/`                   | health summaries and restore-drill results                                                                                 |

## Deployed commit

| Item          | Value                                                                                                                                                                                          |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Commit        | `6ede559a2bd867b03213a61641bca8874005e844` (PR #828, the `origin/main` tip with a green push CI when the deploy started, 30 Nov 2026 15:06 UTC); UAT seed and user linking re-applied after it |
| CI push run   | [CI 46430378596](https://github.com/dbn1972/ProctiraErp/actions/runs/46430378596)                                                                                                              |
| Image tag     | `uatenv-6ede559a2bd8`, deployed 2026-11-30T15:25:55Z (`runtime/state/deployed.json`)                                                                                                           |
| Previous      | `c8e2bb2709a307c80804a5bba0a25b0e4bade946`, kept for rollback                                                                                                                                  |
| Secondary set | deployed with `--with-secondary`: public-website, admin-console, developer-portal and install-wizard, all healthy                                                                              |

## Services, ports and health endpoints

All host ports bind to `127.0.0.1`.

| Service                      | Host port -> container       | Health endpoint                            | CPU / memory |
| ---------------------------- | ---------------------------- | ------------------------------------------ | ------------ |
| proxy (nginx)                | 29080 -> 29080               | `GET /__uatenv_proxy_health`               | 0.2 / 128m   |
| postgres (PostGIS 16)        | 29010 -> 5432                | `pg_isready`                               | 1.0 / 3g     |
| redis (requirepass)          | not published                | `redis-cli ping` with `REDISCLI_AUTH`      | 0.25 / 256m  |
| rabbitmq                     | 29012 -> 15672 (UI)          | `rabbitmq-diagnostics -q ping`             | 0.25 / 512m  |
| kafka (KRaft)                | not published                | `kafka-broker-api-versions`                | 0.5 / 1g     |
| minio (digest-pinned, #708)  | 29016 -> 9001 (UI)           | `/minio/health/live`                       | 0.25 / 256m  |
| keycloak 26                  | 29020 -> 8080, 29021 -> 9000 | `:29021/health/ready`                      | 0.75 / 1280m |
| api-gateway                  | 29030 -> 3000                | `/health`, `/health/live`, `/health/ready` | 1.0 / 2g     |
| web                          | 29031 -> 3001                | `/api/health`                              | 0.5 / 1g     |
| registration-portal          | 29032 -> 3002                | `/api/health`                              | 0.3 / 512m   |
| etl-worker                   | 29040 -> 3010                | `/health/ready`                            | 0.2 / 384m   |
| exam-document-worker         | 29041 -> 3025                | `/health/ready`                            | 0.2 / 384m   |
| public-website (secondary)   | 29033 -> 3003                | `/api/health`                              | 0.15 / 384m  |
| admin-console (secondary)    | 29034 -> 3004                | `/api/health`                              | 0.15 / 384m  |
| developer-portal (secondary) | 29035 -> 3005                | `/api/health`                              | 0.15 / 384m  |
| install-wizard (secondary)   | 29036 -> 3100 (not proxied)  | `/api/health`                              | 0.15 / 384m  |

Ports 29090-29099 are reserved for a future public TLS listener. `tools/scripts/uatenv/uatenv-health.sh [--json <file>]` probes every row above, directly and through the proxy, and exits non-zero on any failure.

## Host names and routing

Everything goes through the proxy on port 29080. The `*.localhost` names resolve to loopback in Chrome and Firefox without DNS or `/etc/hosts`, so they work through the SSH tunnel.

| URL                                                     | Goes to                                                                                                              |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `http://sunrise-public-school.proctira.localhost:29080` | tenant A (Sunrise Public School demo): `/api/v1/*` to the gateway except the web-owned `/api/v1` routes; rest to web |
| `http://e2e-tenant-a.proctira.localhost:29080`          | tenant B (`e2e-tenant-a`), same routing                                                                              |
| `http://localhost:29080`                                | same as tenant A (`TENANT_FALLBACK_SLUG=sunrise-public-school`)                                                      |
| `http://api.proctira-uat.localhost:29080`               | api-gateway (also the Keycloak login/callback endpoints `/api/v1/auth/*`)                                            |
| `http://auth.proctira-uat.localhost:29080`              | Keycloak (login pages, `/admin/`)                                                                                    |
| `http://register.proctira-uat.localhost:29080`          | registration portal                                                                                                  |
| `http://e2e-registration.proctira.localhost:29080`      | registration portal for the registration fixture tenant (the gateway resolves the tenant from the host)              |
| any other host                                          | `421 Misdirected Request`                                                                                            |

The web-owned `/api/v1` routes are read from `apps/web/src/app/api/v1/**/route.ts` of the deployed commit at render time (today: `institutions/directory-context`, `notifications/unread-count`, `tenant/branding`). nginx does not watch its config file, so deploy, redeploy and rollback recreate the proxy after every render (`uatenv_reload_proxy`). Inside the compose network the proxy also answers as `api.proctira-uat.localhost` and `auth.proctira-uat.localhost`, so the browser and the server-side calls use the same URLs (`GATEWAY_URL`, `KEYCLOAK_ISSUER`). The registration portal is the exception: it sends the applicant's tenant host as `Host`, which the proxy routes back to the portal, so the overlay sets its `GATEWAY_URL` to `http://api-gateway:3000` (UATENV-D27).

## Access (SSH tunnel)

The stack is not reachable from outside the host. Open a tunnel from your machine:

```bash
ssh -N -L 29080:127.0.0.1:29080 ec2-user@<ec2-public-dns>
```

Then open `http://sunrise-public-school.proctira.localhost:29080/login` in Chrome or Firefox. Add `-L 29012:127.0.0.1:29012 -L 29016:127.0.0.1:29016` for the RabbitMQ and MinIO consoles (credentials: `RABBITMQ_DEFAULT_USER`/`RABBITMQ_DEFAULT_PASS` and `MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD` in `secrets/uatenv.env`). Safari does not resolve `*.localhost`; add these lines to `/etc/hosts` on your machine instead:

```text
127.0.0.1 sunrise-public-school.proctira.localhost e2e-tenant-a.proctira.localhost
127.0.0.1 api.proctira-uat.localhost auth.proctira-uat.localhost register.proctira-uat.localhost
127.0.0.1 e2e-registration.proctira.localhost
```

The apps run with `NODE_ENV=production`, so auth cookies carry `Secure`. Browsers accept `Secure` cookies on `localhost` and `*.localhost` over plain HTTP; any other host name needs the TLS setup in "Public exposure".

## Role users

One Keycloak user per role the role catalogue and gateway support. Passwords are generated on the host and stored only in `secrets/uat-users.tsv` (mode 600, columns `username role tenant_slug login_host password`). Log in through the tenant host in the `login_host` column.

| Username                                  | Realm role          | Represents                    | Tenant                  |
| ----------------------------------------- | ------------------- | ----------------------------- | ----------------------- |
| `uat-platform-admin@proctira-uat.test`    | `super-admin`       | platform admin                | `sunrise-public-school` |
| `uat-tenant-admin@proctira-uat.test`      | `admin`             | tenant admin                  | `sunrise-public-school` |
| `uat-principal@proctira-uat.test`         | `principal`         | principal                     | `sunrise-public-school` |
| `uat-teacher@proctira-uat.test`           | `teacher`           | teacher                       | `sunrise-public-school` |
| `uat-staff@proctira-uat.test`             | `staff`             | non-teaching staff            | `sunrise-public-school` |
| `uat-bursar@proctira-uat.test`            | `bursar`            | finance officer / bursar      | `sunrise-public-school` |
| `uat-registrar@proctira-uat.test`         | `registrar`         | registrar                     | `sunrise-public-school` |
| `uat-warden@proctira-uat.test`            | `warden`            | hostel warden                 | `sunrise-public-school` |
| `uat-transport-officer@proctira-uat.test` | `transport_officer` | transport officer             | `sunrise-public-school` |
| `uat-nurse@proctira-uat.test`             | `nurse`             | health staff                  | `sunrise-public-school` |
| `uat-librarian@proctira-uat.test`         | `librarian`         | librarian                     | `sunrise-public-school` |
| `uat-parent@proctira-uat.test`            | `guardian`          | parent                        | `sunrise-public-school` |
| `uat-student@proctira-uat.test`           | `student`           | student                       | `sunrise-public-school` |
| `uat-health-admin@proctira-uat.test`      | `health_admin`      | health admin (tenant-wide)    | `sunrise-public-school` |
| `uat-b-tenant-admin@proctira-uat.test`    | `admin`             | tenant B admin (cross-tenant) | `e2e-tenant-a`          |
| `uat-b-teacher@proctira-uat.test`         | `teacher`           | tenant B teacher              | `e2e-tenant-a`          |
| `uat-platform-operator@proctira-uat.test` | `platform_admin`    | platform operator (console)   | `platform`              |

`uat-platform-operator` carries `tenant_id` and `tenant_slug` `platform`, the tenant the admin console requires, and its `login_host` is the admin console host. Its console sign-in, pages and session refresh work since #805 (UATENV-D33, D34). Since #828 (UATENV-D38) its read-only gateway calls to `/tenants`, `/plugins`, `/break-glass`, `/health/system` and `/audit` resolve as platform requests, so the console shows real data; the same token is still refused (401 `TENANT_RESOLUTION_FAILED`) on tenant data such as `/students` and `/audit-logs`, and platform writes stay refused.

Each user carries the `tenant_id` and `tenant_slug` attributes that the realm's token mappers emit. The realm user profile is set to `unmanagedAttributePolicy: ADMIN_EDIT`, so the attributes reach the tokens but users cannot edit them. `uatenv-keycloak.sh --verify` takes a direct-grant token for every user and checks `iss`, `tenant_id`, `tenant_slug` and the role (claim names only, no values).

Playwright nightly harness users (`E2E_HARNESS_USERS` in `uatenv-keycloak.sh`) are kept out of the table above: they exist only so the nightly specs sign in as their own tenant and role. They are `uat-b-*` in `e2e-tenant-a` (super-admin, principal, staff, nurse, health_admin, guardian, student) and `uat-aa-*` / `uat-bb-*` in the seeded CI fixture tenants `e2e-tenant-aa` and `e2e-tenant-bb`. They share the users file and the `--verify` check with the role users.

Nightly against UAT (E3 item 9): `node tools/scripts/uatenv/uatenv-e2e-nightly.mjs` runs the CI `NIGHTLY_SPECS` list in Keycloak session mode with one worker. Tests that cannot run against a deployed stack are listed with a class reason in `tools/scripts/uatenv/uatenv-e2e-not-applicable.json` and excluded; `--dry-run` prints them. The classes are direct SQL fixtures (`NA_DIRECT_DB`), CI-seed fixed ids (`NA_CI_SEED_ROWS`), spec-chosen identities (`NA_SPEC_IDENTITY`), platform admin inside a school tenant (`NA_PLATFORM_IN_SCHOOL_TENANT`), CI personas with a broader scope than the real role (`NA_PERSONA_SCOPE`), CI personas with two roles (`NA_MULTI_ROLE`) and roles with no UAT realm user (`NA_NO_REALM_USER`); each class reason states the coverage lost on UAT. The `6ede559a` run excluded 66 tests; the 54 gaps it found were added afterwards (120 tests listed). The CI skip lists and path filters are not affected.

Keycloak admin console: `http://auth.proctira-uat.localhost:29080/admin/` with `KEYCLOAK_ADMIN` / `KEYCLOAK_ADMIN_PASSWORD` from `secrets/uatenv.env`. It is served on the tunnel listener only; the public TLS listener refuses `/admin` and `/realms/master` with 403.

## Data

- Tenant A: Sunrise Public School demo, `db/seeds/006_sunrise_public_school_demo.sql`, applied with `PGOPTIONS='-c proctira.allow_demo_seed=on'` (5 institutions, 3,619 students, 249 staff).
- Tenant B and the other E2E tenants: `tools/e2e/seed-e2e-tenants.sql` (`e2e-tenant-a` has 1 institution and 6 students).
- Registration fixture: `tools/e2e/seed-e2e-registration.sql` (tenant `e2e-registration`, one institution with a published admission form).
- UAT-only detail records (UATENV-D17): `tools/scripts/uatenv/uatenv-detail-records.sql`, applied by `uatenv-seed-detail-records.sh` (called by `uatenv-seed.sh`, runnable on its own) with `PGOPTIONS='-c proctira.allow_uat_seed=on'`. One Sunrise record each for the admission, grading scheme, circular, examination, library item, LMS assignment, parent message thread, transport route and workflow definition detail screens (ids `00000000-0000-4000-8000-00000d17NNNN`). It is not a production seed: it lives outside `db/`, and `uatenv-contract.test.mjs` fails if anything under `db/` or the production migration scripts refers to it.
- Portal links: `uatenv-link-portal-users.sh` (run by the deploy `apps` stage and by `uatenv-reset-data.sh`) signs `uat-parent` and `uat-student` in once through the gateway password route so the gateway creates their local user ids, then links `uat-parent` to Sunrise student `00000000-0000-4000-8000-00000000a5b1` (`parent_child_links`, active) and binds `uat-student` to the same student (`students.custom_data.user_id`, the PRC-H075 self-binding). Without it both portals show "no linked children" / "not available for your account".

## Database roles

`uatenv-db-bootstrap.sh` follows `.github/workflows/e2e-backend-ready.yml`: `bootstrap-db-roles.sh` with `BOOTSTRAP_PIN_MIGRATOR_ATTRIBUTES=1 NODE_ENV=production`, then the CI role-attribute checks.

| Role              | Attributes                                             | Used by                                                             |
| ----------------- | ------------------------------------------------------ | ------------------------------------------------------------------- |
| `postgres`        | container bootstrap superuser                          | role bootstrap, reset, restore drill (host scripts only)            |
| `proctira`        | migrator, table owner, NOSUPERUSER NOBYPASSRLS         | migrations and seeds (host scripts only)                            |
| `proctira_app`    | runtime, NOSUPERUSER NOBYPASSRLS, owns no tables       | api-gateway, workers (`DATABASE_URL`)                               |
| `proctira_backup` | NOSUPERUSER BYPASSRLS + `pg_read_all_data`             | nightly `pg_dump` (`pg-backup.sh` refuses roles without RLS bypass) |
| `keycloak`        | NOSUPERUSER NOBYPASSRLS, owns database `keycloak` only | Keycloak                                                            |

`CONNECT` on `proctira` and `keycloak` is revoked from `PUBLIC`. Migrations use the production path `tools/scripts/run-target-database-migrations.sh` (Prisma `migrate deploy` plus `apply-sql.sh` with `APPLY_STRICT_FKS=1 APPLY_SEEDS=0`, ledger check), then `assert-runtime-database-role.sh` and `assert-runtime-schema-ready.sh`, as in `deploy.yml`.

## Secrets

`tools/scripts/uatenv/uatenv-secrets.sh` generates every value with `openssl rand` the first time and never replaces an existing one. `uatenv-secrets.sh --names` prints key names only.

| File                                    | Read by                       | Holds (names)                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `secrets/uatenv.env`                    | the compose CLI               | datastore passwords, `DATABASE_URL` (runtime role), `REDIS_URL`, `RABBITMQ_URL`, `JWT_SECRET`, `COOKIE_SECRET`, Keycloak admin and client secret, MinIO keys, routing settings                                                                                                                                                                                                       |
| `secrets/gateway.env`                   | api-gateway only (`env_file`) | signing secrets (audit chain, transcript, board export, report download, LMS file, admissions offer, registration challenge, scholarship document URL), `SCIM_TOKEN_PEPPER`, `MFA_PRE_TICKET_SECRET`, ETL connector key, metrics token, PHI and webhook KMS stub settings (`PHI_KMS_KEY_ID`, a random `PHI_ENCRYPTION_KEY` stub root), `QUEUE_BACKEND=rabbitmq`, `RABBITMQ_EXCHANGE` |
| `secrets/ops.env`                       | host scripts only             | `BOOTSTRAP_DATABASE_URL`, `MIGRATOR_DATABASE_URL`, `RUNTIME_DATABASE_URL`, `BACKUP_DATABASE_URL`, `KEYCLOAK_DATABASE_URL`, backup settings                                                                                                                                                                                                                                           |
| `secrets/generated/keycloak-realm.json` | Keycloak (import)             | realm with the generated client secret                                                                                                                                                                                                                                                                                                                                               |
| `secrets/uat-users.tsv`                 | operators, smoke tests        | role-user usernames and passwords                                                                                                                                                                                                                                                                                                                                                    |
| `secrets/gnupg/`                        | backup and restore            | backup encryption key (no passphrase)                                                                                                                                                                                                                                                                                                                                                |
| `secrets/tls/`                          | MinIO, secrets script         | private keys of the UAT-internal CA and the MinIO certificate                                                                                                                                                                                                                                                                                                                        |

No app container (gateway, workers, web, portals) receives the migrator, superuser or backup credentials. The `postgres` container itself receives `POSTGRES_PASSWORD`, `MIGRATOR_PASSWORD` and `APP_ROLE_PASSWORD` from the base `docker-compose.yml`, because its init scripts create the roles; the backup role password reaches no container. The scripts pass passwords to `psql`, `pg_dump` and `curl` through environment variables or stdin, never on the command line. Exception: the repository's `run-target-database-migrations.sh` and `apply-sql.sh` pass `MIGRATOR_DATABASE_URL` to `psql` as an argument, so the migrator URL is visible in the host process list while migrations run.

## Redeploy, reset and teardown

All scripts live in `tools/scripts/uatenv/`; run the copies in `runtime/tooling/tools/scripts/uatenv/`. Run `~/bin/server-guard.sh` first; the scripts also wait for it before heavy steps.

```bash
UATENV=/home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-uat-environment-ec2/runtime/tooling/tools/scripts/uatenv

# Redeploy to another main commit (its CI push run must be green):
git -C /home/ec2-user/ProctiraErp fetch origin
bash $UATENV/uatenv-redeploy.sh <40-char sha> [--with-secondary] [--tooling-ref origin/main]

# Reset application data to the seeded state (asks you to type proctira-uatenv):
bash $UATENV/uatenv-reset-data.sh

# Health check:
bash $UATENV/uatenv-health.sh

# Tear down (manual only; asks for proctira-uatenv; --volumes asks again for delete-volumes):
bash $UATENV/uatenv-teardown.sh [--volumes]
```

`uatenv-redeploy.sh` extracts the commit with `git archive` from the shared object store, builds the images one at a time, takes a pre-migration backup, runs the production migrations, recreates the services and the proxy (so nginx loads the newly rendered routes) and waits for health. If the new services do not become healthy it re-renders the previous release's config and brings that release and the proxy back up. Schema changes are forward-only, so a rollback relies on the previous images tolerating the newer schema. It keeps the current and previous releases and images and prunes older ones. `--with-secondary` adds public-website, admin-console, developer-portal and install-wizard (after PR #735 is on `main`).

`uatenv-reset-data.sh` stops the apps, drops database `proctira`, re-runs roles, migrations and seeds, flushes Redis, empties the MinIO bucket, starts the apps and re-links the portal users. Keycloak and the role users are kept. If a step fails after the apps stop, the script logs `RESET FAILED`, says the apps are stopped and the database may be partial, and gives the re-run command. A re-run is safe because the reset starts with `DROP DATABASE` and ends by starting the apps.

First install (already done on this host): `uatenv-deploy.sh --sha <sha> [--stage prepare|build|data|keycloak|apps|ops]`.

## Restart on reboot

Every service has `restart: unless-stopped` (from `docker-compose.yml`) and `docker.service` is enabled at boot, so a host reboot brings the stack back without a systemd unit for the stack. A container stopped with `docker compose stop` stays stopped until it is started again. The nightly backup is a systemd user timer; `Linger=yes` for `ec2-user` keeps it running across reboots.

## Backup and restore

- Schedule: `proctira-uatenv-backup.timer` (systemd user timer), daily at 02:30 server time with up to 10 minutes of random delay; missed runs catch up at boot. A user unit cannot order itself after the system `docker.service`, so `uatenv-backup.sh` waits up to 10 minutes (`UATENV_BACKUP_WAIT`) for `pg_isready` on `127.0.0.1:29010` before dumping.
- What: `tools/scripts/pg-backup.sh` dumps database `proctira` as `proctira_backup` (custom format); `pg_dump` dumps database `keycloak` as its owner.
- Encryption: gpg to the local key `proctira-uatenv-backup@localhost` in `secrets/gnupg` (`BACKUP_ENCRYPT=1`, so no plaintext dump is kept). Amazon Linux 2023 ships `gnupg2-minimal`, which has no `gpg-agent` (no key generation or decryption) and no `--trust-model` (used by `tools/scripts/backup-crypto.sh`). Without sudo, the scripts take `gpg` and `gpg-agent` from the signed `gnupg2` package of the same version (`dnf download`, `rpm -K` must report `digests signatures OK`) into `runtime/bin/` and point the keyring at that agent.
- What, secrets: `MINIO_KMS_SECRET_KEY` from `secrets/uatenv.env`, the only secret whose loss destroys data (MinIO objects written with server-side encryption cannot be read without it). The value goes to gpg on stdin.
- What, gateway files (E3C-N3, UATENV-D47): the `gateway-artifacts` volume, mounted on the gateway at `/var/lib/proctira/artifacts`. `SIS_TRANSCRIPT_DIR` (`…/sis-transcripts`, report cards under it) and `SIS_BOARD_EXPORT_DIR` (`…/sis-board-exports`) point inside it; `uatenv-secrets.sh` writes both to `secrets/uatenv.env` and compose refuses to start the gateway without them. The one-shot `gateway-artifacts-init` service hands the volume to the gateway user (`fastify`) before the gateway starts. The backup runs `tar` as `fastify` in a throwaway `gateway-artifacts-init` container (no network) and pipes it into gpg.
- Where: `backups/proctira-<ts>.dump.gpg`, `backups/keycloak-<ts>.dump.gpg`, `backups/secrets-<ts>.env.gpg` and `backups/gateway-artifacts-<ts>.tar.gpg`, mode 600.
- Restoring the gateway files: `gpg --batch -d backups/gateway-artifacts-<ts>.tar.gpg | uatenv_compose run --rm --no-deps -T --user fastify --entrypoint tar gateway-artifacts-init -C /var/lib/proctira/artifacts -xf -` (from a shell that sourced `uatenv-lib.sh`), with the gateway stopped.
- Retention: 7 days (`BACKUP_RETENTION_DAYS=7`).
- Log: `runtime/logs/backup-nightly.log`.
- Restore drill: `uatenv-restore-drill.sh` restores the newest dump into a scratch database `proctira_restore_drill_<ts>` with `tools/scripts/pg-restore.sh`, compares row counts with the source, writes `evidence/restore-drill-<ts>.json` and drops the scratch database.

- Restoring the MinIO KMS key (ENV-MINIO-KMS): on a rebuilt host, or if `secrets/uatenv.env` is lost, put the key back before the MinIO container starts, then run `uatenv-secrets.sh`, which keeps an existing key and never regenerates it. Decrypt the newest `backups/secrets-<ts>.env.gpg` with the backup key and append its single `MINIO_KMS_SECRET_KEY=` line to `secrets/uatenv.env` (mode 600), for example `gpg --batch -d backups/secrets-<ts>.env.gpg >> secrets/uatenv.env`. If MinIO starts with a new key, every object encrypted with the old one answers `NotImplemented` (501) until the old key is restored. `uatenv-reset-data.sh` empties the bucket but keeps the key.

Manual commands:

```bash
bash $UATENV/uatenv-backup.sh
bash $UATENV/uatenv-restore-drill.sh
systemctl --user list-timers proctira-uatenv-backup.timer
```

Drill result: see "Deploy evidence" below. The timer has also run unattended on 22 and 23 Nov 2026 (`Result=success`, two encrypted artifacts each night).

## Logs

- Container logs: `docker compose -p proctira-uatenv logs <service>` or `docker logs proctira-uatenv-<service>-1` (json-file, 20 MB x 5 per container).
- Proxy access log: `docker logs proctira-uatenv-proxy-1`.
- Script logs: `runtime/logs/` (deploy stages, image builds, `pnpm install`, migrations, restore drills, nightly backup).

## External providers (sandbox or disabled)

| Integration                             | UAT setting                                                                                     | Pending owner                                   |
| --------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Payments (Razorpay)                     | no keys; `FEES_STAFF_SANDBOX_PAYMENTS=false`                                                    | Razorpay test keys                              |
| SMS / OTP (MSG91, Twilio)               | console provider (`PROVIDER_MODE=sandbox`, `ALLOW_SANDBOX_PROVIDERS=1`), `MFA_EXPOSE_OTP=false` | MSG91 credentials                               |
| Email (SES / SMTP)                      | `SMTP_HOST` unset (sandbox delivery)                                                            | SES credentials                                 |
| Push (FCM)                              | `FCM_*` unset                                                                                   | FCM service account                             |
| DNS (Route 53)                          | none; `*.localhost` names                                                                       | Route 53 access for public exposure / DNS-01    |
| PHI envelope encryption (AWS KMS)       | `PHI_ENVELOPE_PROVIDER=local-stub` + `ALLOW_PHI_KMS_STUB=1`                                     | KMS key                                         |
| Webhook signing (AWS KMS)               | `WEBHOOK_SIGNING_KMS_CLIENT=local-stub` + `ALLOW_WEBHOOK_KMS_STUB=1`                            | KMS key                                         |
| Transcript signing                      | `TRANSCRIPT_SIGNING_KMS_KEY_REF=env:TRANSCRIPT_SIGNING_SECRET`                                  | KMS key                                         |
| Tenant onboarding Keycloak provisioning | `KEYCLOAK_ADMIN_CLIENT_*` unset (role users created by `uatenv-keycloak.sh`)                    | service-account client, if onboarding is tested |

Payments cannot be exercised: with `NODE_ENV=production` the web refuses the sandbox payment method (`apps/web/src/lib/fees/validation.ts`) and no Razorpay test keys are configured.

## Known limitations and deviations

- `RATE_LIMIT_MAX_REQUESTS=3000` (UAT only; production default 100), per `<tenant>:<sub>` per minute. Every server-side web call reaches the gateway through the proxy, so 100 per minute would throttle a render pass, and the earlier UAT value 600 throttled the 1-worker nightly (E3C-N4a, UATENV-D48: 1,929 requests in its busiest minute, 723 429s). `uatenv-secrets.sh` upgrades an existing 600 in place and keeps any other value; the nightly runner reads the gateway's `x-ratelimit-limit` from `/health/live` and stops (exit 2) below 3000 (`UATENV_E2E_MIN_RATE_LIMIT`).
- Client IPs: every browser request through the SSH tunnel reaches nginx from the Docker bridge address (`172.29.90.1`), so the gateway sees that one address for all tunnel users. The web's sign-up route forwards `X-Forwarded-For` straight to the gateway (not through the proxy), so the gateway records the web container's address there.
- Kafka keeps `KAFKA_AUTO_CREATE_TOPICS=true`; the repository has no topic-provisioning script.
- `TENANT_FALLBACK_SLUG=sunrise-public-school`, so bare `localhost:29080` serves tenant A (needed by Playwright specs that use a `localhost` cookie domain).
- One OIDC return address (`NEXT_PUBLIC_WEB_URL` = the Sunrise host), so tenant B users return to the Sunrise host after Keycloak login.
- The backup key and the dumps are on the same host, and there is no offsite copy.
- MinIO uses its root credentials as the application S3 keys (single-tenant UAT object store).
- MinIO server-side encryption uses a static UAT-only key (`MINIO_KMS_SECRET_KEY`, ENV-MINIO-KMS) instead of a KMS, so the report blob store's SSE-S3 uploads succeed. Production is unchanged and needs SSE configured on its real object store (MinIO with a KMS such as KES, or AWS S3 SSE-S3/SSE-KMS); that is an owner-input item for production readiness.
- The migrator URL is visible in the host process list while migrations run (see "Secrets").
- No host reboot was exercised (shared host); restart behaviour is proven with `docker compose restart` and the restart policy.
- The Keycloak bootstrap admin (`KEYCLOAK_ADMIN`) is Keycloak's temporary admin account; replace it with a permanent admin before any wider use.
- The deployed backend images carry the UATENV-D01 stop-gap layer. The Release Dockerfile fix is on `main` (#757); the layer is skipped automatically once a redeployed image already has the OpenSSL 3 engine.
- The proxy rewrites `Location: http://0.0.0.0:<port>/...` redirects to the public host (UATENV-D05). The web fix is on `main` (#755); the rewrite is harmless after the redeploy and can then be removed.
- Secondary apps (public-website, admin-console, developer-portal, install-wizard) are not deployed until PR #735 is on `main`.
- Playwright specs that sign HS256 session cookies or open the database directly cannot run against this Keycloak-mode stack (see "Smoke results"). The 53 specs were classed as incompatible by the helper they import. 31 of their failures show no 401, so the shared cause is an inference; triage them per test once an RS256 session helper exists, because a real defect could hide behind the session problem.
- Container restarts seen so far: `proctira-uatenv-minio-1` exited with code 0 at 2026-11-23T04:39Z (not OOM-killed, no shutdown line in its log, cause not found) and the restart policy brought it back. The workers' startup restarts on 21 Nov were `ECONNREFUSED` to RabbitMQ while it restarted in the same `docker compose restart`; the restart policy retried until RabbitMQ was up.
- The base `docker-compose.yml` passes the Redis password on the container command line (`--requirepass`), so `docker inspect` and the host process list show it. This predates the UAT overlay; the fix is tracked as a separate follow-up.

## Public exposure (not enabled)

The stack is loopback-only by design. To expose it, the owner must provide:

1. A DNS name: a wildcard such as `*.uat.<domain>` for tenant hosts, plus `api.`, `auth.` and `register.` under a platform domain, pointing at the EC2 public IP (Route 53 or the owner's DNS).
2. A security-group rule: inbound TCP 443 from the owner's CIDRs only (plus TCP 80 only if HTTP-01 validation is used).
3. TLS: a Let's Encrypt certificate (DNS-01 for the wildcard, which needs DNS API access) or ACM on an ALB in front of the host. With ACM/ALB, keep the proxy on loopback and point the ALB at it instead.

Config change for the on-host TLS option:

```bash
# All of these go in secrets/uatenv.env (edit the existing keys; then
# regenerate the derived URLs, see below). Every script reads the TLS mode
# from this file, so a later reset or rollback from a new shell keeps it.
UATENV_TENANT_BASE_DOMAIN=uat.<domain>
UATENV_PLATFORM_DOMAIN=platform.uat.<domain>
UATENV_PUBLIC_SCHEME=https
UATENV_PUBLIC_PORT=443
UATENV_PUBLIC_TLS=1
UATENV_PUBLIC_BIND=<private IP of the instance's interface, or 0.0.0.0>
UATENV_TLS_CERT=/path/fullchain.pem
UATENV_TLS_KEY=/path/privkey.pem
```

Delete the derived keys (`KEYCLOAK_ISSUER`, `KEYCLOAK_REDIRECT_URI`, `NEXT_PUBLIC_WEB_URL`, `CORS_ORIGINS`, `GATEWAY_URL`, `NEXT_PUBLIC_API_URL`) from `secrets/uatenv.env` so `uatenv-secrets.sh` regenerates them for the new names, then run `uatenv-redeploy.sh <current sha>`. The renderer adds a `listen 29090 ssl` server block (only when `UATENV_PUBLIC_TLS=1` and both certificate paths are set), `infrastructure/uat-ec2/docker-compose.uatenv-public.yml` publishes it on `UATENV_PUBLIC_BIND:443` and mounts the certificate (readable by uid 101), and the realm redirect URIs and web origins follow the new names. No image rebuild is needed, because no `NEXT_PUBLIC_*` host name is baked into the builds.

Hardening that is already in place for the public listener:

- The proxy overwrites `X-Forwarded-For` with the connecting address, and the gateway trusts only the proxy's pinned address (`TRUSTED_PROXY_CIDRS=<UATENV_PROXY_IP>/32`), so per-IP rate limits and audit IPs cannot be spoofed with a header. Behind an ALB, the ALB becomes the edge: change the proxy to append to the ALB's header (`$proxy_add_x_forwarded_for`) and add the ALB subnet to `TRUSTED_PROXY_CIDRS`, so the gateway takes the address the ALB saw.
- On `auth.<platform domain>`, the 29090 listener returns 403 for `/admin` and `/realms/master`; the Keycloak admin console stays on the SSH tunnel (port 29080). Replace the temporary bootstrap admin with a permanent admin before going public.

## Smoke results (E3 evidence)

### E3 items on `6ede559a` (30 Nov 2026)

E3 re-run on the deployed commit `6ede559a` (#828: fixes for D38-D41, the D40 audit gate, the UAT nightly runner and allowlist, and the UAT MinIO KMS key; #824's D42 fix is also in it). Backup and redeploy 30 Nov 2026 15:06-15:26 UTC; UAT seed and `uat-teacher` staff link applied 15:27 UTC; Playwright nightly 15:31-15:53 UTC; smoke 16:53-17:27 UTC; throttled nightly re-run 17:02-17:36 UTC. Evidence is on the host in `.agents/tasks/ProctiraErp-uat-e3-close-2026-11-29/evidence/` (deploy `redeploy.md`, items 1-9 `e3-rerun.md`, item 9 `e2e-nightly.md`); new defects are described in `new-defects.md` in that folder. Items that need provider test keys or public exposure are EXTERNALLY_BLOCKED (owner) and do not count as unmet.

| #   | E3 item                                                               | Result                 | Counts                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Open cause                                                                                                                                          |
| --- | --------------------------------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Health checks, and again after a restart                              | **MET**                | 42/42 probes after the redeploy recreated the containers (15:25 UTC) and again at 16:53 UTC; 16/16 containers healthy at the start and the end; 0 public bindings. No manual restart in this run                                                                                                                                                                                                                                                          | restart of the services the redeploy left running not re-run                                                                                        |
| 2   | All role users: login, home screen, active and idle session refresh   | **MET**                | 16 web users: Keycloak login, home screen, gateway read, active refresh (347 s) and idle refresh (330 s) 16/16; uat-platform-operator: console sign-in 200, lands on "Platform overview", active and idle refresh pass; console refuses 2 tenant accounts and the school web refuses the operator                                                                                                                                                         | none                                                                                                                                                |
| 3   | Render pass, 209 web routes                                           | **MET**                | 205 PASS / 4 FAIL; allow 191/195, deny 164/164, portal bounce 26/26, public 14/14; the same 4 FAIL as on `c8e2bb27`                                                                                                                                                                                                                                                                                                                                       | 3 FAIL are harness role choice (`uat-tenant-admin` renders them); 1 expected 404                                                                    |
| 4   | Secondary-app pass                                                    | **MET**                | 34 routes: 33 PASS / 0 FAIL / 1 SKIP (`/plugins/[id]`: UAT has no plugin submissions); operator gateway reads `/tenants` (10 rows), `/plugins`, `/break-glass`, `/health/system`, `/audit` (100 rows) answer 200; console screens show real data, no stub fixture; the platform token gets 401 on `/students`, `/staff`, `/institutions`, `/fees/invoices` and `/audit-logs` (15/15)                                                                      | `/plans` and `/themes` show a labelled "Stub / demo mode" banner (upstream not wired)                                                               |
| 5   | Cross-tenant checks at gateway and screen level, both ways            | **MET**                | 36/36 PASS, 0 INCONCLUSIVE; gateway A->B 7/7, B->A 6/6, controls 4/4                                                                                                                                                                                                                                                                                                                                                                                      | none                                                                                                                                                |
| 6   | Registration journey                                                  | **MET**                | 5 of 5 runnable tests pass (1 CI-only gate skipped)                                                                                                                                                                                                                                                                                                                                                                                                       | none                                                                                                                                                |
| 7   | Attendance marking and substitution assignment, end to end            | **MET**                | uat-teacher: class 7-A 38 rows on screen match the gateway roster, submit saves 38 rows, shown after a reload and in the database; assigned class 9-B bulk save 201, two unassigned classes 403 (PRC-M172 unchanged). Substitution as uat-principal: 31 active meetings offered, the picker lists the meeting institution's 89 staff (tenant has 250) with a helper text, saved on the first try, shown after a reload, double-book 409 `TIMETABLE_CLASH` | none                                                                                                                                                |
| 8   | Backup and restore drill                                              | **MET**                | 2 encrypted dumps, mode 600; restore in 15 s into a scratch database, 7/7 row counts match, scratch database dropped                                                                                                                                                                                                                                                                                                                                      | none                                                                                                                                                |
| 9   | Playwright nightly subset against the stack                           | **UNMET**              | 76 specs, 627 tests, 66 allowlisted, 561 selected: 419 passed / 110 failed / 32 skipped or did not run; after a throttled re-run of 55 failures 453 passed / 76 failed; 41 of 76 specs green; 0 gateway 401, 0 audit-gate 503                                                                                                                                                                                                                             | 54 allowlist gaps (listed since; re-run pending) and 3 persistent-data collisions (D48); 8 hidden copy (D49); 7 not established (D50); 2 D45; 2 D47 |
| X1  | Online fee payment (Razorpay test checkout and webhook)               | **EXTERNALLY_BLOCKED** | not exercised; no `RAZORPAY_*` key in the UAT secrets                                                                                                                                                                                                                                                                                                                                                                                                     | owner: Razorpay test keys                                                                                                                           |
| X2  | SMS and OTP delivery                                                  | **EXTERNALLY_BLOCKED** | not exercised; no `MSG91_*` key                                                                                                                                                                                                                                                                                                                                                                                                                           | owner: MSG91 test keys                                                                                                                              |
| X3  | Email delivery                                                        | **EXTERNALLY_BLOCKED** | not exercised; no SES or SMTP key                                                                                                                                                                                                                                                                                                                                                                                                                         | owner: SES test credentials                                                                                                                         |
| X4  | Mobile push notifications                                             | **EXTERNALLY_BLOCKED** | not exercised; no `FCM_*` or Firebase key                                                                                                                                                                                                                                                                                                                                                                                                                 | owner: FCM test keys                                                                                                                                |
| X5  | Public exposure (DNS, TLS, per-tenant public hosts, external testers) | **EXTERNALLY_BLOCKED** | loopback only: every published `proctira-uatenv-*` port binds 127.0.0.1                                                                                                                                                                                                                                                                                                                                                                                   | owner: public exposure decision, DNS, security group and TLS                                                                                        |

E3 is PARTIAL: item 9 is unmet and is not an owner item. The owner-only items X1-X5 match `ProctiraErp-uat-environment-ec2/OWNER_DELEGATED_DECISIONS_2026-11-26.md`. On UAT, #828 fixed D38, D39, D40 (0 "Invalid audit input" and 0 `AUDIT_UNAVAILABLE` in the gateway log through about 1,100 nightly and re-run tests and the smoke), D41, the `/workflows/*` part of D43 and D44 for its attributed tests (11 of 12 pass; the 12th now fails only on a spec identity); #824 fixed D42 (`34-examinations` 3/3). New defects from this run (the run-local ids are in brackets). `new-defects.md` suggested D43-D47 for them, but D43 and D44 are already used on this page, so they are numbered from D45:

- UATENV-D45 (E3C-N1, high for reports, security review advised): every report download answers 404 on S3/MinIO, because the object key is tenant-namespaced twice on write and once on read. Generation itself works (201 READY).
- UATENV-D46 (E3C-N2, low): denials on hostel, fees-invoice and gradebook routes are sent, then the handler sends again (49 `ERR_HTTP_HEADERS_SENT` 500 log lines); the client gets the correct refusal. Same pattern as D43, which #828 fixed for `/workflows/*`.
- UATENV-D47 (E3C-N3, medium, environment): `SIS_TRANSCRIPT_DIR` is not set on UAT, so transcript issue answers 503 `ARTIFACT_STORAGE_NOT_CONFIGURED` (correct fail-closed behaviour).
- UATENV-D48 (E3C-N4, medium, harness): the 1-worker nightly exceeds the UAT limit of 600 requests per minute per user (723 429 responses); the allowlist missed 54 tests that cannot run on a deployed stack, and 3 tests in spec 38 collide with academic years left by earlier runs. The 54 tests are listed in `uatenv-e2e-not-applicable.json` by the PR that carries this table; the rate limit and spec 38 are open.
- UATENV-D49 (E3C-N5, low, test timing): strict locators run right after `domcontentloaded` match React's hidden streamed copy for about 0.3-1 s (8 tests); users never see it.
- UATENV-D50 (E3C-N6, cause not established): 7 save or refresh tests fail on both the nightly and the throttled re-run.

### Earlier E3 run on `c8e2bb27` (29 Nov 2026)

E3 re-run on the deployed commit `c8e2bb27` (#805: fixes for D33-D37 and the D28 Keycloak session mode for the Playwright harness). Redeploy 29 Nov 2026 03:47-04:07 UTC; smoke 17:38-18:14 UTC; Playwright nightly 17:39-17:55 UTC with re-runs until 19:31 UTC. Evidence is on the host in `.agents/tasks/ProctiraErp-uat-e3-final-2026-11-27/evidence/` (deploy `deploy.md`, merge `merge-fix.md`, items 1-8 `smoke-summary.md`, item 9 `e2e-nightly.md`); new defects are described in `new-defects.md` and `new-defects-e2e.md` in that folder. Items that need provider test keys or public exposure are EXTERNALLY_BLOCKED (owner) and do not count as unmet.

| #   | E3 item                                                               | Result                 | Counts                                                                                                                                                                                                                                                                                                        | Open cause                                                                                      |
| --- | --------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 1   | Health checks, and again after a restart                              | **MET**                | 42/42 probes at 17:41 UTC; the 04:07 UTC redeploy recreated postgres, the gateway, the workers and every app, and the script's 42-probe run passed after it. Keycloak, Redis, RabbitMQ, Kafka and MinIO kept running. No manual restart in this run, because it would have broken the parallel Playwright run | restart of the services the redeploy left running not re-run (D21 was a Keycloak ready lag)     |
| 2   | All role users: login, home screen, active and idle session refresh   | **MET**                | 16 web users: login, home, active refresh, idle refresh (about 330 s) 16/16 each; uat-platform-operator: console sign-in 200, lands on "Platform overview", active refresh 348 s and idle refresh 356 s pass; console refuses 2 tenant accounts and the school web refuses the operator                       | console home shows zeros because its data reads fail (D38, counted under item 4)                |
| 3   | Render pass, 209 web routes                                           | **MET**                | 205 PASS / 4 FAIL / 0 SKIP / 0 BLOCKED; allow 191/195, deny 164/164, portal bounce 26/26, public 14/14; raw server text 0, error boundary 0; no change from `9bc1aef4`                                                                                                                                        | 3 FAIL are harness role choice (`uat-tenant-admin` renders them); 1 expected 404                |
| 4   | Secondary-app pass                                                    | **UNMET**              | 34 routes: 32 PASS / 0 FAIL / 2 SKIP; public-website 12/12, developer-portal 4/4, install-wizard 1/1, admin-console 15 (11/11 protected routes render for the operator); every console gateway read answers 401 `TENANT_RESOLUTION_FAILED`, so lists are empty and show no error                              | D38 console tenant resolution for platform principals (security review)                         |
| 5   | Cross-tenant checks at gateway and screen level, both ways            | **MET**                | 36/36 PASS, 0 INCONCLUSIVE; screens A->B 6/6 + details 4/4, B->A 6/6 + details 3/3, gateway A->B 7/7, B->A 6/6, controls 4/4                                                                                                                                                                                  | none                                                                                            |
| 6   | Registration journey                                                  | **MET**                | 5 of 5 runnable tests pass (1 CI-only gate skipped)                                                                                                                                                                                                                                                           | none                                                                                            |
| 7   | Attendance marking and substitution assignment, end to end            | **MET**                | attendance: 37/37 Sunrise rosters answer 200 and match the DB `ENROLLED` count; uat-principal submit saves 38 rows, shown after a reload; substitution: saved (201), shown after a reload, double-book 409; uat-teacher submit refused 403                                                                    | D39 no UAT user linked to a staff row (environment data); D41 (low)                             |
| 8   | Backup and restore drill                                              | **MET**                | 2 encrypted dumps, mode 600; restore in 8 s into a scratch database, 7/7 row counts match, scratch database dropped                                                                                                                                                                                           | none                                                                                            |
| 9   | Playwright nightly subset against the stack                           | **UNMET**              | 76 specs, 626 tests in Keycloak session mode: 334 passed / 251 failed / 2 skipped / 39 did not run; 8 specs fully pass; 0 gateway 401 (248 on `9bc1aef4`). Failures: D40 32, D42 1, D44 11, environment-only 207                                                                                              | D40 (security review), D42 (fixed in the PR that carries this table), D44; UAT environment gaps |
| X1  | Online fee payment (Razorpay test checkout and webhook)               | **EXTERNALLY_BLOCKED** | not exercised; no `RAZORPAY_*` key in the UAT secrets                                                                                                                                                                                                                                                         | owner: Razorpay test keys                                                                       |
| X2  | SMS and OTP delivery                                                  | **EXTERNALLY_BLOCKED** | not exercised; no `MSG91_*` key                                                                                                                                                                                                                                                                               | owner: MSG91 test keys                                                                          |
| X3  | Email delivery                                                        | **EXTERNALLY_BLOCKED** | not exercised; no SES or SMTP key                                                                                                                                                                                                                                                                             | owner: SES test credentials                                                                     |
| X4  | Mobile push notifications                                             | **EXTERNALLY_BLOCKED** | not exercised; no `FCM_*` or Firebase key                                                                                                                                                                                                                                                                     | owner: FCM test keys                                                                            |
| X5  | Public exposure (DNS, TLS, per-tenant public hosts, external testers) | **EXTERNALLY_BLOCKED** | loopback only: every published `proctira-uatenv-*` port binds 127.0.0.1                                                                                                                                                                                                                                       | owner: public exposure decision, DNS, security group and TLS                                    |

E3 was PARTIAL on `c8e2bb27`: items 4 and 9 were unmet and are not owner items. The owner-only items X1-X5 match `ProctiraErp-uat-environment-ec2/OWNER_DELEGATED_DECISIONS_2026-11-26.md`. #805 fixed D33, D34, D35, D36 (tenant users; platform and anonymous auth events stay log-only by design, owner schema decision) and D37 on UAT, and the D28 harness mode removed every gateway 401 from the nightly. New defects from this run (the run-local ids are in brackets):

- UATENV-D38 (E3F-N1, high for the console, security review): admin-console gateway reads for the platform operator answer 401 `TENANT_RESOLUTION_FAILED`, because the token's `tenant_id` is `platform`, not a UUID; the console then shows 0 tenants and empty lists with no error.
- UATENV-D39 (E3F-N2, environment data): no UAT user is linked to a staff row, so `uat-teacher` cannot mark attendance for any class (the class-scope refusal is intended). Item 7 is MET on the uat-principal path; the teacher path needs a re-run after the link.
- UATENV-D40 (E3F-N3 and E2E-N1, high, security review): the post-hoc mutation audit writes UPDATE rows without `beforeValues`, the audit service refuses them, the rows are lost after retries, and each failure trips the 5 s audit gate so other security-sensitive writes from any tenant answer 503 `AUDIT_UNAVAILABLE`. The fix needs an owner decision on the before-state.
- UATENV-D41 (E3F-N4, low): the substitution form offers staff from other institutions and shows the generic error when the gateway refuses them.
- UATENV-D42 (E2E-N2, medium): `POST /examinations/{id}/documents/generate` answers 500, because the outbox insert binds text into uuid columns through the Prisma transaction client (Postgres 42804). Fixed in the PR that carries this table (`PgOutboxStore.enqueue` casts its uuid and timestamp parameters, with a live test); it stays open until a redeploy and re-check.
- UATENV-D43 (E2E-N3, low): `GET /workflows/approvals/pending` sends the 403 to teacher and staff, then logs `ERR_HTTP_HEADERS_SENT` and counts the request as a 500.
- UATENV-D44 (E2E-N4, cause not established): 11 screen-form tests save at the gateway but the screen does not update on UAT; the same specs pass in CI. Needs triage.

The environment-only nightly failures need UAT changes, not product changes: realm users for every spec role in `e2e-tenant-a`, seed data for the database-backed specs, a rate limit sized for a 2-worker run, and a KMS for MinIO or no server-side encryption on the reports bucket. This run's evidence has no D32 check, so the D32 re-check (#803) is still pending. The evidence files `e2e-nightly.md` and `new-defects-e2e.md` suggest "UATENV-D38" for E2E-N1, "D39" for E2E-N2 and "D40" for E2E-N3; on this page those are D40, D42 and D43 (mapping in `evidence/ID-MAPPING.md` on the host).

### Earlier E3 run on `9bc1aef4` (27 Nov 2026)

Full E3 smoke on the deployed commit `9bc1aef4`, 27 Nov 2026 05:46-06:49 UTC, after the redeploy that installed the #798 tooling (D17 detail records, D23 platform-operator user, D26 health_admin user) and the #799 product fixes. Evidence is on the host in `.agents/tasks/ProctiraErp-uat-close-e3-2026-11-26/track3/evidence/` (summary `smoke-summary.md`, deploy `deploy.md`); defects D33-D37 are described in `track3/new-defects.md`. Items that need provider test keys or public exposure are EXTERNALLY_BLOCKED (owner) and do not count as unmet.

| #   | E3 item                                                               | Result                 | Counts                                                                                                                                                                                      | Open cause                                                                       |
| --- | --------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| 1   | Health checks, and again after a restart                              | **MET**                | 42/42 probes; after `uatenv_compose --profile secondary restart` 16/16 healthy in 62 s, first probe 41/42 (Keycloak ready 503), 42/42 60 s later; logins 16/16 and console sign-in after it | D21 recurred once (Keycloak ready lag), owned by another task                    |
| 2   | All role users: login, home screen, active and idle session refresh   | **UNMET**              | 16 web users: login, home, active refresh, idle refresh 16/16 each; uat-platform-operator: console sign-in 200, then `/forbidden`; signed out after 287 s; refusals 3/3                     | D33 console role claim, D34 console refresh                                      |
| 3   | Render pass, 209 web routes                                           | **MET**                | 205 PASS / 4 FAIL / 0 SKIP / 0 BLOCKED; allow 191/195, deny 164/164, portal bounce 26/26, public 14/14; raw server text 0, error boundary 0                                                 | 3 FAIL are harness role choice (`uat-tenant-admin` renders them); 1 expected 404 |
| 4   | Secondary-app pass                                                    | **UNMET**              | 34 routes: 19 PASS / 11 FAIL / 4 SKIP; public-website 12/12, developer-portal 4/4, install-wizard 1/1; admin-console anonymous gate 11/11, signed-in pages 0/11                             | D33                                                                              |
| 5   | Cross-tenant checks at gateway and screen level, both ways            | **MET**                | 36/36 PASS, 0 INCONCLUSIVE; spoofed `X-Tenant-ID` lists own rows only, by-id 404                                                                                                            | none                                                                             |
| 6   | Registration journey                                                  | **MET**                | 5 of 5 runnable tests pass (1 CI-only gate skipped)                                                                                                                                         | none                                                                             |
| 7   | Attendance marking and substitution assignment, end to end            | **UNMET**              | attendance: roster loads for 3 of 37 Sunrise classes, submit refused (400) for every student, nothing saved; substitution: saved (201), shown after reload, double-book 409                 | D35 version-4-only UUID check; D37 (low)                                         |
| 8   | Backup and restore drill                                              | **MET**                | 2 encrypted dumps, mode 600; restore in 6 s, 7/7 row counts match, scratch database dropped                                                                                                 | none                                                                             |
| 9   | Playwright nightly subset against the stack                           | **UNMET**              | 76 specs: 7 pass / 69 incompatible / 0 fail; 0 `color-contrast`, 0 HTTP 5xx                                                                                                                 | D28 harness HS256 sessions                                                       |
| X1  | Online fee payment (Razorpay test checkout and webhook)               | **EXTERNALLY_BLOCKED** | not exercised; no `RAZORPAY_*` key in the UAT secrets                                                                                                                                       | owner: Razorpay test keys                                                        |
| X2  | SMS and OTP delivery                                                  | **EXTERNALLY_BLOCKED** | not exercised; no `MSG91_*` key                                                                                                                                                             | owner: MSG91 test keys                                                           |
| X3  | Email delivery                                                        | **EXTERNALLY_BLOCKED** | not exercised; no SES or SMTP key                                                                                                                                                           | owner: SES test credentials                                                      |
| X4  | Mobile push notifications                                             | **EXTERNALLY_BLOCKED** | not exercised; no `FCM_*` or Firebase key                                                                                                                                                   | owner: FCM test keys                                                             |
| X5  | Public exposure (DNS, TLS, per-tenant public hosts, external testers) | **EXTERNALLY_BLOCKED** | loopback only: 15 listeners in 29000-29099, all on 127.0.0.1                                                                                                                                | owner: public exposure decision, DNS and TLS                                     |

E3 was PARTIAL on `9bc1aef4`: items 2, 4, 7 and 9 were unmet and are not owner items. New defects from that run: UATENV-D33 (admin console reads the platform role only from a top-level `roles` claim), D34 (admin-console refresh posts the Keycloak refresh token to the platform endpoint), D35 (attendance accepts only version-4 UUIDs; the Sunrise ids are version 5; fix needs an owner decision), D36 (gateway auth-audit writes fail for sign-in, ticket, refresh and callback) and D37 (substitution form offers inactive meetings and hides the gateway reason, low). The D32 fix (#803) merged after `9bc1aef4`. #805 fixed D33-D37 and D28; the results on `c8e2bb27` are in the table above.

### Earlier E3 run on `f7e06695` (27 Nov 2026)

Results after the redeploys for fix batches b1-b8; each row gives the newest run of that item. Summary: `UATENV_HOME/redeploy-main/evidence/smoke-summary.md`. Items that wait for a post-merge re-check are counted unmet.

| #   | E3 item                                                           | Result                  | Counts                                                                                                                                               | Open cause                                                                                                            |
| --- | ----------------------------------------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 1   | Right home screen for every role user; email/password form        | unmet                   | home screen 12/15; password form 200                                                                                                                 | D19 registrar, D09 two tenant-B users (owner)                                                                         |
| 2   | Render pass, 209 web routes                                       | unmet                   | 188 PASS / 3 FAIL / 15 SKIP / 3 BLOCKED; allow 174/177, deny 153/153, portal bounce 25/25, public 14/14; raw server text 0, 5xx 0                    | 15 SKIP D17 and 3 BLOCKED health routes (owner); 2 FAIL harness role choice; 1 expected `/__tests/error-boundary` 404 |
| 3   | Playwright nightly spec set compatible with the deployed stack    | unmet                   | first-run 59 specs: 7 pass / 52 incompatible / 0 fail; 17 added web specs: 0 pass / 17 incompatible; registration live journey 5 of 5 runnable tests | D28 harness HS256 sessions                                                                                            |
| 4   | Screen-level cross-tenant checks                                  | met                     | screens A->B 10/10, B->A 9/9, positive controls 4/4, 0 INCONCLUSIVE                                                                                  | none                                                                                                                  |
| 5   | Session survives past the 5-minute access-token lifetime          | met (on `b57cd037`)     | active 15/15, idle 15/15                                                                                                                             | none                                                                                                                  |
| 6   | Secondary apps deployed and checked                               | unmet (deploy part met) | 4/4 apps healthy; 34 routes: 19 PASS / 0 FAIL / 11 BLOCKED / 4 SKIP; console refuses tenant accounts 4/4                                             | D23 platform-operator identity (owner)                                                                                |
| 7   | Payments testable                                                 | unmet                   | not exercised: no `RAZORPAY_*` in the gateway; staff sandbox payments not enabled (`FEES_STAFF_SANDBOX_PAYMENTS`)                                    | Razorpay test keys (owner)                                                                                            |
| 8   | Tenant-B users land on their own tenant host after Keycloak login | unmet                   | 2/2 land on the Sunrise host; their data stays tenant-B only                                                                                         | D09 (owner)                                                                                                           |

E3 items met: 2 of 8. Non-owner items left: item 2 (2 harness role-choice FAILs) and item 3 (D28). Smoke items met on `f7e06695`: health 42/42 probes, 16/16 containers, loopback-only ports, 15/15 Keycloak logins, cross-tenant gateway A->B 7/7 and B->A 6/6. Backup and the restore drill were met on 25 Nov. UATENV-D32 (admin tab title shows the product name, cosmetic) is fixed in the PR that carries this update and stays open until the post-merge re-check.

### First smoke run on `219093a4` (21 Nov 2026)

Smoke run on the deployed commit `219093a4`, 21 Nov 2026, 18:51-21:58 UTC. Evidence files are in `UATENV_HOME/evidence/` (summary: `smoke-summary.md`); the defect ledger is `UATENV_HOME/defects.md`.

| #   | Smoke item                                                  | Result                         | Counts                                                                                                                                                                                                                                                                   | Evidence                                                  |
| --- | ----------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| 1   | Every service healthy                                       | PASS                           | 34/34 probes; 34/34 again after `docker compose -p proctira-uatenv restart` (healthy 80 s later); all listeners on `127.0.0.1`; protected containers unchanged                                                                                                           | `smoke-services.md`, `restart-proof-smoke.md`             |
| 2   | Each role user logs in through Keycloak via the proxy       | PARTIAL                        | Keycloak login via the proxy 15/15 (15/15 after the restart). Right home screen 0/15: no roles in the web session (D06), guarded homes show the error boundary (D12), portal users land on `/` (D13). Email/password form returns 401 (D08)                              | `logins.md`, `logins.json`, `logins/`                     |
| 3   | Playwright nightly spec set                                 | PARTIAL                        | 59 specs: 6 compatible specs run and pass (19 tests), 53 incompatible; the run surfaced D14. 494 tests: 251 passed, 234 failed, 9 skipped. The 53 incompatible specs sign HS256 session JWTs (`e2e/fixtures/fake-session.ts` and portal fixtures); 5 also need DB access | `playwright/classification.md`, `playwright/nightly.json` |
| 4   | Render pass (209 routes from the per-screen checklist)      | FAIL                           | 17 PASS, 177 FAIL, 15 SKIPPED (no fixture id, D17). Allow checks 20/180, deny checks 13/150, portal bounce 0/25, public 14/14. Raw server text on 0 pages. 274 of the 322 failed checks trace to D06 and D12                                                             | `render-pass.md`, `render-pass.json`, `render/shots/`     |
| 5   | Cross-tenant spot checks (5 screens each way, plus the API) | PASS on the API, PARTIAL on UI | 13 PASS, 0 FAIL, 13 INCONCLUSIVE. No tenant-B row reached tenant A (or the reverse) on any rendered screen or gateway call, including a spoofed `X-Tenant-ID`. Only the dashboard rendered data; the other screens showed the D06/D12 error boundary                     | `cross-tenant.md`, `cross-tenant.json`, `cross-tenant/`   |
| 6   | Failures recorded as defects                                | DONE                           | 17 ledger rows (below); the 9 code defects are fixed on `main`                                                                                                                                                                                                           | `defects.md`                                              |

The code fixes for these failures (#753-#757) were deployed by the later redeploys; the current results are in the E3 table above.

## Defects

Full ledger with requests, responses and evidence: `UATENV_HOME/defects.md`. Code defects were fixed in separate PRs with failing-first tests, review and green required checks.

| Id         | Class                      | Finding                                                                                                                                | Status                                                                                                      |
| ---------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| UATENV-D01 | code (Release Dockerfiles) | api-gateway, etl-worker and exam-document-worker images carry only the OpenSSL 1.1 Prisma engine and crash at boot on Alpine           | merged #757 (`c3053045`); UAT uses the stop-gap layer `Dockerfile.prisma-openssl3` until redeploy           |
| UATENV-D02 | config (Helm allowlist)    | `SCIM_TOKEN_PEPPER` and `MFA_PRE_TICKET_SECRET` are missing from Helm `serviceKeys.api-gateway` and from the allowlist check           | worked around in `secrets/gateway.env`; repo fix PR pending                                                 |
| UATENV-D03 | config (compose)           | compose passes `RABBITMQ_URL` to the gateway but neither `RABBITMQ_EXCHANGE` nor `QUEUE_BACKEND`                                       | fixed in the environment (`secrets/gateway.env`)                                                            |
| UATENV-D04 | config (compose, Helm)     | etl-worker needs `JWT_SECRET` in production (PRC-M030); compose and Helm do not pass it                                                | worked around in the overlay; repo fix PR pending                                                           |
| UATENV-D05 | code (web callback)        | the login callback redirects to the container bind address `http://0.0.0.0:3001/`                                                      | merged #755 (`45cf9c68`); UAT uses the nginx `proxy_redirect` workaround until redeploy                     |
| UATENV-D06 | code (web session)         | Keycloak sessions carry no roles and no tenant in the web; the web uses the raw Keycloak `sub`                                         | merged #754 (`372dcf72`); UAT re-run pending redeploy                                                       |
| UATENV-D07 | code (gateway Keycloak)    | the gateway drops every realm role outside the six built-ins (bursar, registrar, warden, transport_officer, nurse, librarian, student) | merged #753 (`de89a647`); `librarian` still maps to nothing (see D10); UAT re-run pending redeploy          |
| UATENV-D08 | code (web password login)  | the email/password form posts to `/auth/login`, which returns 401 in Keycloak mode                                                     | merged #755 (`45cf9c68`); UAT re-run pending redeploy                                                       |
| UATENV-D09 | product                    | one OIDC return origin, so tenant-B users return to the Sunrise host after login (no data leak)                                        | pending owner                                                                                               |
| UATENV-D10 | product                    | bursar and librarian hold no gateway fees or library grant                                                                             | pending owner                                                                                               |
| UATENV-D11 | config (Helm ingress)      | Helm ingress would route the web BFF `/api/auth/*` to the gateway on tenant hosts (code reading; not exercised on this host)           | pending owner                                                                                               |
| UATENV-D12 | code (web route guards)    | guards throw `TypeError` on a missing `roles` array instead of showing access denied                                                   | merged #754 (`372dcf72`); UAT re-run pending redeploy                                                       |
| UATENV-D13 | code (web portal landing)  | parent and student land on the staff dashboard `/`                                                                                     | merged #754 (`372dcf72`); UAT re-run pending redeploy                                                       |
| UATENV-D14 | code (web a11y)            | error-state reference line has 2.75:1 contrast (WCAG AA needs 4.5:1)                                                                   | merged #756 (`33434736`); axe specs need a UAT re-run                                                       |
| UATENV-D15 | config (environment)       | UAT parent and student accounts were not linked to any student                                                                         | fixed in the environment (`uatenv-link-portal-users.sh`)                                                    |
| UATENV-D16 | code (web session refresh) | refresh posts to `/auth/refresh` and fails, so users are signed out after 5 minutes                                                    | merged #755 (`45cf9c68`); UAT re-run pending redeploy; residual: a user idle over 300 s returns to `/login` |
| UATENV-D17 | product (demo seed)        | the Sunrise seed has no rows for 15 detail routes                                                                                      | pending owner                                                                                               |

Statuses above are as of the first run. The merged fixes are in the deployed `f7e06695`. D18-D32, found on later redeploys, and their status are in `UATENV_HOME/redeploy-main/evidence/smoke-summary.md` ("Defects from this run").

## Pending owner

- Fix D45 (report download object key; security review advised) and set `SIS_TRANSCRIPT_DIR` on UAT (D47).
- Pace the UAT nightly runner or size the UAT rate limit for it, and fix the 3 fixed-year collisions in spec 38 (D48); fix the 8 hidden-copy locators (D49); triage D50.
- Redeploy, then re-run E3 item 9 with the 120-test allowlist, and re-check the D32 titles.
- Re-run the item 1 restart with `docker compose restart` across every service, including Keycloak, Redis, RabbitMQ, Kafka and MinIO, which the `6ede559a` redeploy did not restart.
- Low follow-ups: D46 (denials sent twice on hostel, fees-invoice and gradebook routes); D36 residual (platform and anonymous auth events are log-only, owner schema decision); `uat-b-teacher` has no staff link (tenant B has no class rows).
- Nightly coverage the allowlist drops on UAT (each class reason names a follow-up): a read-only UAT database mode, realm users for the spec-created roles, and health fixtures created through an admin session.
- Decisions: D09 (per-tenant OIDC return origin), D10 (bursar and librarian grants), D11 (Helm ingress routing), D17 (demo seed coverage).
- Repo config fix PRs for D02 and D04 (Helm and compose).
- External provider credentials: Razorpay test keys (payments cannot be exercised until then), MSG91, SES, FCM, AWS KMS keys, and a Keycloak service-account client if tenant onboarding is tested.
- Public exposure inputs: DNS name, security-group rule and TLS (see "Public exposure").
- A host reboot test, when the shared host can be rebooted.

## Deploy evidence

Host evidence lives in `UATENV_HOME/evidence/` (21 Nov 2026, commit `219093a4`).

| Check                        | Result                                                                                                                                                                                                                                                                                                                                                                            | Evidence                                            |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Roles and migrations         | `run-target-database-migrations: PASS` (192 db/sql migrations), `assert-runtime-database-role: PASS`, `assert-runtime-schema-ready: PASS`; `proctira` and `proctira_app` NOSUPERUSER NOBYPASSRLS                                                                                                                                                                                  | `db-provisioning.md`                                |
| Seeds                        | Sunrise 5 institutions / 3,619 students / 249 staff; `e2e-tenant-a` 1 institution / 6 students; `e2e-registration` 1 institution                                                                                                                                                                                                                                                  | `db-provisioning.md`                                |
| Keycloak users               | 15 users created; direct-grant token for every user carries the expected `iss`, `tenant_id`, `tenant_slug` and realm role                                                                                                                                                                                                                                                         | deploy log, `reset-proof.md`                        |
| Services                     | 12 core containers healthy; 34/34 health probes pass (direct, through the proxy, Redis `requirepass`, unknown host 421)                                                                                                                                                                                                                                                           | `services-20261121T182749Z.json`                    |
| Loopback only                | every listener in 29000-29099 is on `127.0.0.1`; Redis, AMQP, Kafka and the MinIO API are not published                                                                                                                                                                                                                                                                           | `ss -ltnH` in `deploy.md`                           |
| In-network names             | gateway -> `auth.proctira-uat.localhost:29080` 200; web -> `api.proctira-uat.localhost:29080` 200 (compose network aliases, no fallback needed)                                                                                                                                                                                                                                   | `deploy.md`                                         |
| Login path through the proxy | Chromium: `/api/auth/keycloak` -> gateway `/api/v1/auth/login` -> Keycloak form -> gateway callback -> web callback -> `/` (after the UATENV-D05 proxy fix); role mapping is the smoke step's check                                                                                                                                                                               | `deploy.md`                                         |
| `docker compose restart`     | all services healthy again within about 90 s; 34/34 probes pass; restart policy `unless-stopped` on every container; `docker.service` enabled                                                                                                                                                                                                                                     | `restart-proof.md`, `services-after-restart-*.json` |
| Reset data                   | typed `no` aborts with nothing changed; typed `proctira-uatenv` drops and re-seeds (marker row gone, seed counts restored) in about 5 minutes; Keycloak users kept. 23 Nov: reset plus portal relink exit 0 (parent link 1, student binding 1, 34/34 probes, 15/15 token checks); a forced failure after the drop printed the `RESET FAILED` recovery hint and a re-run recovered | `reset-proof.md`, `env-review-fixes.md`             |
| Nightly backup               | `proctira-uatenv-backup.timer` enabled (next run 02:30 UTC); first run through the systemd unit: `Result=success`, 2 encrypted artifacts (mode 600)                                                                                                                                                                                                                               | `backup-restore.md`                                 |
| Restore drill                | newest dump restored into `proctira_restore_drill_<ts>` in 8 s; row counts match (tenants 10, institutions 7, students 3,625, staff 249, schema_migrations 192, _prisma_migrations 10, guardian_households 3); scratch dropped                                                                                                                                                    | `restore-drill-20261121T184534Z.json`               |
| Protected containers         | the 16 `proctira-staging-*`, `proctira-erp-*`, `serviceformai-*`, `lanea-pg-43848`, `pc-back2-rmq` containers have the same id, state, start time and restart count as before the deploy                                                                                                                                                                                          | `preflight-protected.txt`, `deploy.md`              |

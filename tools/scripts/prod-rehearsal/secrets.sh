#!/usr/bin/env bash
# =============================================================================
# Production rehearsal — generate throwaway secrets (Track 5).
#
# Writes random values into ${REHEARSAL_DIR}/secrets/ (mode 0700; files 0600):
#   compose.env   every variable the root compose + production overlay require
#   urls.env      bootstrap / migrator / runtime / backup database URLs (host side)
#   shared.json   the fake ClusterSecretStore value for proctira/production/shared
#                 (every key in the thin chart's serviceKeys.api-gateway)
#   keycloak-realm.json  rendered realm (no users; client secret = compose.env)
#   age.key       age identity (when `age-keygen` is on PATH); age.pub recipient
# Values never reach git, stdout or logs: this script prints file names only.
# Idempotent: existing files are kept unless FORCE=1. teardown.sh deletes the dir.
# =============================================================================
set -euo pipefail
# shellcheck source=tools/scripts/prod-rehearsal/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
umask 077
mkdir -p "$SECRETS_DIR"
chmod 700 "$SECRETS_DIR"

rand() { openssl rand -hex "${1:-24}"; }

if [[ -f "${SECRETS_DIR}/compose.env" && "${FORCE:-0}" != "1" ]]; then
  pr_log "secrets already present in ${SECRETS_DIR} (FORCE=1 to regenerate)"
  exit 0
fi

PG_SUPER="$(rand)"
MIGRATOR="$(rand)"
APP="$(rand)"
BACKUP="$(rand)"
REDIS="$(rand)"
RABBIT="$(rand)"
MINIO="$(rand)"
KC_ADMIN="$(rand)"
KC_DB="$(rand)"
KC_CLIENT="$(rand)"
JWT="$(rand 48)"
COOKIE="$(rand 48)"

# In-network names: the kind node joins the compose network, and kind-up.sh
# creates selector-less Services with these names in proctira-production.
cat >"${SECRETS_DIR}/compose.env" <<EOF
POSTGRES_BOOTSTRAP_USER=postgres
POSTGRES_PASSWORD=${PG_SUPER}
POSTGRES_DB=proctira
MIGRATOR_PASSWORD=${MIGRATOR}
APP_ROLE_PASSWORD=${APP}
REDIS_PASSWORD=${REDIS}
RABBITMQ_DEFAULT_USER=proctira
RABBITMQ_DEFAULT_PASS=${RABBIT}
MINIO_ROOT_USER=proctira
MINIO_ROOT_PASSWORD=${MINIO}
KEYCLOAK_ADMIN=rehearsal-admin
KEYCLOAK_ADMIN_PASSWORD=${KC_ADMIN}
KEYCLOAK_HOSTNAME=http://keycloak:8080
KEYCLOAK_DB_PASSWORD=${KC_DB}
KEYCLOAK_REALM_FILE=${SECRETS_DIR}/keycloak-realm.json
DATABASE_URL=postgresql://proctira_app:${APP}@postgres:5432/proctira
REDIS_URL=redis://:${REDIS}@redis:6379
RABBITMQ_URL=amqp://proctira:${RABBIT}@rabbitmq:5672
JWT_SECRET=${JWT}
COOKIE_SECRET=${COOKIE}
CORS_ORIGINS=http://127.0.0.1:${PR_WEB_PORT}
TRUSTED_PROXY_CIDRS=10.244.0.0/16
S3_ENDPOINT=http://minio:9000
S3_REGION=ap-south-1
S3_ACCESS_KEY=proctira
S3_SECRET_KEY=${MINIO}
S3_BUCKET=proctira
KEYCLOAK_ISSUER=http://keycloak:8080/realms/proctira
KEYCLOAK_CLIENT_SECRET=${KC_CLIENT}
KEYCLOAK_REDIRECT_URI=http://127.0.0.1:${PR_GATEWAY_PORT}/api/v1/auth/callback
NEXT_PUBLIC_WEB_URL=http://127.0.0.1:${PR_WEB_PORT}
GATEWAY_URL=http://proctira-api-gateway:3000
EOF

# Gateway env the thin chart's serviceKeys do not carry (rehearsal-only stub
# values for the local KMS/PHI stubs, as the UAT stack uses). Applied by run.sh
# as an extra values file from this directory, never from the repo.
# METRICS_BEARER_TOKEN is not here: the chart (W1-SEC-07) refuses it as a
# plaintext value and reads it from the proctira-metrics Secret (kind-up.sh).
cat >"${SECRETS_DIR}/values-gateway-extra.yaml" <<EOF
env:
  AUDIT_CHAIN_HMAC_KEY: "$(rand 32)"
  AUDIT_CHAIN_HMAC_KEY_ID: rehearsal-primary
  SCIM_TOKEN_PEPPER: "$(rand 32)"
  MFA_PRE_TICKET_SECRET: "$(rand 32)"
  PHI_KMS_STUB_SECRET: "$(rand 32)"
  WEBHOOK_SIGNING_KMS_STUB_SECRET: "$(rand 32)"
EOF

cat >"${SECRETS_DIR}/urls.env" <<EOF
BOOTSTRAP_DATABASE_URL=postgresql://postgres:${PG_SUPER}@127.0.0.1:${PR_PG_PORT}/proctira
MIGRATOR_DATABASE_URL=postgresql://proctira:${MIGRATOR}@127.0.0.1:${PR_PG_PORT}/proctira
RUNTIME_DATABASE_URL=postgresql://proctira_app:${APP}@127.0.0.1:${PR_PG_PORT}/proctira
BACKUP_DATABASE_URL=postgresql://proctira_backup:${BACKUP}@127.0.0.1:${PR_PG_PORT}/proctira
BACKUP_ROLE_PASSWORD=${BACKUP}
MIGRATOR_PASSWORD=${MIGRATOR}
APP_ROLE_PASSWORD=${APP}
KEYCLOAK_ADMIN_PASSWORD=${KC_ADMIN}
KEYCLOAK_CLIENT_SECRET=${KC_CLIENT}
EOF

# Fake store value: every serviceKeys.api-gateway key of the thin chart.
COMPOSE_ENV="${SECRETS_DIR}/compose.env" node - "${REPO_ROOT}/infrastructure/helm/proctira-service/values.yaml" "${SECRETS_DIR}/shared.json" <<'NODE'
const { readFileSync, writeFileSync } = require('node:fs');
const { randomBytes } = require('node:crypto');
const [valuesPath, out] = process.argv.slice(2);
const env = Object.fromEntries(
  readFileSync(process.env.COMPOSE_ENV, 'utf8')
    .split('\n')
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
// Minimal YAML walk: the list under externalSecret.serviceKeys.api-gateway.
const lines = readFileSync(valuesPath, 'utf8').split('\n');
let inKeys = false;
let inGateway = false;
const keys = [];
for (const line of lines) {
  if (/^\s{2}serviceKeys:\s*$/.test(line)) inKeys = true;
  else if (inKeys && /^\s{4}api-gateway:\s*$/.test(line)) inGateway = true;
  else if (inGateway && /^\s{6}-\s+([A-Z0-9_]+)/.test(line)) keys.push(line.match(/-\s+([A-Z0-9_]+)/)[1]);
  else if (inGateway && /^\s{0,4}\S/.test(line)) break;
}
if (keys.length === 0) throw new Error('no serviceKeys.api-gateway found in values.yaml');
const fromCompose = {
  DATABASE_URL: env.DATABASE_URL,
  REDIS_URL: env.REDIS_URL,
  RABBITMQ_URL: env.RABBITMQ_URL,
  KAFKA_BROKERS: 'kafka-disabled:9092',
  JWT_SECRET: env.JWT_SECRET,
  COOKIE_SECRET: env.COOKIE_SECRET,
  S3_ACCESS_KEY: env.S3_ACCESS_KEY,
  S3_SECRET_KEY: env.S3_SECRET_KEY,
  KEYCLOAK_CLIENT_SECRET: env.KEYCLOAK_CLIENT_SECRET,
  // Same formats tools/scripts/uatenv/uatenv-secrets.sh generates.
  PHI_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  ETL_CONNECTOR_SECRET_KEY: randomBytes(32).toString('base64'),
  WEBHOOK_SIGNING_KMS_KEY_ID: 'alias/proctira-rehearsal-webhook-stub',
};
const value = {};
for (const k of keys) value[k] = fromCompose[k] ?? randomBytes(32).toString('hex');
writeFileSync(out, JSON.stringify(value), { mode: 0o600 });
process.stderr.write(`shared.json: ${keys.length} keys\n`);
NODE

# Operator-rendered realm for the production overlay (KEYCLOAK_REALM_FILE): the
# repo export minus its users, with the gateway client secret from compose.env.
CLIENT_SECRET="$KC_CLIENT" node - "${REPO_ROOT}/infra/keycloak/proctira-realm.json" "${SECRETS_DIR}/keycloak-realm.json" <<'NODE'
const { readFileSync, writeFileSync } = require('node:fs');
const [src, out] = process.argv.slice(2);
const realm = JSON.parse(readFileSync(src, 'utf8'));
delete realm.users;
const client = (realm.clients ?? []).find((c) => c.clientId === 'proctira-gateway');
if (!client) throw new Error('client proctira-gateway missing from the realm export');
client.secret = process.env.CLIENT_SECRET;
client.redirectUris = ['http://api.prodrehearsal.test:35600/api/v1/auth/callback'];
client.webOrigins = ['http://app.prodrehearsal.test:35601'];
writeFileSync(out, JSON.stringify(realm), { mode: 0o600 });
NODE

if command -v age-keygen >/dev/null 2>&1; then
  # age-keygen -o refuses an existing file (FORCE=1 regeneration).
  rm -f "${SECRETS_DIR}/age.key" "${SECRETS_DIR}/age.pub"
  age-keygen -o "${SECRETS_DIR}/age.key" 2>/dev/null
  age-keygen -y "${SECRETS_DIR}/age.key" >"${SECRETS_DIR}/age.pub"
else
  pr_log "age-keygen not on PATH: encrypted backup phases need it (install age first)"
fi
chmod 600 "${SECRETS_DIR}"/*
pr_log "wrote $(ls "${SECRETS_DIR}" | tr '\n' ' ')to ${SECRETS_DIR} (values not printed)"

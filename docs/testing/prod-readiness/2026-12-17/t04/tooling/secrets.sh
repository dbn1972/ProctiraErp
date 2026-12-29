#!/usr/bin/env bash
# T4: throwaway secrets into $SECRETS (0700, files 0600). Values are never printed.
# Adapted from tools/scripts/prod-rehearsal/secrets.sh with the T4 names and ports.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
umask 077
mkdir -p "$SECRETS"
chmod 700 "$SECRETS"
if [[ -f "$SECRETS/compose.env" && "${FORCE:-0}" != "1" ]]; then
  log "secrets present (FORCE=1 to regenerate)"
  exit 0
fi
rand() { openssl rand -hex "${1:-24}"; }
PG_SUPER="$(rand)" MIGRATOR="$(rand)" APP="$(rand)" BACKUP="$(rand)" REDIS="$(rand)"
RABBIT="$(rand)" MINIO="$(rand)" JWT="$(rand 48)" COOKIE="$(rand 48)"
printf '{}\n' >"$SECRETS/unused-realm.json"
cat >"$SECRETS/compose.env" <<EOF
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
KEYCLOAK_ADMIN=unused
KEYCLOAK_ADMIN_PASSWORD=$(rand)
KEYCLOAK_HOSTNAME=http://keycloak.invalid:8080
KEYCLOAK_DB_PASSWORD=$(rand)
KEYCLOAK_REALM_FILE=${SECRETS}/unused-realm.json
KEYCLOAK_ISSUER=http://keycloak.invalid:8080/realms/proctira
KEYCLOAK_CLIENT_SECRET=$(rand)
KEYCLOAK_REDIRECT_URI=http://api.t04.prt1217.test/api/v1/auth/callback
NEXT_PUBLIC_WEB_URL=http://app.t04.prt1217.test
DATABASE_URL=postgresql://proctira_app:${APP}@t04-postgres:5432/proctira
REDIS_URL=redis://:${REDIS}@t04-redis:6379
RABBITMQ_URL=amqp://proctira:${RABBIT}@t04-rabbitmq:5672
JWT_SECRET=${JWT}
COOKIE_SECRET=${COOKIE}
CORS_ORIGINS=http://app.t04.prt1217.test
TRUSTED_PROXY_CIDRS=10.244.0.0/16
S3_ENDPOINT=http://t04-minio:9000
S3_REGION=ap-south-1
S3_ACCESS_KEY=proctira
S3_SECRET_KEY=${MINIO}
S3_BUCKET=proctira
GATEWAY_URL=http://proctira-api-gateway:3000
T4_SECRETS_DIR=${SECRETS}
T4_TOOLING_DIR=${TOOL}
T4_WT=${WT}
EOF
printf 'AWS_ACCESS_KEY_ID=proctira\nAWS_SECRET_ACCESS_KEY=%s\nAWS_DEFAULT_REGION=us-east-1\nAWS_ENDPOINT_URL=http://t04-minio:9000\n' "$MINIO" >"$SECRETS/s3.env"
cat >"$SECRETS/urls.env" <<EOF
BOOTSTRAP_DATABASE_URL=postgresql://postgres:${PG_SUPER}@127.0.0.1:${T4_PG_PORT}/proctira
MIGRATOR_DATABASE_URL=postgresql://proctira:${MIGRATOR}@127.0.0.1:${T4_PG_PORT}/proctira
RUNTIME_DATABASE_URL=postgresql://proctira_app:${APP}@127.0.0.1:${T4_PG_PORT}/proctira
BACKUP_DATABASE_URL=postgresql://proctira_backup:${BACKUP}@127.0.0.1:${T4_PG_PORT}/proctira
BACKUP_ROLE_PASSWORD=${BACKUP}
PG_SUPER_PASSWORD=${PG_SUPER}
MIGRATOR_PASSWORD=${MIGRATOR}
APP_ROLE_PASSWORD=${APP}
EOF
cat >"$SECRETS/values-gateway-extra.yaml" <<EOF
env:
  AUDIT_CHAIN_HMAC_KEY: "$(rand 32)"
  AUDIT_CHAIN_HMAC_KEY_ID: t04-primary
  SCIM_TOKEN_PEPPER: "$(rand 32)"
  MFA_PRE_TICKET_SECRET: "$(rand 32)"
  PHI_KMS_STUB_SECRET: "$(rand 32)"
  WEBHOOK_SIGNING_KMS_STUB_SECRET: "$(rand 32)"
EOF
COMPOSE_ENV="$SECRETS/compose.env" node - "$WT/infrastructure/helm/proctira-service/values.yaml" "$SECRETS/shared.json" <<'NODE'
const { readFileSync, writeFileSync } = require('node:fs');
const { randomBytes } = require('node:crypto');
const [valuesPath, out] = process.argv.slice(2);
const env = Object.fromEntries(readFileSync(process.env.COMPOSE_ENV, 'utf8').split('\n')
  .filter((l) => l && !l.startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const lines = readFileSync(valuesPath, 'utf8').split('\n');
let inKeys = false, inGateway = false; const keys = [];
for (const line of lines) {
  if (/^\s{2}serviceKeys:\s*$/.test(line)) inKeys = true;
  else if (inKeys && /^\s{4}api-gateway:\s*$/.test(line)) inGateway = true;
  else if (inGateway && /^\s{6}-\s+([A-Z0-9_]+)/.test(line)) keys.push(line.match(/-\s+([A-Z0-9_]+)/)[1]);
  else if (inGateway && /^\s{0,4}\S/.test(line)) break;
}
if (keys.length === 0) throw new Error('no serviceKeys.api-gateway in values.yaml');
const fromCompose = {
  DATABASE_URL: env.DATABASE_URL, REDIS_URL: env.REDIS_URL, RABBITMQ_URL: env.RABBITMQ_URL,
  KAFKA_BROKERS: 'kafka-disabled:9092', JWT_SECRET: env.JWT_SECRET, COOKIE_SECRET: env.COOKIE_SECRET,
  S3_ACCESS_KEY: env.S3_ACCESS_KEY, S3_SECRET_KEY: env.S3_SECRET_KEY,
  KEYCLOAK_CLIENT_SECRET: env.KEYCLOAK_CLIENT_SECRET,
  PHI_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  ETL_CONNECTOR_SECRET_KEY: randomBytes(32).toString('base64'),
  WEBHOOK_SIGNING_KMS_KEY_ID: 'alias/prt1217-t04-webhook-stub',
};
const value = {};
for (const k of keys) value[k] = fromCompose[k] ?? randomBytes(32).toString('hex');
writeFileSync(out, JSON.stringify(value), { mode: 0o600 });
process.stderr.write(`shared.json: ${keys.length} keys (${keys.join(',')})\n`);
NODE
docker run --rm --user "$(id -u):$(id -g)" -v "$SECRETS:/s" --entrypoint sh "$DR_IMAGE" -c \
  'age-keygen -o /s/age.key 2>/dev/null && age-keygen -y /s/age.key > /s/age.pub'
chmod 600 "$SECRETS"/*
log "wrote $(ls "$SECRETS" | tr '\n' ' ')(values not printed)"

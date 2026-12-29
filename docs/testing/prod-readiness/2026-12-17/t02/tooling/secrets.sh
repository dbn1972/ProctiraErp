#!/usr/bin/env bash
# =============================================================================
# T2: generate throwaway secrets into LANE/secrets (0700, files 0600). Lane copy
# of tools/scripts/prod-rehearsal/secrets.sh with the prt1217-t02 names, plus:
#   - lane CA + MinIO server cert (MinIO serves TLS; PRC-M542)
#   - self-signed ingress certs for api./app.prt1217-t02.test
#   - age identity via the dr-tools image (no host age binary)
#   - platform.json: the fake-store value for the proctira-platform Secret
# Values never reach stdout or logs: only file names are printed.
# =============================================================================
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
umask 077
mkdir -p "$SECRETS_DIR"
chmod 700 "$SECRETS_DIR"
rand() { openssl rand -hex "${1:-24}"; }
if [[ -f "${SECRETS_DIR}/compose.env" && "${FORCE:-0}" != "1" ]]; then
  pr_log "secrets already present (FORCE=1 to regenerate)"
  exit 0
fi
PG_SUPER="$(rand)"; MIGRATOR="$(rand)"; APP="$(rand)"; BACKUP="$(rand)"; PHI="$(rand)"
REDIS="$(rand)"; RABBIT="$(rand)"; MINIO="$(rand)"; KC_ADMIN="$(rand)"; KC_DB="$(rand)"
KC_CLIENT="$(rand)"; JWT="$(rand 48)"; COOKIE="$(rand 48)"
# --- TLS material (lane CA) ---------------------------------------------------
TLS="${SECRETS_DIR}/tls"
mkdir -p "$TLS" "${SECRETS_DIR}/minio-certs"
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=prt1217-t02 lane CA" \
  -keyout "${TLS}/ca.key" -out "${TLS}/ca.crt" 2>/dev/null
leaf() {
  local name="$1" san="$2"
  openssl req -newkey rsa:2048 -nodes -subj "/CN=${name}" -keyout "${TLS}/${name}.key" -out "${TLS}/${name}.csr" 2>/dev/null
  printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\n' "$san" >"${TLS}/${name}.ext"
  openssl x509 -req -in "${TLS}/${name}.csr" -CA "${TLS}/ca.crt" -CAkey "${TLS}/ca.key" -CAcreateserial \
    -days 30 -extfile "${TLS}/${name}.ext" -out "${TLS}/${name}.crt" 2>/dev/null
}
leaf minio "DNS:minio,DNS:minio.${PR_NAMESPACE}.svc,DNS:minio.${PR_NAMESPACE}.svc.cluster.local,DNS:localhost,IP:127.0.0.1"
leaf ingress-api "DNS:${API_HOST}"
leaf ingress-web "DNS:${WEB_HOST}"
cp "${TLS}/minio.crt" "${SECRETS_DIR}/minio-certs/public.crt"
cp "${TLS}/minio.key" "${SECRETS_DIR}/minio-certs/private.key"
mkdir -p "${SECRETS_DIR}/minio-certs/CAs"
cp "${TLS}/ca.crt" "${SECRETS_DIR}/minio-certs/CAs/ca.crt"
# MinIO runs as root and reads the mounted dir; keep the dir private to this user.
chmod 755 "${SECRETS_DIR}/minio-certs" "${SECRETS_DIR}/minio-certs/CAs"
chmod 644 "${SECRETS_DIR}/minio-certs/public.crt" "${SECRETS_DIR}/minio-certs/CAs/ca.crt"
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
MINIO_CERTS_DIR=${SECRETS_DIR}/minio-certs
KEYCLOAK_ADMIN=prt1217-admin
KEYCLOAK_ADMIN_PASSWORD=${KC_ADMIN}
KEYCLOAK_HOSTNAME=http://keycloak:8080
KEYCLOAK_DB_PASSWORD=${KC_DB}
KEYCLOAK_REALM_FILE=${SECRETS_DIR}/keycloak-realm.json
DATABASE_URL=postgresql://proctira_app:${APP}@postgres:5432/proctira
REDIS_URL=redis://:${REDIS}@redis:6379
RABBITMQ_URL=amqp://proctira:${RABBIT}@rabbitmq:5672
JWT_SECRET=${JWT}
COOKIE_SECRET=${COOKIE}
S3_ACCESS_KEY=proctira
S3_SECRET_KEY=${MINIO}
KEYCLOAK_CLIENT_SECRET=${KC_CLIENT}
# Non-secret values the parked (profile rehearsal-off) app services interpolate.
CORS_ORIGINS=https://${WEB_HOST}
TRUSTED_PROXY_CIDRS=10.244.0.0/16
S3_ENDPOINT=https://minio:9000
S3_REGION=ap-south-1
S3_BUCKET=proctira
KEYCLOAK_ISSUER=http://keycloak:8080/realms/proctira
KEYCLOAK_REDIRECT_URI=https://${API_HOST}/api/v1/auth/callback
NEXT_PUBLIC_WEB_URL=https://${WEB_HOST}
GATEWAY_URL=http://proctira-api-gateway:80
EOF
cat >"${SECRETS_DIR}/values-gateway-extra.yaml" <<EOF
env:
  AUDIT_CHAIN_HMAC_KEY: "$(rand 32)"
  AUDIT_CHAIN_HMAC_KEY_ID: prt1217-t02-primary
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
PHI_ROLE_PASSWORD=${PHI}
MIGRATOR_PASSWORD=${MIGRATOR}
APP_ROLE_PASSWORD=${APP}
EOF
# Fake store value: every serviceKeys.api-gateway key of the thin chart (N chart).
COMPOSE_ENV="${SECRETS_DIR}/compose.env" node - "${WT_N}/infrastructure/helm/proctira-service/values.yaml" "${SECRETS_DIR}/shared.json" <<'NODE'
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
if (keys.length === 0) throw new Error('no serviceKeys.api-gateway found');
const fromCompose = {
  DATABASE_URL: env.DATABASE_URL, REDIS_URL: env.REDIS_URL, RABBITMQ_URL: env.RABBITMQ_URL,
  KAFKA_BROKERS: 'kafka-disabled:9092', JWT_SECRET: env.JWT_SECRET, COOKIE_SECRET: env.COOKIE_SECRET,
  S3_ACCESS_KEY: env.S3_ACCESS_KEY, S3_SECRET_KEY: env.S3_SECRET_KEY, KEYCLOAK_CLIENT_SECRET: env.KEYCLOAK_CLIENT_SECRET,
  PHI_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  ETL_CONNECTOR_SECRET_KEY: randomBytes(32).toString('base64'),
  WEBHOOK_SIGNING_KMS_KEY_ID: 'alias/prt1217-t02-webhook-stub',
};
const value = {};
for (const k of keys) value[k] = fromCompose[k] ?? randomBytes(32).toString('hex');
writeFileSync(out, JSON.stringify(value), { mode: 0o600 });
process.stderr.write(`shared.json: ${keys.length} keys\n`);
NODE
# Operator-rendered realm: repo export minus users, client secret = compose.env.
CLIENT_SECRET="$KC_CLIENT" R_API_HOST="$API_HOST" R_WEB_HOST="$WEB_HOST" node - "${WT_N}/infra/keycloak/proctira-realm.json" "${SECRETS_DIR}/keycloak-realm.json" <<'NODE'
const { readFileSync, writeFileSync } = require('node:fs');
const [src, out] = process.argv.slice(2);
const realm = JSON.parse(readFileSync(src, 'utf8'));
delete realm.users;
const client = (realm.clients ?? []).find((c) => c.clientId === 'proctira-gateway');
if (!client) throw new Error('client proctira-gateway missing');
client.secret = process.env.CLIENT_SECRET;
client.redirectUris = [`https://${process.env.R_API_HOST}/api/v1/auth/callback`];
client.webOrigins = [`https://${process.env.R_WEB_HOST}`];
writeFileSync(out, JSON.stringify(realm), { mode: 0o600 });
NODE
# Keycloak (uid 1000) reads the mounted realm file.
chmod 644 "${SECRETS_DIR}/keycloak-realm.json"
# age identity, generated inside the dr-tools image (age is not on the host).
docker run --rm --user "$(id -u):$(id -g)" -v "${SECRETS_DIR}:/s" --entrypoint sh "prt1217/dr-tools:${N_TAG}" \
  -c 'umask 077; age-keygen -o /s/age.key 2>/dev/null && age-keygen -y /s/age.key > /s/age.pub'
openssl rand -hex 24 >"${SECRETS_DIR}/metrics.token"
chmod 600 "${SECRETS_DIR}"/*.env "${SECRETS_DIR}"/*.json "${SECRETS_DIR}/age.key" "${SECRETS_DIR}/metrics.token" "${SECRETS_DIR}/values-gateway-extra.yaml"
chmod 644 "${SECRETS_DIR}/keycloak-realm.json"
pr_log "wrote $(ls "${SECRETS_DIR}" | tr '\n' ' ')(values not printed)"

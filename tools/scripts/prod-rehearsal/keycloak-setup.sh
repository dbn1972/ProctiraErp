#!/usr/bin/env bash
# =============================================================================
# Production rehearsal — Keycloak realm deltas and probe users (Track 5, R1).
#
# The production overlay starts Keycloak with `start --import-realm` on the
# repo realm (infra/keycloak/proctira-realm.json), which carries a development
# client secret and the `india-admin` development user. This script makes the
# rehearsal realm production-shaped through the admin REST API on
# 127.0.0.1:35505 (idempotent):
#   - proctira-gateway client secret = KEYCLOAK_CLIENT_SECRET (compose.env)
#     and the rehearsal redirect URI
#   - removes the imported development user `india-admin`
#   - user profile: unmanaged attributes ADMIN_EDIT (tenant_id / tenant_slug)
#   - accessTokenLifespan 1800 s (rehearsal only: the probe keeps one token
#     through the R5 database loss, so RTO measures the application database)
#   - one `admin` user per seeded tenant (prodlike-ids.json), random passwords
# Writes secrets/rehearsal-users.tsv and secrets/probe.env (mode 600). Admin
# credentials and passwords reach curl through `--config -` (stdin), never
# argv, and are never printed.
# Usage: keycloak-setup.sh <prodlike-ids.json>
# =============================================================================
set -euo pipefail
# shellcheck source=tools/scripts/prod-rehearsal/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
IDS="${1:?usage: keycloak-setup.sh <prodlike-ids.json>}"
[[ -f "$IDS" ]] || pr_die "missing ${IDS}"
KC="http://127.0.0.1:35505"
REALM=proctira
umask 077
TMP="$(mktemp -d "${SECRETS_DIR}/.kc.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
ADMIN_USER="$(pr_secret compose.env KEYCLOAK_ADMIN)"
ADMIN_PW="$(pr_secret compose.env KEYCLOAK_ADMIN_PASSWORD)"
CLIENT_SECRET="$(pr_secret compose.env KEYCLOAK_CLIENT_SECRET)"

start="$(date +%s)"
until curl -fsS -o /dev/null --max-time 5 "${KC}/realms/${REALM}/.well-known/openid-configuration"; do
  (($(date +%s) - start < 300)) || pr_die "Keycloak not answering on ${KC}"
  sleep 3
done

TOKEN="$(
  printf 'url = "%s/realms/master/protocol/openid-connect/token"\ndata-urlencode = "grant_type=password"\ndata-urlencode = "client_id=admin-cli"\ndata-urlencode = "username=%s"\ndata-urlencode = "password=%s"\n' \
    "$KC" "$ADMIN_USER" "$ADMIN_PW" \
    | curl -sS --fail --config - \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).access_token))'
)" || pr_die "no Keycloak admin token"

# kc METHOD PATH [BODY_FILE] -> response body on stdout; fails on HTTP >= 400.
kc() {
  local method="$1" path="$2" body="${3:-}" code
  local args=(-sS -o "$TMP/resp" -w '%{http_code}' -X "$method" -H 'Content-Type: application/json')
  [[ -n "$body" ]] && args+=(--data-binary "@$body")
  code="$(printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | curl "${args[@]}" --config - "${KC}/admin/realms/${REALM}${path}")"
  if ((code >= 400)); then
    pr_log "Keycloak ${method} ${path} -> HTTP ${code}: $(head -c 200 "$TMP/resp")"
    return 1
  fi
  cat "$TMP/resp"
}
js() { node -e "$1" "${@:2}"; }

# Realm: token lifespan (rehearsal only).
kc GET "" >"$TMP/realm.json"
js 'const fs=require("fs");const r=JSON.parse(fs.readFileSync(process.argv[1]));r.accessTokenLifespan=1800;fs.writeFileSync(process.argv[1],JSON.stringify(r));' "$TMP/realm.json"
kc PUT "" "$TMP/realm.json" >/dev/null

# Client secret + redirect URI.
cid="$(kc GET '/clients?clientId=proctira-gateway' | js 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const d=JSON.parse(s);process.stdout.write(d[0]?.id??"")})')"
[[ -n "$cid" ]] || pr_die "client proctira-gateway missing from the imported realm"
kc GET "/clients/${cid}" >"$TMP/client.json"
CLIENT_SECRET="$CLIENT_SECRET" js '
const fs=require("fs");const c=JSON.parse(fs.readFileSync(process.argv[1]));
c.secret=process.env.CLIENT_SECRET;
c.redirectUris=["http://api.prodrehearsal.test:35600/api/v1/auth/callback"];
c.webOrigins=["http://app.prodrehearsal.test:35601"];
fs.writeFileSync(process.argv[1],JSON.stringify(c));' "$TMP/client.json"
kc PUT "/clients/${cid}" "$TMP/client.json" >/dev/null
rm -f "$TMP/client.json"

# Imported development user (committed password) must not survive in a production-shaped realm.
dev_uid="$(kc GET '/users?username=india-admin&exact=true' | js 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const d=JSON.parse(s);process.stdout.write(d[0]?.id??"")})')"
dev_removed=false
if [[ -n "$dev_uid" ]]; then
  kc DELETE "/users/${dev_uid}" >/dev/null
  dev_removed=true
fi

kc GET /users/profile >"$TMP/profile.json"
js 'const fs=require("fs");const p=JSON.parse(fs.readFileSync(process.argv[1]));p.unmanagedAttributePolicy="ADMIN_EDIT";fs.writeFileSync(process.argv[1],JSON.stringify(p));' "$TMP/profile.json"
kc PUT /users/profile "$TMP/profile.json" >/dev/null

kc GET /roles/admin >"$TMP/role.json"
js 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify([JSON.parse(fs.readFileSync(process.argv[1]))]));' "$TMP/role.json"

USERS="${SECRETS_DIR}/rehearsal-users.tsv"
printf 'username\ttenant_slug\ttenant_id\tpassword\n' >"$TMP/users.tsv"
while IFS=$'\t' read -r slug tid; do
  username="rehearsal-admin-${slug}@prodrehearsal.test"
  pw="$(openssl rand -hex 18)"
  U_NAME="$username" U_SLUG="$slug" U_TID="$tid" js '
const e=process.env;require("fs").writeFileSync(process.argv[1],JSON.stringify({
  username:e.U_NAME,email:e.U_NAME,emailVerified:true,enabled:true,firstName:"Rehearsal",lastName:"Admin "+e.U_SLUG,
  attributes:{tenant_id:[e.U_TID],tenant_slug:[e.U_SLUG]},requiredActions:[]}));' "$TMP/user.json"
  uid="$(kc GET "/users?username=${username}&exact=true" | js 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const d=JSON.parse(s);process.stdout.write(d[0]?.id??"")})')"
  if [[ -z "$uid" ]]; then
    kc POST /users "$TMP/user.json" >/dev/null
    uid="$(kc GET "/users?username=${username}&exact=true" | js 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s)[0].id))')"
  else
    kc PUT "/users/${uid}" "$TMP/user.json" >/dev/null
  fi
  U_PW="$pw" js 'require("fs").writeFileSync(process.argv[1],JSON.stringify({type:"password",value:process.env.U_PW,temporary:false}))' "$TMP/pw.json"
  kc PUT "/users/${uid}/reset-password" "$TMP/pw.json" >/dev/null
  rm -f "$TMP/pw.json"
  kc POST "/users/${uid}/role-mappings/realm" "$TMP/role.json" >/dev/null
  printf '%s\t%s\t%s\t%s\n' "$username" "$slug" "$tid" "$pw" >>"$TMP/users.tsv"
done < <(js 'const d=JSON.parse(require("fs").readFileSync(process.argv[1]));for(const t of d.tenants)console.log(t.name+"\t"+t.tenantId)' "$IDS")
mv "$TMP/users.tsv" "$USERS"
chmod 600 "$USERS"
awk -F'\t' 'NR == 2 { printf "PROBE_USERNAME=%s\nPROBE_PASSWORD=%s\nPROBE_TENANT_ID=%s\n", $1, $4, $3 }' "$USERS" >"${SECRETS_DIR}/probe.env"
chmod 600 "${SECRETS_DIR}/probe.env"
pr_record keycloak-setup "{\"at\":\"$(pr_utc)\",\"users\":$(($(wc -l <"$USERS") - 1)),\"devUserRemoved\":${dev_removed},\"accessTokenLifespanS\":1800}"

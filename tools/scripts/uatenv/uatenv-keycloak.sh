#!/usr/bin/env bash
# Keycloak realm deltas and UAT role users (idempotent; run after every deploy).
#
#   uatenv-keycloak.sh            apply realm/client/role deltas + user profile + users
#   uatenv-keycloak.sh --verify   direct-grant token check for every user (claim names only)
#
# `--import-realm` skips an existing realm, so the client, roles and security
# settings from the rendered realm (secrets/generated/keycloak-realm.json) are
# re-applied here through the admin REST API on 127.0.0.1:29020.
# Users: one per catalogue role (see ROLE_USERS), plus the Playwright nightly
# harness users (E2E_HARNESS_USERS). Passwords are generated once
# and kept in secrets/uat-users.tsv (mode 600); they are never printed.
# Admin credentials, tokens and passwords reach curl through `--config -`
# (stdin) or mode-600 temp files, never argv.
set -euo pipefail
# shellcheck source=uatenv-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/uatenv-lib.sh"

load_env_file "$UATENV_SEC/uatenv.env"
KC="${UATENV_KEYCLOAK_ADMIN_URL:-http://127.0.0.1:29020}"
REALM="${KEYCLOAK_REALM:-proctira}"
USERS_TSV="$UATENV_SEC/uat-users.tsv"
RENDERED_REALM="$UATENV_SEC/generated/keycloak-realm.json"
SUNRISE_ID=00000000-0000-4000-8000-00000000a501
TENANT_B_ID=00000000-0000-4000-8000-000000000001
# CI fixture tenants, seeded on UAT by tools/e2e/seed-e2e-tenants.sql.
TENANT_AA_ID=00000000-0000-4000-8000-0000000000aa
TENANT_BB_ID=00000000-0000-4000-8000-0000000000bb
TENANT_BASE="${UATENV_TENANT_BASE_DOMAIN:-proctira.localhost}"
PORT_SUFFIX=":${UATENV_PUBLIC_PORT:-29080}"
SCHEME="${UATENV_PUBLIC_SCHEME:-http}"
[[ "$SCHEME:${UATENV_PUBLIC_PORT:-29080}" == "https:443" ]] && PORT_SUFFIX=''
# Platform-tenant users (tenant id and slug `platform`, the tenant the admin
# console requires: apps/admin-console/src/lib/auth/verified-token.ts) sign in
# on the admin console host instead of a tenant host.
PLATFORM_TENANT=platform
ADMIN_HOST="admin.${UATENV_PLATFORM_DOMAIN:-proctira-uat.localhost}"

# username-prefix | realm role | tenant slug | tenant id | display name
#   uat-health-admin (UATENV-D26): tenant-wide health registers and the PHI access log.
#   uat-platform-operator (UATENV-D23): platform operator for the admin console.
ROLE_USERS=(
  "uat-platform-admin|super-admin|sunrise-public-school|$SUNRISE_ID|Platform Admin"
  "uat-tenant-admin|admin|sunrise-public-school|$SUNRISE_ID|Tenant Admin"
  "uat-principal|principal|sunrise-public-school|$SUNRISE_ID|Principal"
  "uat-teacher|teacher|sunrise-public-school|$SUNRISE_ID|Teacher"
  "uat-staff|staff|sunrise-public-school|$SUNRISE_ID|Office Staff"
  "uat-bursar|bursar|sunrise-public-school|$SUNRISE_ID|Bursar"
  "uat-registrar|registrar|sunrise-public-school|$SUNRISE_ID|Registrar"
  "uat-warden|warden|sunrise-public-school|$SUNRISE_ID|Hostel Warden"
  "uat-transport-officer|transport_officer|sunrise-public-school|$SUNRISE_ID|Transport Officer"
  "uat-nurse|nurse|sunrise-public-school|$SUNRISE_ID|School Nurse"
  "uat-librarian|librarian|sunrise-public-school|$SUNRISE_ID|Librarian"
  "uat-parent|guardian|sunrise-public-school|$SUNRISE_ID|Parent"
  "uat-student|student|sunrise-public-school|$SUNRISE_ID|Student"
  "uat-health-admin|health_admin|sunrise-public-school|$SUNRISE_ID|Health Admin"
  "uat-b-tenant-admin|admin|e2e-tenant-a|$TENANT_B_ID|Tenant B Admin"
  "uat-b-teacher|teacher|e2e-tenant-a|$TENANT_B_ID|Tenant B Teacher"
  "uat-platform-operator|platform_admin|$PLATFORM_TENANT|$PLATFORM_TENANT|Platform Operator"
)
# Playwright nightly harness users (UAT E3 item 9, UATENV-D28 Keycloak session mode): one
# account per tenant and role the nightly specs sign in as, in e2e-tenant-a and the CI
# fixture tenants. Same format as ROLE_USERS; kept apart so ROLE_USERS stays the UAT tester
# and AI-test roster (tools/aitest/src/foundation/auth/roles.ts mirrors it).
E2E_HARNESS_USERS=(
  "uat-b-super-admin|super-admin|e2e-tenant-a|$TENANT_B_ID|Tenant B Super Admin"
  "uat-b-principal|principal|e2e-tenant-a|$TENANT_B_ID|Tenant B Principal"
  "uat-b-staff|staff|e2e-tenant-a|$TENANT_B_ID|Tenant B Staff"
  "uat-b-nurse|nurse|e2e-tenant-a|$TENANT_B_ID|Tenant B Nurse"
  "uat-b-health-admin|health_admin|e2e-tenant-a|$TENANT_B_ID|Tenant B Health Admin"
  "uat-b-parent|guardian|e2e-tenant-a|$TENANT_B_ID|Tenant B Parent"
  "uat-b-student|student|e2e-tenant-a|$TENANT_B_ID|Tenant B Student"
  "uat-aa-super-admin|super-admin|e2e-tenant-aa|$TENANT_AA_ID|Tenant AA Super Admin"
  "uat-aa-tenant-admin|admin|e2e-tenant-aa|$TENANT_AA_ID|Tenant AA Admin"
  "uat-bb-super-admin|super-admin|e2e-tenant-bb|$TENANT_BB_ID|Tenant BB Super Admin"
  "uat-bb-tenant-admin|admin|e2e-tenant-bb|$TENANT_BB_ID|Tenant BB Admin"
  "uat-bb-principal|principal|e2e-tenant-bb|$TENANT_BB_ID|Tenant BB Principal"
  "uat-bb-health-admin|health_admin|e2e-tenant-bb|$TENANT_BB_ID|Tenant BB Health Admin"
  "uat-bb-parent|guardian|e2e-tenant-bb|$TENANT_BB_ID|Tenant BB Parent"
)
USER_DOMAIN="${UATENV_USER_DOMAIN:-proctira-uat.test}"

TMP="$(mktemp -d "$UATENV_SEC/.kc.XXXXXX")"
chmod 700 "$TMP"
trap 'rm -rf "$TMP"' EXIT
TOKEN=''

kc_token() {
  TOKEN="$(
    printf 'url = "%s/realms/master/protocol/openid-connect/token"\ndata-urlencode = "grant_type=password"\ndata-urlencode = "client_id=admin-cli"\ndata-urlencode = "username=%s"\ndata-urlencode = "password=%s"\n' \
      "$KC" "$KEYCLOAK_ADMIN" "$KEYCLOAK_ADMIN_PASSWORD" \
      | curl -sS --fail --config - \
      | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])'
  )" || uatenv_die "could not get a Keycloak admin token from $KC"
}

# kc METHOD PATH [BODY_FILE] -> body on stdout; fails on HTTP >= 400.
kc() {
  local method="$1" path="$2" body="${3:-}" code
  local args=(-sS -o "$TMP/resp" -w '%{http_code}' -X "$method" -H 'Content-Type: application/json')
  [[ -n "$body" ]] && args+=(--data-binary "@$body")
  code="$(printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | curl "${args[@]}" --config - "$KC/admin/realms/$REALM$path")"
  if [[ "$code" -ge 400 ]]; then
    uatenv_log "Keycloak $method $path -> HTTP $code: $(head -c 300 "$TMP/resp")"
    return 1
  fi
  cat "$TMP/resp"
}

json_body() { # json_body FILE PYTHON_EXPR_PRINTING_JSON  (env vars in, file mode 600 out)
  local file="$1"
  shift
  (umask 077 && python3 -c "$1" >"$file")
}

apply_realm_deltas() {
  [[ -f "$RENDERED_REALM" ]] || uatenv_die "rendered realm missing: $RENDERED_REALM"
  uatenv_log "realm security settings"
  REALM_FILE="$RENDERED_REALM" json_body "$TMP/realm.json" '
import json, os
r = json.load(open(os.environ["REALM_FILE"]))
keys = ["sslRequired", "bruteForceProtected", "permanentLockout", "failureFactor", "passwordPolicy", "registrationAllowed", "resetPasswordAllowed", "smtpServer"]
print(json.dumps({k: r[k] for k in keys if k in r}))'
  kc PUT "" "$TMP/realm.json" >/dev/null

  uatenv_log "realm roles"
  local role
  for role in $(python3 -c 'import json,sys; print(" ".join(x["name"] for x in json.load(open(sys.argv[1]))["roles"]["realm"]))' "$RENDERED_REALM"); do
    if ! kc GET "/roles/$role" >/dev/null 2>&1; then
      ROLE="$role" json_body "$TMP/role.json" 'import json,os; print(json.dumps({"name": os.environ["ROLE"], "description": "UAT catalogue role " + os.environ["ROLE"]}))'
      kc POST /roles "$TMP/role.json" >/dev/null
      uatenv_log "  created role $role"
    fi
  done

  uatenv_log "client proctira-gateway (secret, redirect URIs, web origins)"
  local cid
  cid="$(kc GET '/clients?clientId=proctira-gateway' | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d[0]["id"] if d else "")')"
  [[ -n "$cid" ]] || uatenv_die "client proctira-gateway not found in realm $REALM"
  kc GET "/clients/$cid" >"$TMP/client-current.json"
  REALM_FILE="$RENDERED_REALM" CUR="$TMP/client-current.json" json_body "$TMP/client.json" '
import json, os
want = next(c for c in json.load(open(os.environ["REALM_FILE"]))["clients"] if c["clientId"] == "proctira-gateway")
cur = json.load(open(os.environ["CUR"]))
for k in ["secret", "redirectUris", "webOrigins"]:
    cur[k] = want[k]
cur.setdefault("attributes", {})["post.logout.redirect.uris"] = want["attributes"]["post.logout.redirect.uris"]
print(json.dumps(cur))'
  rm -f "$TMP/client-current.json"
  kc PUT "/clients/$cid" "$TMP/client.json" >/dev/null

  uatenv_log "user profile: unmanaged attributes ADMIN_EDIT (tenant_id/tenant_slug kept, not user-editable)"
  kc GET /users/profile >"$TMP/profile.json"
  CUR="$TMP/profile.json" json_body "$TMP/profile-new.json" '
import json, os
p = json.load(open(os.environ["CUR"]))
p["unmanagedAttributePolicy"] = "ADMIN_EDIT"
print(json.dumps(p))'
  kc PUT /users/profile "$TMP/profile-new.json" >/dev/null
}

# X3 (D-UFG-08): confidential service-account-only client for Keycloak-sent reset and invite
# emails. Its secret is read from gateway.env inside python (never argv or stdout); its service
# account holds exactly the realm-management roles in ADMIN_API_ROLES (extras are removed).
ADMIN_API_CLIENT=proctira-admin-api
ADMIN_API_ROLES=(view-users manage-users)
apply_admin_api_client() {
  local gw="$UATENV_SEC/gateway.env" cid sa rm role
  [[ -f "$gw" ]] || uatenv_die "gateway.env missing: run uatenv-secrets.sh first"
  uatenv_log "client $ADMIN_API_CLIENT (service account: realm-management ${ADMIN_API_ROLES[*]})"
  cid="$(kc GET "/clients?clientId=$ADMIN_API_CLIENT" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d[0]["id"] if d else "")')"
  if [[ -n "$cid" ]]; then kc GET "/clients/$cid" >"$TMP/admin-client-current.json"; else echo '{}' >"$TMP/admin-client-current.json"; fi
  GW_FILE="$gw" CUR="$TMP/admin-client-current.json" CLIENT="$ADMIN_API_CLIENT" json_body "$TMP/admin-client.json" '
import json, os
secret = next((l.split("=", 1)[1].rstrip("\n") for l in open(os.environ["GW_FILE"]) if l.startswith("KEYCLOAK_ADMIN_CLIENT_SECRET=")), "")
if not secret:
    raise SystemExit("KEYCLOAK_ADMIN_CLIENT_SECRET missing from gateway.env")
cur = json.load(open(os.environ["CUR"]))
cur.update({
  "clientId": os.environ["CLIENT"], "name": "Proctira gateway admin API (UAT)", "enabled": True,
  "protocol": "openid-connect", "publicClient": False, "clientAuthenticatorType": "client-secret",
  "secret": secret, "serviceAccountsEnabled": True, "standardFlowEnabled": False,
  "implicitFlowEnabled": False, "directAccessGrantsEnabled": False,
  "redirectUris": [], "webOrigins": [],
})
print(json.dumps(cur))'
  rm -f "$TMP/admin-client-current.json"
  if [[ -n "$cid" ]]; then
    kc PUT "/clients/$cid" "$TMP/admin-client.json" >/dev/null
  else
    kc POST /clients "$TMP/admin-client.json" >/dev/null
    cid="$(kc GET "/clients?clientId=$ADMIN_API_CLIENT" | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["id"])')"
    uatenv_log "  created client $ADMIN_API_CLIENT"
  fi
  rm -f "$TMP/admin-client.json"
  # Keycloak 26.8+ refuses Admin REST calls (401) unless the token carries the built-in
  # kc-admin-api client scope; make it a default scope of this client when the realm has it.
  local scope
  scope="$(kc GET /client-scopes | python3 -c 'import json,sys; print(next((s["id"] for s in json.load(sys.stdin) if s.get("name") == "kc-admin-api"), ""))')"
  if [[ -n "$scope" ]]; then
    kc PUT "/clients/$cid/default-client-scopes/$scope" >/dev/null
  else
    uatenv_log "  realm has no kc-admin-api client scope (Keycloak before 26.8): none needed"
  fi
  sa="$(kc GET "/clients/$cid/service-account-user" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')"
  rm="$(kc GET '/clients?clientId=realm-management' | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["id"])')"
  for role in "${ADMIN_API_ROLES[@]}"; do
    kc GET "/clients/$rm/roles/$role" >>"$TMP/admin-roles.jsonl"
    printf '\n' >>"$TMP/admin-roles.jsonl"
  done
  python3 -c 'import json,sys; print(json.dumps([json.loads(l) for l in open(sys.argv[1]) if l.strip()]))' \
    "$TMP/admin-roles.jsonl" >"$TMP/admin-roles.json"
  rm -f "$TMP/admin-roles.jsonl"
  kc POST "/users/$sa/role-mappings/clients/$rm" "$TMP/admin-roles.json" >/dev/null
  # Least privilege: drop any other realm-management role from the service account.
  kc GET "/users/$sa/role-mappings/clients/$rm" | KEEP="${ADMIN_API_ROLES[*]}" json_body "$TMP/admin-extra.json" '
import json, os, sys
keep = set(os.environ["KEEP"].split())
print(json.dumps([r for r in json.load(sys.stdin) if r.get("name") not in keep]))'
  if [[ "$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))))' "$TMP/admin-extra.json")" != 0 ]]; then
    kc DELETE "/users/$sa/role-mappings/clients/$rm" "$TMP/admin-extra.json" >/dev/null
    uatenv_log "  removed extra realm-management roles from $ADMIN_API_CLIENT"
  fi
  rm -f "$TMP/admin-roles.json" "$TMP/admin-extra.json"
}

new_password() { openssl rand -base64 18 | tr '+/' 'kq'; }

tsv_password() { # existing password for username, if any
  [[ -f "$USERS_TSV" ]] || return 0
  awk -F'\t' -v u="$1" '$1 == u { print $5 }' "$USERS_TSV"
}

apply_users() {
  local out="$TMP/users.tsv" spec prefix role slug tid name username pw uid host
  (umask 077 && printf 'username\trole\ttenant_slug\tlogin_host\tpassword\n' >"$out")
  for spec in "${ROLE_USERS[@]}" "${E2E_HARNESS_USERS[@]}"; do
    IFS='|' read -r prefix role slug tid name <<<"$spec"
    username="$prefix@$USER_DOMAIN"
    host="$SCHEME://$slug.$TENANT_BASE$PORT_SUFFIX"
    [[ "$slug" == "$PLATFORM_TENANT" ]] && host="$SCHEME://$ADMIN_HOST$PORT_SUFFIX"
    pw="$(tsv_password "$username")"
    [[ -n "$pw" ]] || pw="$(new_password)"
    U_NAME="$username" U_SLUG="$slug" U_TID="$tid" U_DISPLAY="$name" json_body "$TMP/user.json" '
import json, os
first, _, last = os.environ["U_DISPLAY"].partition(" ")
print(json.dumps({
  "username": os.environ["U_NAME"], "email": os.environ["U_NAME"], "emailVerified": True,
  "enabled": True, "firstName": "UAT " + first, "lastName": last or "User",
  "attributes": {"tenant_id": [os.environ["U_TID"]], "tenant_slug": [os.environ["U_SLUG"]]},
  "requiredActions": [],
}))'
    uid="$(kc GET "/users?username=$username&exact=true" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d[0]["id"] if d else "")')"
    if [[ -z "$uid" ]]; then
      kc POST /users "$TMP/user.json" >/dev/null
      uid="$(kc GET "/users?username=$username&exact=true" | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["id"])')"
      uatenv_log "  created $username ($role)"
    else
      kc PUT "/users/$uid" "$TMP/user.json" >/dev/null
      uatenv_log "  updated $username ($role)"
    fi
    U_PW="$pw" json_body "$TMP/pw.json" 'import json,os; print(json.dumps({"type": "password", "value": os.environ["U_PW"], "temporary": False}))'
    kc PUT "/users/$uid/reset-password" "$TMP/pw.json" >/dev/null
    rm -f "$TMP/pw.json"
    kc GET "/roles/$role" >"$TMP/role-rep.json"
    python3 -c 'import json,sys; print(json.dumps([json.load(open(sys.argv[1]))]))' "$TMP/role-rep.json" >"$TMP/role-list.json"
    kc POST "/users/$uid/role-mappings/realm" "$TMP/role-list.json" >/dev/null
    printf '%s\t%s\t%s\t%s\t%s\n' "$username" "$role" "$slug" "$host" "$pw" >>"$out"
  done
  mv "$out" "$USERS_TSV"
  chmod 600 "$USERS_TSV"
  uatenv_log "credentials file written: $USERS_TSV ($(($(wc -l <"$USERS_TSV") - 1)) users, mode 600)"
}

verify_users() {
  [[ -f "$USERS_TSV" ]] || uatenv_die "no users file: $USERS_TSV"
  local fails=0 username role slug host pw
  while IFS=$'\t' read -r username role slug host pw; do
    [[ "$username" == username ]] && continue
    local result
    result="$(
      printf 'url = "%s/realms/%s/protocol/openid-connect/token"\ndata-urlencode = "grant_type=password"\ndata-urlencode = "client_id=%s"\ndata-urlencode = "client_secret=%s"\ndata-urlencode = "username=%s"\ndata-urlencode = "password=%s"\ndata-urlencode = "scope=openid"\n' \
        "$KC" "$REALM" "$KEYCLOAK_CLIENT_ID" "$KEYCLOAK_CLIENT_SECRET" "$username" "$pw" \
        | curl -sS --config - \
        | EXPECT_ISS="$KEYCLOAK_ISSUER" EXPECT_ROLE="$role" EXPECT_SLUG="$slug" python3 -c '
import base64, json, os, sys
d = json.load(sys.stdin)
if "access_token" not in d:
    print("FAIL no token: " + str(d.get("error", "?")))
    sys.exit(0)
seg = d["access_token"].split(".")[1]
p = json.loads(base64.urlsafe_b64decode(seg + "=" * (-len(seg) % 4)))
roles = p.get("realm_access", {}).get("roles", [])
checks = {
  "iss": p.get("iss") == os.environ["EXPECT_ISS"],
  "tenant_id": bool(p.get("tenant_id")),
  "tenant_slug": p.get("tenant_slug") == os.environ["EXPECT_SLUG"],
  "role": os.environ["EXPECT_ROLE"] in roles,
}
ok = all(checks.values())
print(("PASS" if ok else "FAIL") + " " + " ".join(k + "=" + ("ok" if v else "missing") for k, v in checks.items())
      + " claims=" + ",".join(sorted(p.keys())))'
    )"
    printf '%-48s %-18s %s\n' "$username" "$role" "$result"
    [[ "$result" == PASS* ]] || fails=$((fails + 1))
  done <"$USERS_TSV"
  ((fails == 0)) || uatenv_die "$fails user(s) failed the direct-grant check"
  uatenv_log "all users obtained a token with iss, tenant_id, tenant_slug and their role"
}

kc_token
case "${1:-}" in
  --verify) verify_users ;;
  '')
    apply_realm_deltas
    apply_admin_api_client
    apply_users
    ;;
  *) uatenv_die "usage: uatenv-keycloak.sh [--verify]" ;;
esac

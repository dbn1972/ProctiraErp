#!/usr/bin/env bash
# UAT-only loopback TLS for the proxy (PR A Track 2).
#
#   uatenv-tls-secrets.sh            ensure the UAT CA, the proxy certificate and UATENV_UAT_TLS
#   uatenv-tls-secrets.sh --check    verify chain, SANs, expiry, key match, file modes
#   uatenv-tls-secrets.sh --names    print the uatenv.env key names this script manages
#
# Owner decision (OWNER_DELEGATED_DECISIONS_2026-11-26.md, 2026-11-30): a local
# UAT CA and HTTPS on the UAT proxy, loopback only. The CA is the UAT-internal CA
# that already signs the MinIO certificate (CN=proctira-uatenv internal CA, the
# same files and command as uatenv-secrets.sh; created here when absent). It is
# trusted only by UAT clients that are given runtime/generated/tls/ca.crt and is
# never a public or production CA.
#
#   secrets/tls/ca.key                 CA private key       (mode 600, never committed)
#   secrets/tls/proxy.key              proxy private key    (mode 600, never committed)
#   runtime/generated/tls/ca.crt       CA certificate       (public, 644)
#   runtime/generated/tls/proxy.crt    proxy certificate    (public, 644)
#
# Idempotent: the proxy certificate is reissued only when it is missing, does not
# chain to the CA, expires within 30 days, has different SANs or does not match
# its key. Appends UATENV_UAT_TLS=1 only when the key is absent (an operator's 0
# is kept). UATENV_PROXY_TLS_USER is kept equal to the owner of proxy.key: the
# TLS overlay runs the unprivileged nginx with that uid:gid so it can read a 600
# key without widening its mode. It refuses to run as root, a root-owned
# proxy.key and (in --check) a uid-0 UATENV_PROXY_TLS_USER, because the proxy
# would then run as root. No key material is ever printed.
#
# Rollback: set UATENV_UAT_TLS=0 in secrets/uatenv.env and redeploy; the files
# are inert without docker-compose.uatenv-tls.yml.
set -euo pipefail
# shellcheck source=uatenv-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/uatenv-lib.sh"
U="$UATENV_SEC/uatenv.env"
TLS_SEC="$UATENV_SEC/tls"
TLS_PUB="$UATENV_RT/generated/tls"
CA_KEY="$TLS_SEC/ca.key"
CA_CRT="$TLS_PUB/ca.crt"
KEY="$TLS_SEC/proxy.key"
CRT="$TLS_PUB/proxy.crt"
MANAGED_KEYS=(UATENV_UAT_TLS UATENV_PROXY_TLS_USER)
LEAF_DAYS=397
RENEW_SECONDS=$((30 * 24 * 3600))

cfg() { # key default: shell first, then secrets/uatenv.env, then the default
  local v="${!1:-}"
  [[ -n "$v" ]] || v="$(env_file_get "$U" "$1" 2>/dev/null || true)"
  printf '%s' "${v:-$2}"
}
TENANT_BASE="$(cfg UATENV_TENANT_BASE_DOMAIN proctira.localhost)"
PLATFORM="$(cfg UATENV_PLATFORM_DOMAIN proctira-uat.localhost)"
# Wildcards cover every tenant host and every platform host (api, auth, register, ...).
WANT_SANS="DNS:*.$TENANT_BASE, DNS:*.$PLATFORM, DNS:localhost, IP Address:127.0.0.1"

sans_of() { openssl x509 -in "$1" -noout -ext subjectAltName 2>/dev/null | tail -n +2 | tr -d ' \n' | tr ',' '\n' | sort | tr '\n' ','; }
want_sans() { printf '%s' "$WANT_SANS" | tr -d ' ' | tr ',' '\n' | sort | tr '\n' ','; }
pub_of_key() { openssl pkey -in "$1" -pubout 2>/dev/null | openssl sha256 | awk '{print $NF}'; }
pub_of_crt() { openssl x509 -in "$1" -noout -pubkey 2>/dev/null | openssl sha256 | awk '{print $NF}'; }

# Prints the first reason the proxy certificate is not acceptable; empty when it is.
leaf_problem() {
  [[ -f "$CA_CRT" && -f "$CA_KEY" ]] || { echo "CA missing"; return; }
  [[ -f "$KEY" ]] || { echo "proxy.key missing"; return; }
  [[ -f "$CRT" ]] || { echo "proxy.crt missing"; return; }
  openssl verify -purpose sslserver -CAfile "$CA_CRT" "$CRT" >/dev/null 2>&1 || { echo "proxy.crt does not chain to the UAT CA"; return; }
  openssl x509 -in "$CRT" -noout -checkend "$RENEW_SECONDS" >/dev/null 2>&1 || { echo "proxy.crt expires within 30 days"; return; }
  [[ "$(sans_of "$CRT")" == "$(want_sans)" ]] || { echo "proxy.crt SANs differ"; return; }
  [[ "$(pub_of_key "$KEY")" == "$(pub_of_crt "$CRT")" ]] || { echo "proxy.key does not match proxy.crt"; return; }
}

# The TLS overlay runs nginx as UATENV_PROXY_TLS_USER, the proxy.key owner. A
# uid-0 owner (sudo) would run the proxy as root, so it is refused (SR-A6).
is_root_user() { [[ "${1%%:*}" == 0 || "${1%%:*}" == root ]]; }
ROOT_FIX="run uatenv-tls-secrets.sh as the UAT service user (not root or sudo), or chown secrets/tls/proxy.key to that user (mode stays 600), then rerun"

case "${1:-}" in
  --names)
    printf '%s\n' "${MANAGED_KEYS[@]}"
    exit 0
    ;;
  --check)
    problem="$(leaf_problem)"
    [[ -z "$problem" ]] || uatenv_die "UAT TLS: $problem (run uatenv-tls-secrets.sh)"
    for f in "$CA_KEY" "$KEY"; do
      [[ "$(stat -c '%a' "$f")" == 600 ]] || uatenv_die "$(basename "$f") is mode $(stat -c '%a' "$f"), expected 600"
    done
    for f in "$CA_CRT" "$CRT"; do
      [[ "$(stat -c '%a' "$f")" == 644 ]] || uatenv_die "$(basename "$f") is mode $(stat -c '%a' "$f"), expected 644"
    done
    [[ "$(stat -c '%a' "$TLS_SEC")" == 700 ]] || uatenv_die "secrets/tls is not mode 700"
    for key in "${MANAGED_KEYS[@]}"; do
      grep -q "^$key=." "$U" || uatenv_die "secrets/uatenv.env misses $key"
    done
    ! is_root_user "$(env_file_get "$U" UATENV_PROXY_TLS_USER)" ||
      uatenv_die "UATENV_PROXY_TLS_USER is uid 0; the TLS proxy would run as root ($ROOT_FIX)"
    [[ "$(env_file_get "$U" UATENV_PROXY_TLS_USER)" == "$(stat -c '%u:%g' "$KEY")" ]] ||
      uatenv_die "UATENV_PROXY_TLS_USER is not the owner of proxy.key (rerun uatenv-tls-secrets.sh)"
    uatenv_log "UAT TLS ok: proxy.crt chains to the UAT CA, SANs [$WANT_SANS], $(openssl x509 -in "$CRT" -noout -enddate), UATENV_UAT_TLS=$(env_file_get "$U" UATENV_UAT_TLS)"
    exit 0
    ;;
  '') ;;
  *) uatenv_die "usage: uatenv-tls-secrets.sh [--check|--names]" ;;
esac

# Refuse before creating anything: files made as root would be root-owned.
[[ "$(id -u)" != 0 ]] || uatenv_die "refusing to run as root: the TLS proxy would run as root ($ROOT_FIX)"
if [[ -f "$KEY" ]] && is_root_user "$(stat -c '%u:%g' "$KEY")"; then
  uatenv_die "secrets/tls/proxy.key is owned by root; the TLS proxy would run as root ($ROOT_FIX)"
fi

umask 077
mkdir -p "$UATENV_SEC" "$TLS_SEC" "$TLS_PUB"
chmod 700 "$UATENV_SEC" "$TLS_SEC"
chmod 755 "$TLS_PUB"
touch "$U"
chmod 600 "$U"

# --- UAT CA (same files and command as uatenv-secrets.sh) -------------------
if [[ ! -f "$CA_KEY" ]]; then
  [[ -f "$CA_CRT" ]] && uatenv_die "ca.crt exists without ca.key; restore the key or remove both (this reissues MinIO and proxy certificates)"
  openssl req -x509 -newkey rsa:3072 -nodes -days 825 -subj '/CN=proctira-uatenv internal CA' \
    -keyout "$CA_KEY" -out "$CA_CRT" >/dev/null 2>&1
  uatenv_log "created the UAT-internal CA (secrets/tls/ca.key, runtime/generated/tls/ca.crt)"
fi
[[ -f "$CA_CRT" ]] || uatenv_die "ca.key exists without runtime/generated/tls/ca.crt; restore the CA certificate"
openssl x509 -in "$CA_CRT" -noout -ext basicConstraints 2>/dev/null | grep -q 'CA:TRUE' ||
  uatenv_die "runtime/generated/tls/ca.crt is not a CA certificate"
chmod 600 "$CA_KEY"
chmod 644 "$CA_CRT"

# --- Proxy certificate ------------------------------------------------------
problem="$(leaf_problem)"
if [[ -n "$problem" ]]; then
  uatenv_log "issuing the proxy certificate ($problem)"
  # Never outlive the CA.
  ca_left=$((($(date -d "$(openssl x509 -in "$CA_CRT" -noout -enddate | cut -d= -f2)" +%s) - $(date +%s)) / 86400))
  ((ca_left > 31)) || uatenv_die "the UAT CA expires in $ca_left days; rotate it first (remove ca.key and ca.crt, rerun uatenv-secrets.sh and this script, redeploy)"
  days=$LEAF_DAYS
  ((ca_left < days)) && days=$ca_left
  WORK="$(mktemp -d)"
  trap 'rm -rf "$WORK"' EXIT
  [[ -f "$KEY" ]] || openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$KEY" >/dev/null 2>&1
  chmod 600 "$KEY"
  printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\nkeyUsage=critical,digitalSignature,keyEncipherment\nbasicConstraints=critical,CA:FALSE\n' \
    "$(printf '%s' "$WANT_SANS" | sed 's/IP Address:/IP:/')" >"$WORK/ext"
  openssl req -new -key "$KEY" -subj "/CN=proctira-uatenv proxy ($TENANT_BASE)" -out "$WORK/csr" >/dev/null 2>&1
  openssl x509 -req -in "$WORK/csr" -CA "$CA_CRT" -CAkey "$CA_KEY" -set_serial "0x$(openssl rand -hex 16)" \
    -days "$days" -sha256 -extfile "$WORK/ext" -out "$WORK/crt" >/dev/null 2>&1
  [[ "$(pub_of_key "$KEY")" == "$(pub_of_crt "$WORK/crt")" ]] || uatenv_die "issued certificate does not match proxy.key"
  install -m 644 "$WORK/crt" "$CRT"
  rm -rf "$WORK"
  trap - EXIT
  problem="$(leaf_problem)"
  [[ -z "$problem" ]] || uatenv_die "proxy certificate check failed after issuing: $problem"
else
  uatenv_log "proxy certificate is current; nothing reissued"
fi
chmod 600 "$KEY"
chmod 644 "$CRT"

# --- Overlay switch and proxy user -----------------------------------------
grep -q '^UATENV_UAT_TLS=' "$U" || printf 'UATENV_UAT_TLS=1\n' >>"$U"
owner="$(stat -c '%u:%g' "$KEY")"
! is_root_user "$owner" || uatenv_die "secrets/tls/proxy.key is owned by root; the TLS proxy would run as root ($ROOT_FIX)"
if [[ "$(env_file_get "$U" UATENV_PROXY_TLS_USER 2>/dev/null || true)" != "$owner" ]]; then
  tmp="$(mktemp "$UATENV_SEC/.uatenv.env.XXXXXX")"
  grep -v '^UATENV_PROXY_TLS_USER=' "$U" >"$tmp" || true
  printf 'UATENV_PROXY_TLS_USER=%s\n' "$owner" >>"$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$U"
fi
chmod 600 "$U"
uatenv_log "UAT TLS ready: proxy.crt [$WANT_SANS], $(openssl x509 -in "$CRT" -noout -enddate), UATENV_UAT_TLS=$(env_file_get "$U" UATENV_UAT_TLS) (verify: --check)"

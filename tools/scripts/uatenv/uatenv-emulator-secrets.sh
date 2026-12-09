#!/usr/bin/env bash
# Generate the UAT-only provider emulator settings and test secrets (PR A Track 1).
#
#   uatenv-emulator-secrets.sh            add missing keys to secrets/uatenv.env
#   uatenv-emulator-secrets.sh --names    print the key names this script manages
#   uatenv-emulator-secrets.sh --check    verify every key is present and the file is mode 600
#
# Idempotent: runs uatenv-secrets.sh first (base files and the internal CA), then
# appends only absent keys, so a second run changes nothing. Values are random
# (openssl) UAT-only test secrets for the local emulators in
# infrastructure/uat-ec2/docker-compose.uatenv-emulators.yml; they are never
# real provider credentials and are never printed. Honours UATENV_HOME, so the
# same script serves the live UAT home (Track 5) and a scratch home.
#
# Rollback: set UATENV_EMULATORS=0 in secrets/uatenv.env and redeploy; the keys
# below are inert without the emulator overlay.
set -euo pipefail
# shellcheck source=uatenv-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/uatenv-lib.sh"

U="$UATENV_SEC/uatenv.env"

# Digest-pinned images (node from the local image; mailpit from `docker pull axllent/mailpit:v1.27`).
EMULATOR_IMAGE_DEFAULT='node:20-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293'
MAILPIT_IMAGE_DEFAULT='axllent/mailpit:v1.27@sha256:e22dce5b36f93c77082e204a3942fb6b283b7896e057458400a4c88344c3df68'

MANAGED_KEYS=(
  UATENV_EMULATORS UATENV_EMULATOR_IMAGE UATENV_MAILPIT_IMAGE
  EMULATOR_CAPTURE_TOKEN MAILPIT_UI_AUTH
  PROVIDER_MODE_FEES PROVIDER_MODE_NOTIFICATION ALLOW_PROVIDER_EMULATORS
  RAZORPAY_KEY_ID RAZORPAY_KEY_SECRET RAZORPAY_WEBHOOK_SECRET RAZORPAY_EMULATOR_WEBHOOK_URL
  RAZORPAY_API_BASE_URL
  MSG91_AUTH_KEY MSG91_TEMPLATE_ID MSG91_API_BASE_URL
  SES_REGION SES_FROM_ADDRESS AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY SES_API_BASE_URL
  FCM_PROJECT_ID FCM_CLIENT_EMAIL FCM_PRIVATE_KEY FCM_EMULATOR_PUBLIC_KEY
  FCM_API_BASE_URL FCM_TOKEN_URL
  UATENV_SMTP_HOST UATENV_SMTP_PORT UATENV_SMTP_FROM
)

case "${1:-}" in
  --names)
    printf '%s\n' "${MANAGED_KEYS[@]}"
    exit 0
    ;;
  --check)
    [[ -f "$U" ]] || uatenv_die "secrets/uatenv.env missing (run uatenv-emulator-secrets.sh)"
    missing=()
    for key in "${MANAGED_KEYS[@]}"; do
      grep -q "^$key=." "$U" || missing+=("$key")
    done
    mode="$(stat -c '%a' "$U")"
    [[ "$mode" == "600" ]] || uatenv_die "secrets/uatenv.env is mode $mode, expected 600"
    ((${#missing[@]} == 0)) || uatenv_die "missing emulator keys: ${missing[*]}"
    uatenv_log "emulator keys present (${#MANAGED_KEYS[@]} names), secrets/uatenv.env mode 600"
    exit 0
    ;;
  '') ;;
  *) uatenv_die "usage: uatenv-emulator-secrets.sh [--names|--check]" ;;
esac

# Base files, modes and the internal CA first (also idempotent).
bash "$(dirname "${BASH_SOURCE[0]}")/uatenv-secrets.sh"

umask 077

hex() { openssl rand -hex "${1:-32}"; }
# alnum N [charset]: N random characters from openssl output (no SIGPIPE under pipefail).
alnum() {
  local n="$1" set="${2:-A-Za-z0-9}" s=''
  while ((${#s} < n)); do
    s+="$(openssl rand -base64 96 | tr -dc "$set")"
  done
  printf '%s' "${s:0:n}"
}
# ensure KEY VALUE: append KEY=VALUE to uatenv.env only when KEY is absent.
ensure() {
  local key="$1" value="$2"
  touch "$U"
  chmod 600 "$U"
  if ! grep -q "^$key=" "$U"; then
    printf '%s=%s\n' "$key" "$value" >>"$U"
  fi
}
has() { grep -q "^$1=" "$U"; }

# --- Overlay switch and images -------------------------------------------------
ensure UATENV_EMULATORS 1
ensure UATENV_EMULATOR_IMAGE "$EMULATOR_IMAGE_DEFAULT"
ensure UATENV_MAILPIT_IMAGE "$MAILPIT_IMAGE_DEFAULT"
ensure EMULATOR_CAPTURE_TOKEN "$(hex 32)"
ensure MAILPIT_UI_AUTH "uat:$(hex 16)"

# --- Per-domain live mode (PROVIDER_MODE itself stays sandbox) -----------------
ensure PROVIDER_MODE_FEES live
ensure PROVIDER_MODE_NOTIFICATION live
# The gateway runs NODE_ENV=production; endpoint overrides are refused without this.
ensure ALLOW_PROVIDER_EMULATORS 1

# --- Razorpay (test-mode shaped key id; emulator only) -------------------------
ensure RAZORPAY_KEY_ID "rzp_test_$(alnum 14)"
ensure RAZORPAY_KEY_SECRET "$(alnum 24)"
ensure RAZORPAY_WEBHOOK_SECRET "$(hex 32)"
ensure RAZORPAY_EMULATOR_WEBHOOK_URL http://api-gateway:3000/api/v1/fees/webhooks/razorpay
ensure RAZORPAY_API_BASE_URL http://razorpay-emulator:4000/v1

# --- MSG91 ----------------------------------------------------------------------
ensure MSG91_AUTH_KEY "$(alnum 32)"
ensure MSG91_TEMPLATE_ID "$(hex 12)"
ensure MSG91_API_BASE_URL http://msg91-emulator:4000/api/v5

# --- Amazon SES v2 (emulator verifies SigV4 with these) -------------------------
ensure SES_REGION ap-south-1
ensure SES_FROM_ADDRESS no-reply@proctira-uat.test
ensure AWS_ACCESS_KEY_ID "AKIAUATEMU$(alnum 10 'A-Z0-9')"
ensure AWS_SECRET_ACCESS_KEY "$(alnum 40)"
ensure SES_API_BASE_URL http://ses-emulator:4000

# --- FCM HTTP v1 (one RSA-2048 service-account pair; public half to the emulator) -
ensure FCM_PROJECT_ID proctira-uat-emulator
ensure FCM_CLIENT_EMAIL uat-push@proctira-uat-emulator.iam.gserviceaccount.com
if ! has FCM_PRIVATE_KEY; then
  has FCM_EMULATOR_PUBLIC_KEY && uatenv_die "FCM_EMULATOR_PUBLIC_KEY is set without FCM_PRIVATE_KEY; remove both to regenerate"
  KEYDIR="$(mktemp -d)"
  trap 'rm -rf "$KEYDIR"' EXIT
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$KEYDIR/fcm.key" >/dev/null 2>&1
  openssl pkey -in "$KEYDIR/fcm.key" -pubout -out "$KEYDIR/fcm.pub" >/dev/null 2>&1
  # One line per value with literal \n (the app and the emulator expand it).
  ensure FCM_PRIVATE_KEY "$(awk 'BEGIN { ORS = "\\n" } { print }' "$KEYDIR/fcm.key")"
  ensure FCM_EMULATOR_PUBLIC_KEY "$(awk 'BEGIN { ORS = "\\n" } { print }' "$KEYDIR/fcm.pub")"
  rm -rf "$KEYDIR"
  trap - EXIT
elif ! has FCM_EMULATOR_PUBLIC_KEY; then
  uatenv_die "FCM_PRIVATE_KEY is set without FCM_EMULATOR_PUBLIC_KEY; remove both to regenerate"
fi
ensure FCM_API_BASE_URL http://fcm-emulator:4000
ensure FCM_TOKEN_URL http://fcm-emulator:4000/token

# --- Keycloak reset-credentials mail -> Mailpit (rendered into the realm) -------
ensure UATENV_SMTP_HOST mailpit
ensure UATENV_SMTP_PORT 1025
ensure UATENV_SMTP_FROM no-reply@proctira-uat.test

chmod 600 "$U"
uatenv_log "emulator keys ready: ${#MANAGED_KEYS[@]} names in secrets/uatenv.env (names: --names; verify: --check)"

#!/usr/bin/env bash
# PRT-T04-1 — continuous WAL archiving to the encrypted offsite copy (PITR).
# Postgres archive_command copies each closed WAL segment (and .history /
# .backup files) into WAL_ARCHIVE_DIR atomically (<name>.part, then rename).
# This shipper takes each finished file, gzip-compresses and age-encrypts it in
# one pipe, uploads it to ${PITR_OFFSITE_URI}/wal/<name>.gz.age with one
# put-object call that sets Object Lock (backup_offsite_sync), reads the size
# back, and only then deletes the local copy. A failed upload keeps the file
# for the next pass, so the local archive is the buffer while offsite is down.
#
# Usage (dr-tools image, wal-shipper service in docker-compose.production.yml):
#   bash tools/scripts/pg-wal-ship.sh          # loop forever
#   bash tools/scripts/pg-wal-ship.sh --once   # one pass, exit 1 if any file failed
# Env:
#   PITR_OFFSITE_URI      s3://bucket/prefix/ (required); WAL goes under wal/
#   BACKUP_AGE_RECIPIENT  age public key (required; WAL is never shipped plaintext)
#   WAL_ARCHIVE_DIR       local archive written by archive_command (default /wal-archive)
#   WAL_SHIP_INTERVAL     seconds between passes (default 10)
#   WAL_SHIP_HEARTBEAT    file touched after every pass with no failure
#                         (default /tmp/wal-ship.heartbeat; the compose
#                         healthcheck fails when it goes stale)
#   BACKUP_S3_SSE, BACKUP_S3_SSE_KMS_KEY_ID, BACKUP_S3_OBJECT_LOCK_MODE,
#   BACKUP_S3_OBJECT_LOCK_RETAIN_DAYS, BACKUP_S3_OBJECT_LOCK_GOVERNANCE_UNTIL
#                         as for pg-backup.sh (backup-crypto.sh)
#   AWS_* credentials / AWS_ENDPOINT_URL for the aws CLI
set -euo pipefail
umask 077
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=tools/scripts/backup-crypto.sh
source "$ROOT/tools/scripts/backup-crypto.sh"
ONCE=0
case "${1:-}" in
  --once) ONCE=1 ;;
  '') ;;
  *)
    echo "usage: pg-wal-ship.sh [--once]" >&2
    exit 64
    ;;
esac
URI="${PITR_OFFSITE_URI:?PITR_OFFSITE_URI is required (s3://bucket/prefix/)}"
[[ "$URI" == s3://*/* ]] || {
  echo "ERROR: PITR_OFFSITE_URI must be s3://bucket/prefix/ (got '${URI}')" >&2
  exit 1
}
ARCHIVE="${WAL_ARCHIVE_DIR:-/wal-archive}"
INTERVAL="${WAL_SHIP_INTERVAL:-10}"
HEARTBEAT="${WAL_SHIP_HEARTBEAT:-/tmp/wal-ship.heartbeat}"
[[ "$INTERVAL" =~ ^[0-9]+$ ]] && ((INTERVAL >= 1)) || {
  echo "ERROR: WAL_SHIP_INTERVAL must be a whole number of seconds >= 1" >&2
  exit 1
}
[[ -d "$ARCHIVE" ]] || {
  echo "ERROR: WAL_ARCHIVE_DIR ${ARCHIVE} is not a directory" >&2
  exit 1
}
# WAL holds every row change; it is shipped encrypted or not at all.
if [[ -z "${BACKUP_AGE_RECIPIENT//[[:space:]]/}" ]]; then
  echo "ERROR: BACKUP_AGE_RECIPIENT is required; WAL is never shipped unencrypted" >&2
  exit 1
fi
unset BACKUP_GPG_RECIPIENT BACKUP_ALLOW_PLAINTEXT
export BACKUP_ENCRYPT=1
backup_encryption_preflight
resolve_object_lock_mode
export BACKUP_OFFSITE_URI="${URI%/}/wal/"
export BACKUP_REQUIRE_OFFSITE=1
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
log() { echo "$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ) $*"; }
# Ships one archive file. Returns non-zero (and keeps the local file) on any failure.
ship_one() {
  local name="$1" src="${ARCHIVE}/$1" out="${WORK}/$1.gz.age" size got path bucket key
  # Postgres archive file names only: segments, .history, .backup, .partial.
  [[ "$name" =~ ^[0-9A-F]{8}([0-9A-F]{16})?(\.history|\.[0-9A-F]{8}\.backup|\.partial)?$ ]] || {
    log "SKIP unexpected file ${name}" >&2
    return 0
  }
  gzip -c "$src" | age -e -r "$BACKUP_AGE_RECIPIENT" -o "$out" || return 1
  # backup_offsite_sync exits on error; the subshell keeps the loop alive.
  (backup_offsite_sync "$out") >&2 || {
    rm -f "$out"
    return 1
  }
  size="$(wc -c <"$out" | tr -d ' ')"
  path="${BACKUP_OFFSITE_URI#s3://}"
  bucket="${path%%/*}"
  key="${path#*/}${name}.gz.age"
  got="$(aws s3api head-object --bucket "$bucket" --key "$key" --query ContentLength --output text)" || got=''
  rm -f "$out"
  if [[ "$got" != "$size" ]]; then
    log "ERROR ${key}: offsite size '${got}', expected ${size}; keeping ${name}" >&2
    return 1
  fi
  rm -f "$src"
  log "shipped ${name} ${size}"
}
# One pass over the finished files, oldest first (C-sorted glob; busybox find
# in the image has no -printf). Fails when any file could not be shipped.
ship_pass() {
  local failed=0 f name
  local LC_ALL=C
  shopt -s nullglob
  for f in "$ARCHIVE"/*; do
    name="${f##*/}"
    [[ -f "$f" && "$name" != *.part ]] || continue
    ship_one "$name" || failed=$((failed + 1))
  done
  shopt -u nullglob
  ((failed == 0))
}
log "pg-wal-ship start uri=${BACKUP_OFFSITE_URI} lock=${BACKUP_S3_OBJECT_LOCK_MODE:-none}"
while true; do
  if ship_pass; then
    touch "$HEARTBEAT"
    ((ONCE == 1)) && exit 0
  else
    log "WARN pass had failures; files kept for the next pass" >&2
    ((ONCE == 1)) && exit 1
  fi
  sleep "$INTERVAL"
done

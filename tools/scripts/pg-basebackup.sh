#!/usr/bin/env bash
# PRT-T04-1 — physical base backup for point-in-time recovery.
# pg_basebackup (tar format, gzip, no WAL in the tar: -X none, the WAL comes
# from the offsite archive pg-wal-ship.sh writes) is age-encrypted in the same
# pipe, so the plaintext cluster image never touches disk. The ciphertext is
# uploaded to ${PITR_OFFSITE_URI}/base/base-<UTC>.tar.gz.age with Object Lock
# (backup_offsite_sync), its size is read back, and the local ciphertext is
# deleted. Prints the offsite key as the last line.
#
# Usage (dr-tools image):
#   BASEBACKUP_DATABASE_URL=postgresql://<replication role>@host/postgres \
#     bash tools/scripts/pg-basebackup.sh
#   ... | bash tools/scripts/pg-basebackup.sh -
#     reads the pg_basebackup -D - -Ft -X none -z stream from stdin, for hosts
#     where only the database container may open a replication connection
#     (single-node compose, docs/runbooks/restore.md §7). Run the producer
#     under `set -o pipefail`: this script cannot see the producer's exit code.
# Env:
#   PITR_OFFSITE_URI          s3://bucket/prefix/ (required); base backups go under base/
#   BACKUP_AGE_RECIPIENT      age public key (required)
#   BASEBACKUP_DATABASE_URL   replication-capable connection (when not reading stdin)
#   BACKUP_VERIFY_DECRYPT     1: decrypt the ciphertext into a pipe and require a
#                             backup_label in the tar (needs BACKUP_AGE_IDENTITY_FILE
#                             or BACKUP_AGE_IDENTITY; skipped with a warning otherwise)
#   BACKUP_S3_* / AWS_*       as for pg-backup.sh (backup-crypto.sh)
set -euo pipefail
umask 077
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=tools/scripts/backup-crypto.sh
source "$ROOT/tools/scripts/backup-crypto.sh"
FROM_STDIN=0
case "${1:-}" in
  -) FROM_STDIN=1 ;;
  '') ;;
  *)
    echo "usage: pg-basebackup.sh [-]" >&2
    exit 64
    ;;
esac
URI="${PITR_OFFSITE_URI:?PITR_OFFSITE_URI is required (s3://bucket/prefix/)}"
[[ "$URI" == s3://*/* ]] || {
  echo "ERROR: PITR_OFFSITE_URI must be s3://bucket/prefix/ (got '${URI}')" >&2
  exit 1
}
if [[ -z "${BACKUP_AGE_RECIPIENT//[[:space:]]/}" ]]; then
  echo "ERROR: BACKUP_AGE_RECIPIENT is required; base backups are never kept unencrypted" >&2
  exit 1
fi
if ((FROM_STDIN == 1)); then
  [[ ! -t 0 ]] || {
    echo "ERROR: '-' reads the pg_basebackup tar stream from stdin, but stdin is a terminal" >&2
    exit 64
  }
else
  : "${BASEBACKUP_DATABASE_URL:?BASEBACKUP_DATABASE_URL is required (or pass - to read stdin)}"
fi
unset BACKUP_GPG_RECIPIENT BACKUP_ALLOW_PLAINTEXT
export BACKUP_ENCRYPT=1
backup_encryption_preflight
resolve_object_lock_mode
export BACKUP_OFFSITE_URI="${URI%/}/base/"
export BACKUP_REQUIRE_OFFSITE=1
TS="$(date -u +%Y%m%dT%H%M%SZ)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
OUT="${WORK}/base-${TS}.tar.gz.age"
echo "==> base backup ${TS} → ${OUT##*/}" >&2
if ((FROM_STDIN == 1)); then
  age -e -r "$BACKUP_AGE_RECIPIENT" -o "$OUT"
else
  pg_basebackup -d "$BASEBACKUP_DATABASE_URL" -D - -Ft -X none -c fast -z -l "proctira ${TS}" \
    | age -e -r "$BACKUP_AGE_RECIPIENT" -o "$OUT"
fi
SIZE="$(wc -c <"$OUT" | tr -d ' ')"
if ((SIZE < 1024)); then
  echo "ERROR: base backup is suspiciously small (${SIZE} bytes); not uploading" >&2
  exit 1
fi
if [[ "${BACKUP_VERIFY_DECRYPT:-}" == "1" || "${BACKUP_VERIFY_DECRYPT:-}" == "true" ]]; then
  if [[ -z "${BACKUP_AGE_IDENTITY_FILE:-}" && -z "${BACKUP_AGE_IDENTITY:-}" ]]; then
    echo "WARNING: BACKUP_VERIFY_DECRYPT=1 but no age identity; decrypt check skipped" >&2
  else
    # grep reads the whole listing (no -q), so tar never dies of SIGPIPE.
    if ! backup_stream_plaintext "$OUT" | tar -tzf - | grep -Ex '(\./)?backup_label' >/dev/null; then
      echo "ERROR: ${OUT##*/} does not decrypt to a base backup tar with a backup_label" >&2
      exit 1
    fi
    echo "==> Verified: ${OUT##*/} decrypts to a base backup (backup_label present)" >&2
  fi
fi
backup_offsite_sync "$OUT"
path="${BACKUP_OFFSITE_URI#s3://}"
bucket="${path%%/*}"
key="${path#*/}${OUT##*/}"
got="$(aws s3api head-object --bucket "$bucket" --key "$key" --query ContentLength --output text)"
if [[ "$got" != "$SIZE" ]]; then
  echo "ERROR: offsite ${key} is ${got} bytes, expected ${SIZE}" >&2
  exit 1
fi
echo "==> Base backup offsite: s3://${bucket}/${key} (${SIZE} bytes)" >&2
echo "s3://${bucket}/${key}"

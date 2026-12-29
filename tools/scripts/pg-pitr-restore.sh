#!/usr/bin/env bash
# PRT-T04-1 — stage a point-in-time recovery from the encrypted offsite copy.
# Fetches one base backup (pg-basebackup.sh) and the WAL archived after it
# (pg-wal-ship.sh) from ${PITR_OFFSITE_URI}, decrypts both into pipes (no
# ciphertext or plaintext copy outside the target directory), unpacks the base
# into PITR_PGDATA, puts the WAL under PITR_PGDATA/pitr-wal/, and writes the
# recovery settings (restore_command, recovery_target_time or end of WAL,
# recovery_target_timeline, promote) plus recovery.signal. Starting Postgres
# on PITR_PGDATA then replays to the target and promotes; the runbook step
# (docs/runbooks/restore.md §7) waits for pg_is_in_recovery() = false.
#
# Usage (dr-tools image, run where the age identity is available):
#   bash tools/scripts/pg-pitr-restore.sh <target> [base]
#     target  latest | 'YYYY-MM-DD HH:MM:SS[.ffffff]<zone>' with zone Z, +HH, +HH:MM
#             or -HH[:MM] (an explicit zone is required; recovery stops before
#             the first transaction that committed after the target)
#     base    auto (default: newest base backup started before the target) |
#             base/base-<UTC>.tar.gz.age (key under PITR_OFFSITE_URI)
# Env:
#   PITR_OFFSITE_URI   s3://bucket/prefix/ (required), the pg-wal-ship.sh /
#                      pg-basebackup.sh prefix
#   PITR_PGDATA        empty directory the restored server will start on (required)
#   PITR_TIMELINE      latest (default) | current
#   PITR_CHOWN         uid:gid for the restored files (70:70 for the postgis
#                      alpine image); needs root
#   BACKUP_AGE_IDENTITY_FILE | BACKUP_AGE_IDENTITY   age identity (required)
#   AWS_* credentials / AWS_ENDPOINT_URL for the aws CLI (read-only is enough)
# Prints key=value lines: base, baseStartWal, walFiles, target, timeline.
set -euo pipefail
umask 077
# Byte-order compares and sorts for WAL file names.
export LC_ALL=C
TARGET="${1:?usage: pg-pitr-restore.sh <latest|timestamp> [auto|base/base-<UTC>.tar.gz.age]}"
BASE="${2:-auto}"
URI="${PITR_OFFSITE_URI:?PITR_OFFSITE_URI is required (s3://bucket/prefix/)}"
PGDATA_DIR="${PITR_PGDATA:?PITR_PGDATA is required (empty directory to restore into)}"
TIMELINE="${PITR_TIMELINE:-latest}"
die() {
  echo "ERROR: $*" >&2
  exit 1
}
[[ "$URI" == s3://*/* ]] || die "PITR_OFFSITE_URI must be s3://bucket/prefix/ (got '${URI}')"
[[ "$TIMELINE" == latest || "$TIMELINE" == current ]] || die "PITR_TIMELINE must be latest or current"
# The target ends up inside postgresql.auto.conf: accept only this exact shape.
TS_RE='^([0-9]{4}-[0-9]{2}-[0-9]{2})[ T]([0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?)(Z|[+-][0-9]{2}(:[0-9]{2})?)$'
PG_TARGET=''
TARGET_EPOCH=''
if [[ "$TARGET" != latest ]]; then
  [[ "$TARGET" =~ $TS_RE ]] || die "target must be 'latest' or 'YYYY-MM-DD HH:MM:SS[.ffffff]<Z|+HH[:MM]|-HH[:MM]>' (got '${TARGET}')"
  day="${BASH_REMATCH[1]}"
  clock="${BASH_REMATCH[2]}"
  zone="${BASH_REMATCH[4]}"
  # Normalise the zone to +HH:MM, which both GNU date and Postgres parse.
  case "$zone" in
    Z) zone='+00:00' ;;
    ???) zone="${zone}:00" ;;
  esac
  PG_TARGET="${day} ${clock}${zone}"
  TARGET_EPOCH="$(date -u -d "${day}T${clock%.*}${zone}" +%s 2>/dev/null)" \
    || die "target '${TARGET}' is not a valid time"
fi
if [[ "$BASE" != auto ]]; then
  [[ "$BASE" =~ ^base/base-[0-9]{8}T[0-9]{6}Z\.tar\.gz\.age$ ]] \
    || die "base must be auto or base/base-<YYYYMMDDTHHMMSSZ>.tar.gz.age (got '${BASE}')"
fi
[[ -d "$PGDATA_DIR" ]] || die "PITR_PGDATA ${PGDATA_DIR} is not a directory"
[[ -z "$(ls -A "$PGDATA_DIR")" ]] || die "PITR_PGDATA ${PGDATA_DIR} is not empty; restore into an empty directory (keep the damaged cluster elsewhere)"
command -v age >/dev/null 2>&1 || die "age is required"
command -v aws >/dev/null 2>&1 || die "aws CLI is required"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
IDENTITY="${BACKUP_AGE_IDENTITY_FILE:-}"
if [[ -z "$IDENTITY" ]]; then
  [[ -n "${BACKUP_AGE_IDENTITY:-}" ]] || die "BACKUP_AGE_IDENTITY_FILE or BACKUP_AGE_IDENTITY is required"
  IDENTITY="${WORK}/identity"
  printf '%s\n' "$BACKUP_AGE_IDENTITY" >"$IDENTITY"
fi
path="${URI#s3://}"
BUCKET="${path%%/*}"
PREFIX="${path#*/}"
PREFIX="${PREFIX%/}"
# Lists keys under ${PREFIX}/$1, C-sorted. A listing error is fatal: an empty
# WAL list would otherwise promote at the base backup and drop every later write.
list_keys() {
  local out
  out="$(aws s3api list-objects-v2 --bucket "$BUCKET" --prefix "${PREFIX}/$1" \
    --query 'Contents[].Key' --output text)" || die "cannot list ${URI%/}/$1"
  printf '%s\n' "$out" | tr -s '\t ' '\n\n' | { grep -v -e '^None$' -e '^$' || true; } | sort
}
if [[ "$BASE" == auto ]]; then
  BASE_KEYS="$(list_keys base/)"
  chosen=''
  while IFS= read -r k; do
    [[ "$k" =~ /base/base-([0-9]{4})([0-9]{2})([0-9]{2})T([0-9]{2})([0-9]{2})([0-9]{2})Z\.tar\.gz\.age$ ]] || continue
    if [[ -n "$TARGET_EPOCH" ]]; then
      started="$(date -u -d "${BASH_REMATCH[1]}-${BASH_REMATCH[2]}-${BASH_REMATCH[3]}T${BASH_REMATCH[4]}:${BASH_REMATCH[5]}:${BASH_REMATCH[6]}Z" +%s)"
      ((started < TARGET_EPOCH)) || continue
    fi
    chosen="${k#"${PREFIX}/"}"
  done <<<"$BASE_KEYS"
  [[ -n "$chosen" ]] || die "no base backup under ${URI%/}/base/ started before the target"
  BASE="$chosen"
fi
echo "==> base ${BASE} → ${PGDATA_DIR}" >&2
aws s3 cp "s3://${BUCKET}/${PREFIX}/${BASE}" - --only-show-errors \
  | age -d -i "$IDENTITY" | tar -xzf - -C "$PGDATA_DIR"
[[ -f "${PGDATA_DIR}/backup_label" ]] || die "${BASE} has no backup_label; not a pg_basebackup base backup"
START_WAL="$(sed -n 's/^START WAL LOCATION: .* (file \([0-9A-F]\{24\}\))$/\1/p' "${PGDATA_DIR}/backup_label")"
[[ "$START_WAL" =~ ^[0-9A-F]{24}$ ]] || die "cannot read START WAL LOCATION from backup_label"
WAL_DIR="${PGDATA_DIR}/pitr-wal"
mkdir -p "$WAL_DIR"
WAL_KEYS="$(list_keys wal/)"
n=0
while IFS= read -r k; do
  [[ -n "$k" ]] || continue
  name="${k##*/}"
  name="${name%.gz.age}"
  if [[ "$name" =~ ^[0-9A-F]{24}$ ]]; then
    # Segments before the base backup's start are not needed (C-order compare:
    # a higher timeline always sorts after a lower one).
    [[ ! "$name" < "$START_WAL" ]] || continue
  elif [[ ! "$name" =~ ^[0-9A-F]{8}\.history$ ]]; then
    continue
  fi
  aws s3 cp "s3://${BUCKET}/${k}" - --only-show-errors \
    | age -d -i "$IDENTITY" | gunzip -c >"${WAL_DIR}/${name}"
  n=$((n + 1))
done <<<"$WAL_KEYS"
((n > 0)) || die "no WAL under ${URI%/}/wal/ from ${START_WAL} on; the base backup alone cannot reach a consistent state"
echo "==> ${n} WAL files staged in ${WAL_DIR}" >&2
rm -f "${PGDATA_DIR}/standby.signal" "${PGDATA_DIR}/postmaster.pid"
{
  echo "# pg-pitr-restore.sh $(date -u +%Y-%m-%dT%H:%M:%SZ) base=${BASE}: ALTER SYSTEM RESET these after promotion"
  # The server runs restore_command with the data directory as its cwd.
  echo "restore_command = 'cp pitr-wal/%f \"%p\"'"
  echo "recovery_target_timeline = '${TIMELINE}'"
  echo "recovery_target_action = 'promote'"
  if [[ -n "$PG_TARGET" ]]; then
    echo "recovery_target_time = '${PG_TARGET}'"
    echo "recovery_target_inclusive = on"
  fi
} >>"${PGDATA_DIR}/postgresql.auto.conf"
touch "${PGDATA_DIR}/recovery.signal"
if [[ -n "${PITR_CHOWN:-}" ]]; then
  [[ "$PITR_CHOWN" =~ ^[0-9]+:[0-9]+$ ]] || die "PITR_CHOWN must be uid:gid"
  chown -R "$PITR_CHOWN" "$PGDATA_DIR"
fi
chmod 0700 "$PGDATA_DIR"
echo "base=${BASE}"
echo "baseStartWal=${START_WAL}"
echo "walFiles=${n}"
echo "target=${PG_TARGET:-latest}"
echo "timeline=${TIMELINE}"

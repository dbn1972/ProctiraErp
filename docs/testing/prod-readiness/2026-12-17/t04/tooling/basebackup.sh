#!/usr/bin/env bash
# T4 lane prototype of the PRT-D10 base backup: pg_basebackup (tar, gzip, WAL from
# the archive: -X none) streamed from the primary, age-encrypted in the dr-tools
# image (plaintext never written to disk), uploaded with Object Lock, read back.
# Usage: basebackup.sh <source container>   (prt1217-t04-postgres or prt1217-t04-pg-restore)
# Prints key=value lines: key, bytes, startedAt, endedAt, durationMs, lockMode.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
SRC="${1:-prt1217-t04-postgres}"
assert_container "$SRC"
ts="$(date -u +%Y%m%dT%H%M%SZ)"
key="base/base-${ts}.tar.gz.age"
started="$(utc)"
t0="$(now_ms)"
docker exec "$SRC" pg_basebackup -U postgres -D - -Ft -X none -c fast -z -l "prt1217-t04 ${ts}" \
  | dr_run -i --memory 256m -v "$SECRETS/age.pub:/secrets/age.pub:ro" --entrypoint bash "$DR_IMAGE" -c '
set -euo pipefail
umask 077
out=/tmp/base.age
age -e -R /secrets/age.pub -o "$out"
until="$(date -u -d "@$(($(date +%s) + 86400))" +%Y-%m-%dT%H:%M:%SZ)"
aws s3api put-object --bucket "$1" --key "$2" --body "$out" --checksum-algorithm SHA256 \
  --object-lock-mode GOVERNANCE --object-lock-retain-until-date "$until" >/dev/null
size="$(wc -c <"$out" | tr -d " ")"
got="$(aws s3api head-object --bucket "$1" --key "$2" --query ContentLength --output text)"
mode="$(aws s3api get-object-retention --bucket "$1" --key "$2" --query Retention.Mode --output text)"
[[ "$got" == "$size" && "$mode" == GOVERNANCE ]] || { echo "verify failed: $got/$size $mode" >&2; exit 1; }
echo "bytes=${size}"
echo "lockMode=${mode}"
' _ "$T4_BUCKET" "$key"
# Close the segment holding the backup end record so the shipper takes it now.
docker exec "$SRC" psql -U postgres -At -c 'SELECT pg_switch_wal()' >/dev/null
echo "key=${key}"
echo "startedAt=${started}"
echo "endedAt=$(utc)"
echo "durationMs=$(($(now_ms) - t0))"

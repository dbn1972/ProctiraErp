#!/usr/bin/env bash
# T4 lane prototype of the PRT-D10 WAL shipper (runs in the dr-tools image).
# Every WAL_SHIP_INTERVAL seconds: each closed file in WAL_ARCHIVE_DIR (written by
# archive_command; *.part is still being copied) is gzip-compressed, age-encrypted
# to the recipient, uploaded with one put-object call that also sets Object Lock,
# read back (size + retention mode), and only then deleted locally.
# Prints one line per shipped file: "<utc> shipped <file> <bytes>".
set -euo pipefail
umask 077
: "${WAL_ARCHIVE_DIR:?}" "${WAL_OFFSITE_URI:?}" "${WAL_AGE_RECIPIENT_FILE:?}"
LOCK_MODE="${WAL_LOCK_MODE:-GOVERNANCE}"
LOCK_DAYS="${WAL_LOCK_DAYS:-1}"
INTERVAL="${WAL_SHIP_INTERVAL:-5}"
path="${WAL_OFFSITE_URI#s3://}"
bucket="${path%%/*}"
prefix="${path#*/}"
prefix="${prefix%/}"
tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
echo "$(date -u +%FT%T.%3NZ) wal-ship start bucket=${bucket} prefix=${prefix} lock=${LOCK_MODE}/${LOCK_DAYS}d"
while true; do
  while IFS= read -r f; do
    [[ -n "$f" ]] || continue
    src="${WAL_ARCHIVE_DIR}/${f}"
    out="${tmpdir}/${f}.gz.age"
    gzip -c "$src" | age -e -R "$WAL_AGE_RECIPIENT_FILE" -o "$out"
    key="${prefix}/${f}.gz.age"
    until="$(date -u -d "@$(($(date +%s) + LOCK_DAYS * 86400))" +%Y-%m-%dT%H:%M:%SZ)"
    aws s3api put-object --bucket "$bucket" --key "$key" --body "$out" \
      --checksum-algorithm SHA256 --object-lock-mode "$LOCK_MODE" \
      --object-lock-retain-until-date "$until" >/dev/null
    size="$(wc -c <"$out" | tr -d ' ')"
    got="$(aws s3api head-object --bucket "$bucket" --key "$key" --query ContentLength --output text)"
    mode="$(aws s3api get-object-retention --bucket "$bucket" --key "$key" --query Retention.Mode --output text)"
    if [[ "$got" != "$size" || "$mode" != "$LOCK_MODE" ]]; then
      echo "$(date -u +%FT%T.%3NZ) ERROR verify ${key}: size ${got}/${size} lock ${mode}" >&2
      rm -f "$out"
      sleep "$INTERVAL"
      continue 2
    fi
    rm -f "$out" "$src"
    echo "$(date -u +%FT%T.%3NZ) shipped ${f} ${size}"
  done < <(ls -1 "$WAL_ARCHIVE_DIR" | grep -v '\.part$' | sort)
  sleep "$INTERVAL"
done

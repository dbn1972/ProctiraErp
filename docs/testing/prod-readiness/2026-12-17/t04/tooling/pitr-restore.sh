#!/usr/bin/env bash
# T4 lane prototype of the PRT-D10 PITR restore into the t04-pg-restore service:
# fetch the encrypted base backup and every encrypted WAL object from the offsite
# bucket, decrypt (age identity) straight into the restore volumes, configure
# recovery (restore_command, optional recovery_target_time, promote), start
# Postgres, wait until it has promoted.
# Usage: pitr-restore.sh <base key> <latest|recovery_target_time> [timeline: latest|current]
# Prints key=value timings (ms since start of the script).
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
BASE_KEY="${1:?base key}"
TARGET="${2:?latest or timestamp}"
TIMELINE="${3:-latest}"
[[ "$BASE_KEY" =~ ^base/base-[0-9TZ]+\.tar\.gz\.age$ ]] || die "bad base key"
[[ "$TARGET" == latest || "$TARGET" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}\ [0-9:.]+\+00$ ]] || die "bad target"
[[ "$TIMELINE" == latest || "$TIMELINE" == current ]] || die "bad timeline"
t0="$(now_ms)"
assert_container prt1217-t04-pg-restore
t4_compose --profile restore rm -sf t04-pg-restore >/dev/null 2>&1 || true
for v in prt1217-t04_pgdata-restore prt1217-t04_wal-restore; do
  docker volume rm "$v" >/dev/null 2>&1 || true
  docker volume create "$v" >/dev/null
done
dr_run --user 0:0 --memory 256m \
  -v prt1217-t04_pgdata-restore:/pgdata -v prt1217-t04_wal-restore:/wal-restore \
  -v "$SECRETS/age.key:/secrets/age.key:ro" --entrypoint bash "$DR_IMAGE" -c '
set -euo pipefail
umask 077
b="$1"; key="$2"; target="$3"; tl="$4"
aws s3 cp "s3://${b}/${key}" - | age -d -i /secrets/age.key | tar -xzf - -C /pgdata
echo "baseFetchedAt=$(date -u +%FT%T.%3NZ)"
n=0
for k in $(aws s3api list-objects-v2 --bucket "$b" --prefix wal/ --query "Contents[].Key" --output text); do
  [[ "$k" == None ]] && continue
  f="$(basename "$k" .gz.age)"
  aws s3 cp "s3://${b}/${k}" - --quiet | age -d -i /secrets/age.key | gunzip -c > "/wal-restore/${f}"
  n=$((n + 1))
done
echo "walFiles=${n}"
echo "walFetchedAt=$(date -u +%FT%T.%3NZ)"
touch /pgdata/recovery.signal
{
  echo "restore_command = '"'"'cp /wal-restore/%f %p'"'"'"
  echo "recovery_target_action = '"'"'promote'"'"'"
  echo "recovery_target_timeline = '"'"'${tl}'"'"'"
  if [[ "$target" != latest ]]; then
    echo "recovery_target_time = '"'"'${target}'"'"'"
    echo "recovery_target_inclusive = on"
  fi
} >> /pgdata/postgresql.auto.conf
chown -R 70:70 /pgdata /wal-restore
chmod 0700 /pgdata
' _ "$T4_BUCKET" "$BASE_KEY" "$TARGET" "$TIMELINE"
echo "stagedMs=$(($(now_ms) - t0))"
t4_compose --profile restore up -d t04-pg-restore >/dev/null 2>&1
# Recovery done = the server has promoted (no longer in recovery).
deadline=$(($(date +%s) + 3600))
until [[ "$(docker exec prt1217-t04-pg-restore psql -U postgres -At -c 'SELECT pg_is_in_recovery()' 2>/dev/null)" == f ]]; do
  (($(date +%s) < deadline)) || die "restore target did not promote within 1 h"
  sleep 0.5
done
echo "promotedMs=$(($(now_ms) - t0))"
echo "promotedAt=$(utc)"

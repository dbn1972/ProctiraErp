#!/usr/bin/env bash
# PRT-T04-1 — live point-in-time recovery drill (Docker; CI: restore-drill.yml).
# Runs the shipped PITR configuration end to end on throwaway containers:
#   1. MinIO with an Object Lock bucket as the offsite target; an ephemeral
#      age keypair.
#   2. Postgres (the compose image) with the exact `command` of the postgres
#      service in infrastructure/docker/docker-compose.production.yml, and the
#      wal-shipper (pg-wal-ship.sh from the dr-tools image) on the archive volume.
#   3. Writes A, a base backup (pg-basebackup.sh fed by pg_basebackup in the
#      database container, as on single-node compose), writes B, the target
#      time T, writes C; WAL switched and shipped.
#   4. Host loss: database and shipper containers and both volumes removed.
#   5. pg-pitr-restore.sh to T on a fresh volume, Postgres started on it until
#      promoted: every A and B row present, no C row. Then the same to latest:
#      A, B and C present.
# Writes ${ARTIFACT_DIR}/pitr-drill.json and exits non-zero on any mismatch.
#
# Usage: PITR_DRILL_IMAGE=proctira/dr-tools:drill bash tools/scripts/pitr-drill.sh
# Env:
#   PITR_DRILL_IMAGE      dr-tools image built from this tree (required)
#   PITR_DRILL_PG_IMAGE   default: the compose postgres image
#   PITR_DRILL_MINIO_IMAGE default: the compose minio image (digest-pinned)
#   PITR_DRILL_NAME       container/volume/network prefix (default pitr-drill-<pid>)
#   PITR_DRILL_ROWS       rows in write phase A (default 20000)
#   PITR_DRILL_CPUS       optional --cpus for every drill container
#   PITR_DRILL_SHIP_TIMEOUT seconds to wait for the WAL backlog to reach offsite (default 1800)
#   ARTIFACT_DIR          evidence directory (default /tmp/pitr-drill)
set -euo pipefail
# Failures inside $(...) (the restore legs) stop the drill too.
shopt -s inherit_errexit
umask 077
# Byte-order compares of WAL file names.
export LC_ALL=C
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
IMAGE="${PITR_DRILL_IMAGE:?PITR_DRILL_IMAGE (dr-tools image built from this tree) is required}"
compose_image() { sed -n "/^  $1:/,/^  [a-z]/s/^    image: //p" docker-compose.yml | head -n 1; }
PG_IMAGE="${PITR_DRILL_PG_IMAGE:-$(compose_image postgres)}"
MINIO_IMAGE="${PITR_DRILL_MINIO_IMAGE:-$(compose_image minio)}"
N="${PITR_DRILL_NAME:-pitr-drill-$$}"
[[ "$N" =~ ^[a-z0-9][a-z0-9-]{2,40}$ ]] || {
  echo "PITR_DRILL_NAME must be lowercase letters, digits and dashes" >&2
  exit 64
}
ROWS="${PITR_DRILL_ROWS:-20000}"
[[ "$ROWS" =~ ^[0-9]+$ ]] || {
  echo "PITR_DRILL_ROWS must be a number" >&2
  exit 64
}
SHIP_TIMEOUT="${PITR_DRILL_SHIP_TIMEOUT:-1800}"
[[ "$SHIP_TIMEOUT" =~ ^[0-9]+$ ]] || {
  echo "PITR_DRILL_SHIP_TIMEOUT must be a number of seconds" >&2
  exit 64
}
ART="${ARTIFACT_DIR:-/tmp/pitr-drill}"
mkdir -p "$ART"
CPU=()
[[ -z "${PITR_DRILL_CPUS:-}" ]] || CPU=(--cpus "$PITR_DRILL_CPUS")
NET="$N-net"
BUCKET=pitr-drill
URI="s3://${BUCKET}/proctira/pitr/"
KEYS="$(mktemp -d)"
log() { echo "[pitr-drill $(date -u +%H:%M:%S)] $*" >&2; }
now_ms() { date +%s%3N; }
cleanup() {
  docker rm -f "$N-pg" "$N-ship" "$N-minio" >/dev/null 2>&1 || true
  docker volume rm -f "$N-pgdata" "$N-wal" "$N-pgdata-t" "$N-pgdata-latest" "$N-wal-t" "$N-wal-latest" >/dev/null 2>&1 || true
  docker network rm "$N-net" >/dev/null 2>&1 || true
  rm -rf "$KEYS"
}
trap cleanup EXIT
# The postgres command of the production overlay (PRT-T04-1), one argument per line.
mapfile -t PG_ARGS < <(node --input-type=module -e '
import { readFileSync } from "node:fs";
import { parseDocument } from "yaml";
const tags = ["!reset", "!override"].map((tag) => ({ tag, collection: "seq", resolve: (s) => s }));
const doc = parseDocument(readFileSync("infrastructure/docker/docker-compose.production.yml", "utf8"), { customTags: tags });
for (const a of doc.toJS().services.postgres.command) console.log(a);
')
((${#PG_ARGS[@]} > 1)) || {
  echo "cannot read the postgres command from the production overlay" >&2
  exit 1
}
MINIO_USER="drill$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
MINIO_PASS="$(od -An -N18 -tx1 /dev/urandom | tr -d ' \n')"
PG_PASS="$(od -An -N18 -tx1 /dev/urandom | tr -d ' \n')"
S3_ENV=(-e "AWS_ACCESS_KEY_ID=$MINIO_USER" -e "AWS_SECRET_ACCESS_KEY=$MINIO_PASS"
  -e AWS_DEFAULT_REGION=us-east-1 -e "AWS_ENDPOINT_URL=http://$N-minio:9000" -e HOME=/tmp)
dr() { docker run --rm --network "$NET" ${CPU[@]+"${CPU[@]}"} "${S3_ENV[@]}" "$@"; }
psql_pg() { docker exec "$N-pg" psql -U postgres -d drill -X -At -v ON_ERROR_STOP=1 "$@"; }
start_pg() { # <data volume> <archive volume>
  docker run --rm --network none -u 0:0 -v "$2:/wal-archive" --entrypoint sh "$PG_IMAGE" \
    -c 'chown 70:70 /wal-archive && chmod 0700 /wal-archive'
  docker run -d --name "$N-pg" --network "$NET" ${CPU[@]+"${CPU[@]}"} \
    -e POSTGRES_PASSWORD="$PG_PASS" -e POSTGRES_DB=drill \
    -v "$1:/var/lib/postgresql/data" -v "$2:/wal-archive" "$PG_IMAGE" "${PG_ARGS[@]}" >/dev/null
}
wait_promoted() { # waits for TCP readiness and the end of recovery
  local deadline=$(($(date +%s) + 900))
  until docker exec "$N-pg" pg_isready -h 127.0.0.1 -p 5432 -U postgres -q 2>/dev/null \
    && [[ "$(docker exec "$N-pg" psql -h 127.0.0.1 -U postgres -XAtc 'SELECT pg_is_in_recovery()' 2>/dev/null)" == f ]]; do
    (($(date +%s) < deadline)) || {
      docker logs --tail 50 "$N-pg" >&2
      echo "postgres did not become ready/promoted in 15 minutes" >&2
      return 1
    }
    sleep 0.5
  done
}

log "images: dr-tools=${IMAGE} postgres=${PG_IMAGE} minio=${MINIO_IMAGE}"
docker network create "$NET" >/dev/null
# As in docker-compose.yml: the image has no /data and defaults to uid 100.
docker run -d --name "$N-minio" --network "$NET" -u 0:0 ${CPU[@]+"${CPU[@]}"} \
  -e MINIO_ROOT_USER="$MINIO_USER" -e MINIO_ROOT_PASSWORD="$MINIO_PASS" \
  "$MINIO_IMAGE" server /data >/dev/null
for _ in $(seq 1 60); do
  dr "$IMAGE" aws s3api list-buckets >/dev/null 2>&1 && break
  sleep 1
done
dr "$IMAGE" aws s3api create-bucket --bucket "$BUCKET" --object-lock-enabled-for-bucket >/dev/null
chmod 0755 "$KEYS"
docker run --rm -u "$(id -u):$(id -g)" -v "$KEYS:/keys" "$IMAGE" age-keygen -o /keys/identity.txt 2>/dev/null
chmod 0644 "$KEYS/identity.txt" # readable by the drill containers' users; deleted on exit
RECIPIENT="$(docker run --rm -v "$KEYS:/keys:ro" "$IMAGE" age-keygen -y /keys/identity.txt)"
LOCK_ENV=(-e BACKUP_S3_OBJECT_LOCK_MODE=GOVERNANCE -e BACKUP_S3_OBJECT_LOCK_RETAIN_DAYS=1
  -e "PITR_OFFSITE_URI=$URI" -e "BACKUP_AGE_RECIPIENT=$RECIPIENT")

log "primary with the production PITR settings: ${PG_ARGS[*]:1}"
start_pg "$N-pgdata" "$N-wal"
wait_promoted
docker run -d --name "$N-ship" --network "$NET" -u 70:70 ${CPU[@]+"${CPU[@]}"} "${S3_ENV[@]}" "${LOCK_ENV[@]}" \
  -e WAL_ARCHIVE_DIR=/wal-archive -e WAL_SHIP_INTERVAL=2 -v "$N-wal:/wal-archive" \
  "$IMAGE" bash tools/scripts/pg-wal-ship.sh >/dev/null
[[ "$(psql_pg -c 'SHOW archive_mode')" == on ]] || {
  echo "archive_mode is not on" >&2
  exit 1
}
psql_pg -c "CREATE TABLE drill_rows (id bigserial PRIMARY KEY, phase text NOT NULL,
  payload text NOT NULL, committed_at timestamptz NOT NULL DEFAULT clock_timestamp())"
psql_pg -c "INSERT INTO drill_rows (phase, payload)
  SELECT 'A', md5(g::text) || repeat('x', 200) FROM generate_series(1, ${ROWS}) g" >/dev/null

log "base backup (pg_basebackup in the database container | pg-basebackup.sh -)"
t0="$(now_ms)"
BASE_URI="$(set -o pipefail
  docker exec "$N-pg" pg_basebackup -U postgres -D - -Ft -X none -c fast -z -l "pitr-drill" \
    | dr -i -v "$KEYS:/keys:ro" "${LOCK_ENV[@]}" -e BACKUP_VERIFY_DECRYPT=1 \
      -e BACKUP_AGE_IDENTITY_FILE=/keys/identity.txt "$IMAGE" bash tools/scripts/pg-basebackup.sh - \
    | tail -n 1)"
BASE_MS=$(($(now_ms) - t0))
BASE_KEY="${BASE_URI#"s3://${BUCKET}/proctira/pitr/"}"
log "base: ${BASE_URI} (${BASE_MS} ms)"
# Write phases B and C: one transaction per row, T between them.
for i in $(seq 1 25); do psql_pg -c "INSERT INTO drill_rows (phase, payload) VALUES ('B', 'b${i}')" >/dev/null; done
sleep 1.1
TARGET="$(psql_pg -c "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || 'Z'")"
sleep 1.1
for i in $(seq 1 25); do psql_pg -c "INSERT INTO drill_rows (phase, payload) VALUES ('C', 'c${i}')" >/dev/null; done
psql_pg -c "SELECT count(*) FILTER (WHERE committed_at <= '${TARGET}'), count(*) FILTER (WHERE committed_at > '${TARGET}') FROM drill_rows" \
  >"$ART/pitr-drill-source-split.txt"
EXPECT_T="$(cut -d'|' -f1 "$ART/pitr-drill-source-split.txt")"
EXPECT_AFTER="$(cut -d'|' -f2 "$ART/pitr-drill-source-split.txt")"
EXPECT_ALL=$((EXPECT_T + EXPECT_AFTER))
LAST_WAL="$(psql_pg -c 'SELECT pg_walfile_name(pg_switch_wal())')"
log "T=${TARGET}; rows <= T: ${EXPECT_T}, after T: ${EXPECT_AFTER}; waiting for ${LAST_WAL} offsite"
ship_t0="$(now_ms)"
deadline=$(($(date +%s) + SHIP_TIMEOUT))
until docker exec "$N-ship" sh -c 'test -z "$(ls -A /wal-archive)"' \
  && [[ "$(psql_pg -c 'SELECT last_archived_wal FROM pg_stat_archiver')" > "$LAST_WAL" \
    || "$(psql_pg -c 'SELECT last_archived_wal FROM pg_stat_archiver')" == "$LAST_WAL" ]]; do
  (($(date +%s) < deadline)) || {
    docker logs --tail 30 "$N-ship" >&2
    echo "WAL was not shipped within ${SHIP_TIMEOUT} s" >&2
    exit 1
  }
  sleep 1
done
SHIP_WAIT_MS=$(($(now_ms) - ship_t0))
docker logs "$N-ship" >"$ART/pitr-drill-shipper.log" 2>&1
SHIPPED="$(grep -c ' shipped ' "$ART/pitr-drill-shipper.log" || true)"
WAL_OBJECTS="$(dr "$IMAGE" aws s3api list-objects-v2 --bucket "$BUCKET" --prefix proctira/pitr/wal/ --query 'length(Contents)' --output text)"
LOCK="$(dr "$IMAGE" aws s3api get-object-retention --bucket "$BUCKET" --key "proctira/pitr/wal/${LAST_WAL}.gz.age" --query Retention.Mode --output text)"
[[ "$LOCK" == GOVERNANCE ]] || {
  echo "WAL object ${LAST_WAL} has Object Lock '${LOCK}'" >&2
  exit 1
}

log "host loss: database, shipper and both volumes removed"
docker rm -f "$N-pg" "$N-ship" >/dev/null
docker volume rm "$N-pgdata" "$N-wal" >/dev/null

restore() { # <label> <target> <expected rows> <expected after-T rows>
  local label="$1" target="$2" want="$3" want_after="$4" t0 staged promoted got got_after
  t0="$(now_ms)"
  docker volume create "$N-pgdata-$label" >/dev/null
  dr -u 0:0 -v "$KEYS:/keys:ro" -v "$N-pgdata-$label:/pgdata" -e "PITR_OFFSITE_URI=$URI" \
    -e PITR_PGDATA=/pgdata -e PITR_CHOWN=70:70 -e BACKUP_AGE_IDENTITY_FILE=/keys/identity.txt \
    "$IMAGE" bash tools/scripts/pg-pitr-restore.sh "$target" >"$ART/pitr-drill-restore-$label.txt"
  staged=$(($(now_ms) - t0))
  start_pg "$N-pgdata-$label" "$N-wal-$label"
  wait_promoted
  promoted=$(($(now_ms) - t0))
  got="$(psql_pg -c 'SELECT count(*) FROM drill_rows')"
  got_after="$(psql_pg -c "SELECT count(*) FROM drill_rows WHERE committed_at > '${TARGET}'")"
  docker logs "$N-pg" >"$ART/pitr-drill-postgres-$label.log" 2>&1
  docker rm -f "$N-pg" >/dev/null
  log "${label}: ${got} rows (${got_after} after T), staged ${staged} ms, promoted ${promoted} ms"
  printf '{"target":"%s","rows":%s,"rowsAfterT":%s,"expectedRows":%s,"expectedRowsAfterT":%s,"stagedMs":%s,"promotedMs":%s,"walFiles":%s,"ok":%s}' \
    "$target" "$got" "$got_after" "$want" "$want_after" "$staged" "$promoted" \
    "$(sed -n 's/^walFiles=//p' "$ART/pitr-drill-restore-$label.txt")" \
    "$([[ "$got" == "$want" && "$got_after" == "$want_after" ]] && echo true || echo false)"
}
R_T="$(restore t "$TARGET" "$EXPECT_T" 0)"
R_LATEST="$(restore latest latest "$EXPECT_ALL" "$EXPECT_AFTER")"
OK=false
[[ "$R_T" == *'"ok":true}' && "$R_LATEST" == *'"ok":true}' ]] && OK=true
cat >"$ART/pitr-drill.json" <<JSON
{
  "drill": "tools/scripts/pitr-drill.sh (PRT-T04-1)",
  "recordedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "images": { "drTools": "${IMAGE}", "postgres": "${PG_IMAGE}", "minio": "${MINIO_IMAGE}" },
  "postgresCommand": "$(printf '%s ' "${PG_ARGS[@]}" | sed 's/ $//; s/"/\\"/g')",
  "offsite": { "uri": "${URI}", "objectLock": "GOVERNANCE", "walObjects": ${WAL_OBJECTS}, "walShipped": ${SHIPPED}, "backlogDrainMs": ${SHIP_WAIT_MS} },
  "baseBackup": { "key": "${BASE_KEY}", "ms": ${BASE_MS} },
  "phaseARows": ${ROWS},
  "targetTime": "${TARGET}",
  "restoreToTarget": ${R_T},
  "restoreToLatest": ${R_LATEST},
  "ok": ${OK}
}
JSON
cat "$ART/pitr-drill.json"
[[ "$OK" == true ]] || {
  echo "PITR drill FAILED: restored rows do not match the source split" >&2
  exit 1
}
echo "pitr-drill: PASS" >&2

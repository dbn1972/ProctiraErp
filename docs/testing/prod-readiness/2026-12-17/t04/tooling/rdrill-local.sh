#!/usr/bin/env bash
# Evidence-pack refresh (plan §6, PRT-D09): the restore-drill.yml
# "backup → restore → verify" steps run locally on the PITR PR tree, plus the
# encrypted OFFSITE round trip through MinIO with Object Lock (never exercised
# by the CI job). Throwaway containers prt1217-t04-rdrill-* only; loopback port
# 36450 (T4 range); removed on exit. DR scripts run in the dr-tools image built
# from the tree (prt1217/dr-tools:t04-pitr); prisma/apply-sql run on the host.
# Writes $OUT (evidence/fix/rdrill/) summary.json and logs.
set -euo pipefail
WT=/home/ec2-user/ProctiraErp/.agents/worktrees/prt1217-t04-pitr
L=/home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-prod-readiness-tests-2026-12-17/t04-disaster-recovery
OUT="$L/evidence/fix/rdrill"
IMG=prt1217/dr-tools:t04-pitr
PG=prt1217-t04-rdrill-pg
MINIO=prt1217-t04-rdrill-minio
NET=prt1217-t04-rdrill-net
PORT=36450
rm -rf "$OUT" && mkdir -p "$OUT"
KEYS="$(mktemp -d)"
cleanup() {
  docker rm -f "$PG" "$MINIO" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$KEYS"
}
trap cleanup EXIT
log() { echo "[rdrill $(date -u +%H:%M:%S)] $*" >&2; }
rnd() { od -An -N12 -tx1 /dev/urandom | tr -d ' \n'; }
PGPW="$(rnd)"
MUSER="rd$(rnd | cut -c1-8)"
MPASS="$(rnd)"
URL="postgresql://proctira:${PGPW}@127.0.0.1:${PORT}/proctira_test"
export DATABASE_URL="$URL"
cd "$WT"
docker network create "$NET" >/dev/null
docker run -d --name "$PG" --network "$NET" -p "127.0.0.1:${PORT}:5432" --cpus 1 \
  -e POSTGRES_USER=proctira -e POSTGRES_PASSWORD="$PGPW" -e POSTGRES_DB=proctira_test postgres:16-alpine >/dev/null
until pg_isready -h 127.0.0.1 -p "$PORT" -U proctira -q && psql "$URL" -XAtc 'select 1' >/dev/null 2>&1; do sleep 1; done
PGVER="$(psql "$URL" -XAtc 'SHOW server_version')"
psql "$URL" -q -c 'CREATE EXTENSION IF NOT EXISTS "uuid-ossp";'
log "postgres ${PGVER}; migrate + domain SQL"
pnpm --filter @proctira/database run prisma:migrate:deploy >"$OUT/prisma-migrate.log" 2>&1
APPLY_SEEDS=1 APPLY_STRICT_FKS=1 bash tools/scripts/apply-sql.sh >"$OUT/apply-sql.log" 2>&1
node tools/scripts/check-strict-tenant-fks.mjs --live --require-live >"$OUT/strict-fks.log" 2>&1
psql "$URL" -X -v ON_ERROR_STOP=1 -q <<'SQL'
INSERT INTO tenants (id, name, slug, config, status)
VALUES ('00000000-0000-4000-8000-0000000000d2', 'Restore drill B', 'restore-drill-b', '{}'::jsonb, 'active')
ON CONFLICT (id) DO NOTHING;
INSERT INTO boards (tenant_id, name, code, type)
SELECT id, 'Restore drill probe board', 'DRILL-PROBE', 'STATE' FROM tenants
ON CONFLICT (tenant_id, code) DO NOTHING;
SQL
COUNTS_SQL="SELECT 'tenants', count(*) FROM tenants UNION ALL SELECT 'boards', count(*) FROM boards UNION ALL SELECT 'institutions', count(*) FROM institutions ORDER BY 1;"
psql "$URL" -At -c "$COUNTS_SQL" | tee "$OUT/source-counts.txt"
log "restore-drill.sh (dr-tools image)"
DR=(docker run --rm --network host -u "$(id -u):$(id -g)" -v "$WT:/repo:ro" -w /repo -v "$OUT:/out" -v "$KEYS:/keys"
  -e HOME=/tmp -e "DATABASE_URL=$URL" -e ARTIFACT_DIR=/out/drill -e BACKUP_DIR=/tmp/dumps -e BACKUP_ALLOW_PLAINTEXT=1)
"${DR[@]}" "$IMG" bash tools/scripts/restore-drill.sh >"$OUT/restore-drill.log" 2>&1
mode="$(node -p "require('$OUT/drill/summary.json').mode")"
[[ "$mode" == full-db ]] || { echo "fallback mode: $mode" >&2; exit 1; }
psql "${URL%/*}/proctira_restore_drill" -At -c "$COUNTS_SQL" >"$OUT/restored-counts.txt"
diff "$OUT/source-counts.txt" "$OUT/restored-counts.txt"
SRC_URL="$URL" DST_URL="${URL%/*}/proctira_restore_drill" ARTIFACT_DIR="$OUT/parity" \
  bash tools/scripts/restore-parity.sh >"$OUT/parity.log" 2>&1
log "encrypted backup → MinIO (Object Lock) → fetch → pg-restore.sh"
docker run -d --name "$MINIO" --network "$NET" -u 0:0 -p "127.0.0.1:36452:9000" \
  -e MINIO_ROOT_USER="$MUSER" -e MINIO_ROOT_PASSWORD="$MPASS" \
  "$(sed -n '/^  minio:/,/^  [a-z]/s/^    image: //p' docker-compose.yml | head -1)" server /data >/dev/null
S3=(-e "AWS_ACCESS_KEY_ID=$MUSER" -e "AWS_SECRET_ACCESS_KEY=$MPASS" -e AWS_DEFAULT_REGION=us-east-1 -e AWS_ENDPOINT_URL=http://127.0.0.1:36452)
for _ in $(seq 1 60); do "${DR[@]}" "${S3[@]}" "$IMG" aws s3api list-buckets >/dev/null 2>&1 && break; sleep 1; done
"${DR[@]}" "${S3[@]}" "$IMG" aws s3api create-bucket --bucket rdrill-offsite --object-lock-enabled-for-bucket >/dev/null
"${DR[@]}" "$IMG" age-keygen -o /keys/id.txt 2>/dev/null
PUB="$("${DR[@]}" "$IMG" age-keygen -y /keys/id.txt)"
"${DR[@]}" "${S3[@]}" -e BACKUP_ENCRYPT=1 -e "BACKUP_AGE_RECIPIENT=$PUB" -e BACKUP_VERIFY_DECRYPT=1 \
  -e BACKUP_AGE_IDENTITY_FILE=/keys/id.txt -e BACKUP_REQUIRE_OFFSITE=1 -e BACKUP_OFFSITE_URI=s3://rdrill-offsite/logical/ \
  -e BACKUP_S3_OBJECT_LOCK_MODE=GOVERNANCE -e BACKUP_S3_OBJECT_LOCK_RETAIN_DAYS=1 \
  "$IMG" bash tools/scripts/pg-backup.sh /tmp/dumps/offsite.dump >"$OUT/offsite-backup.log" 2>&1
KEY="$("${DR[@]}" "${S3[@]}" "$IMG" aws s3api list-objects-v2 --bucket rdrill-offsite --prefix logical/ --query 'Contents[0].Key' --output text)"
LOCK="$("${DR[@]}" "${S3[@]}" "$IMG" aws s3api get-object-retention --bucket rdrill-offsite --key "$KEY" --query Retention.Mode --output text)"
BYTES="$("${DR[@]}" "${S3[@]}" "$IMG" aws s3api head-object --bucket rdrill-offsite --key "$KEY" --query ContentLength --output text)"
psql "$URL" -q -c 'DROP DATABASE IF EXISTS proctira_offsite_drill;' -c 'CREATE DATABASE proctira_offsite_drill;'
"${DR[@]}" "${S3[@]}" -e BACKUP_AGE_IDENTITY_FILE=/keys/id.txt -e "DATABASE_URL=${URL%/*}/proctira_offsite_drill" \
  -e RESTORE_CONFIRM_DB=proctira_offsite_drill -e RESTORE_SKIP_ERASURE_REAPPLY=1 "$IMG" bash -c \
  "aws s3 cp s3://rdrill-offsite/${KEY} /tmp/offsite.dump.age --only-show-errors && age -d -i /keys/id.txt -o /dev/null /tmp/offsite.dump.age && bash tools/scripts/pg-restore.sh /tmp/offsite.dump.age" \
  >"$OUT/offsite-restore.log" 2>&1
psql "${URL%/*}/proctira_offsite_drill" -At -c "$COUNTS_SQL" >"$OUT/offsite-restored-counts.txt"
diff "$OUT/source-counts.txt" "$OUT/offsite-restored-counts.txt"
TS="$(node -p "require('$OUT/drill/summary.json').timestamp || ''")"
cat >"$OUT/summary.json" <<JSON
{
  "postgres": "${PGVER}",
  "drillSummary": $(cat "$OUT/drill/summary.json"),
  "sourceCounts": "$(tr '\n' ' ' <"$OUT/source-counts.txt")",
  "restoredCounts": "$(tr '\n' ' ' <"$OUT/restored-counts.txt")",
  "offsite": { "key": "${KEY}", "bytes": ${BYTES}, "objectLock": "${LOCK}", "restoredCounts": "$(tr '\n' ' ' <"$OUT/offsite-restored-counts.txt")" },
  "drillTimestamp": "${TS}"
}
JSON
cat "$OUT/summary.json"
grep -E '^(OK|SKIP|FAIL) ' "$OUT/parity.log" || true
log "PASS"

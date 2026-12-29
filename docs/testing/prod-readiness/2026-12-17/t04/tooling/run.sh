#!/usr/bin/env bash
# T4 disaster-recovery drill phases (prt1217-t04). Each phase writes evidence/<P>.json.
#   P1 pitr-loss   probe on; primary + its local WAL archive destroyed (host loss);
#                  base backup + offsite WAL (decrypted) replayed to the newest WAL;
#                  gateway Service switched; RTO / RPO from the probe markers
#   P2 offsite     probe on; encrypted pg-backup.sh (dr-tools image = CronJob runtime)
#                  to the offsite bucket with Object Lock, local copy gone with the
#                  container; 60 s more writes; database host destroyed; fresh
#                  Postgres; artifact fetched from offsite; pg-restore.sh as the
#                  migrator from an operator container (runbook docs/runbooks/restore.md);
#                  migrations no-op; RTO / RPO
#   P3 pod-loss    probe on; force-delete one gateway pod, then kill one container in place
#   P4 node-loss   probe on; docker stop one worker node (NODE=...), measure, start it again
#   P5 pitr-exact  restore the P1 base backup + offsite WAL to a timestamp T inside the
#                  P1 probe window; every acknowledged marker <= T present, none after T
# Usage: run.sh P1 [P2 ...]
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
PROBE="$WT/tools/scripts/prod-rehearsal/probe.mjs"
BIN="$L/bin"
mkdir -p "$BIN"
set -a
# shellcheck disable=SC1091
source "$SECRETS/urls.env"
set +a

probe_start() {
  local name="$1"
  PROBE_BASE_URL="http://127.0.0.1:${T4_GW_PORT}" PROBE_TOKEN="$(cat "$SECRETS/probe.token")" \
    node "$PROBE" --out "$EV/probe-${name}.jsonl" --interval 250 --marker-prefix "t04-${name}" \
    >"$EV/probe-${name}.summary.json" 2>"$EV/probe-${name}.err" &
  echo $! >>"$BIN/probe.pids"
  echo $!
}
stop_all_probes() {
  local p
  if [[ -f "$BIN/probe.pids" ]]; then
    while read -r p; do kill -TERM "$p" 2>/dev/null || true; done <"$BIN/probe.pids"
    rm -f "$BIN/probe.pids"
  fi
}
trap stop_all_probes EXIT
probe_stop() {
  kill -TERM "$1" 2>/dev/null || true
  wait "$1" 2>/dev/null || true
}
# Wait until the probe shows N consecutive ticks with ready + write 2xx after $2 (ms).
wait_recovered() {
  local name="$1" since="$2" limit="${3:-3600}" start
  start="$(date +%s)"
  until node --input-type=module -e '
const { computeRto, readSamples } = await import(process.argv[1]);
const r = computeRto({ lossAtMs: Number(process.argv[3]), samples: readSamples(process.argv[2]) });
process.exit(r.rtoMs === null ? 1 : 0);' "$PROBE" "$EV/probe-${name}.jsonl" "$since"; do
    (($(date +%s) - start < limit)) || die "probe ${name} did not recover within ${limit}s"
    sleep 2
  done
}
markers_from() {
  local url="$1" prefix="$2" out="$3"
  psql "$url" -X -At -v ON_ERROR_STOP=1 -c "SELECT title FROM comms_circulars WHERE title LIKE '${prefix}-%'" >"$out"
}
summarize_loss() {
  local name="$1" loss="$2" markers="$3" extra="$4"
  node --input-type=module -e '
const { computeRpo, computeRto, readSamples, summarize } = await import(process.argv[1]);
const { readFileSync } = await import("node:fs");
const samples = readSamples(process.argv[2]);
const lossAtMs = Number(process.argv[3]);
const restoredMarkers = readFileSync(process.argv[4], "utf8").split("\n").filter(Boolean);
console.log(JSON.stringify({ ...JSON.parse(process.argv[5]), lossAtMs, lossAt: new Date(lossAtMs).toISOString(),
  rto: computeRto({ lossAtMs, samples }), rpo: computeRpo({ samples, lossAtMs, restoredMarkers }),
  probe: summarize(samples, { intervalMs: 250 }) }, null, 2));' \
    "$PROBE" "$EV/probe-${name}.jsonl" "$loss" "$markers" "$extra"
}
kv() { grep -E "^$1=" "$2" | tail -n 1 | cut -d= -f2-; }

P1() {
  guard
  local base pid loss t
  base="$(kv key "$EV/s1-basebackup.txt")"
  [[ -n "$base" ]] || die "no base backup recorded"
  pid="$(probe_start p1)"
  sleep "${P1_WRITE_SECONDS:-240}"
  docker logs prt1217-t04-wal-shipper >"$EV/p1-shipper-before-loss.log" 2>&1 || true
  assert_container prt1217-t04-postgres
  assert_container prt1217-t04-wal-shipper
  loss="$(now_ms)"
  # Host loss: the primary, its data volume and its local (not yet shipped) WAL archive.
  docker kill prt1217-t04-postgres prt1217-t04-wal-shipper >"$EV/p1-destroy.log" 2>&1
  t4_compose --profile pitr rm -sf t04-postgres t04-wal-shipper t04-wal-archive-init >>"$EV/p1-destroy.log" 2>&1
  docker volume rm prt1217-t04_postgres-data prt1217-t04_wal-archive >>"$EV/p1-destroy.log" 2>&1
  log "P1 loss at $(date -u -d "@$((loss / 1000))" +%T); restoring ${base} to latest"
  t="$(now_ms)"
  bash "$TOOL/pitr-restore.sh" "$base" latest latest >"$EV/p1-restore.txt" 2>"$EV/p1-restore.err"
  endpoint t04-postgres 5432 "$(ip_of pg-restore)"
  local switched
  switched="$(now_ms)"
  # Continuous archiving resumes on the new timeline.
  t4_compose --profile pitr up -d t04-wal-shipper >>"$EV/p1-destroy.log" 2>&1
  wait_recovered p1 "$loss" 3600
  sleep 30
  probe_stop "$pid"
  local url="postgresql://postgres:${PG_SUPER_PASSWORD}@127.0.0.1:${T4_PG_RESTORE_PORT}/proctira"
  markers_from "$url" t04-p1 "$EV/p1-restored-markers.txt"
  psql "$url" -X -At -c "SELECT timeline_id FROM pg_control_checkpoint()" >"$EV/p1-timeline.txt"
  summarize_loss p1 "$loss" "$EV/p1-restored-markers.txt" \
    "{\"phase\":\"P1\",\"base\":\"${base}\",\"restoreScriptMs\":$((switched - t)),\"stagedMs\":$(kv stagedMs "$EV/p1-restore.txt"),\"promotedMs\":$(kv promotedMs "$EV/p1-restore.txt"),\"walFiles\":$(kv walFiles "$EV/p1-restore.txt"),\"endpointSwitchedAtMs\":${switched}}" \
    >"$EV/P1.json"
  log "P1 done: $(node -pe 'const j=require(process.argv[1]); JSON.stringify({rto:j.rto,rpo:j.rpo})' "$EV/P1.json")"
}

P2() {
  guard
  P2_SRC="${P2_SRC:-t04-postgres}"
  local pid t0 artifact loss t backup_ms
  pid="$(probe_start p2)"
  sleep 20
  t0="$(now_ms)"
  # pg-backup.sh from the dr-tools image (the CronJob runtime), as the BYPASSRLS
  # backup role, encrypted, verify-decrypt, offsite with Object Lock. The local copy
  # lives in the container's /backups and is gone when the container exits.
  dr_run --user "$(id -u):$(id -g)" --memory 256m -v "$SECRETS/age.key:/secrets/age.key:ro" -e BACKUP_DIR=/tmp/backups \
    -e DATABASE_URL="postgresql://proctira_backup:${BACKUP_ROLE_PASSWORD}@${P2_SRC}:5432/proctira" \
    -e BACKUP_ENCRYPT=1 -e BACKUP_AGE_RECIPIENT="$(cat "$SECRETS/age.pub")" \
    -e BACKUP_VERIFY_DECRYPT=1 -e BACKUP_AGE_IDENTITY_FILE=/secrets/age.key \
    -e BACKUP_OFFSITE_URI="s3://${T4_BUCKET}/pg-backups/" -e BACKUP_REQUIRE_OFFSITE=1 \
    -e BACKUP_S3_OBJECT_LOCK_MODE=GOVERNANCE -e BACKUP_S3_OBJECT_LOCK_RETAIN_DAYS=1 \
    "$DR_IMAGE" >"$EV/p2-backup.out" 2>"$EV/p2-backup.log"
  backup_ms=$(($(now_ms) - t0))
  python3 "$TOOL/redact.py" "$EV/p2-backup.log" "$EV/p2-backup.out"
  artifact="$(tail -n 1 "$EV/p2-backup.out")"
  [[ "$artifact" == /tmp/backups/proctira-*.dump.age ]] || die "unexpected artifact '${artifact}'"
  artifact="$(basename "$artifact")"
  sleep 60
  loss="$(now_ms)"
  echo "lossAtMs=${loss}" >"$EV/p2-loss.txt"
  # Database host loss: every Postgres container of the lane, its volumes and the
  # local WAL archive (the dump's local copy already left with the backup container).
  docker ps -a --format '{{.Names}}' | grep -E '^prt1217-t04-(postgres|pg-restore|wal-shipper)$' \
    | while read -r c; do assert_container "$c"; docker kill "$c" >/dev/null 2>&1 || true; done
  t4_compose --profile pitr --profile restore rm -sf t04-postgres t04-pg-restore t04-wal-shipper t04-wal-archive-init >"$EV/p2-destroy.log" 2>&1
  docker volume rm prt1217-t04_postgres-data prt1217-t04_pgdata-restore prt1217-t04_wal-archive prt1217-t04_wal-restore >>"$EV/p2-destroy.log" 2>&1 || true
  log "P2 loss at $(date -u -d "@$((loss / 1000))" +%T); fresh Postgres, restore ${artifact} from offsite"
  t="$(now_ms)"
  t4_compose up -d --wait t04-postgres >>"$EV/p2-destroy.log" 2>&1
  # The image healthcheck (pg_isready over the socket) is already green while the
  # entrypoint's init-only server runs; wait for the real server on TCP.
  until psql "$BOOTSTRAP_DATABASE_URL" -At -c 'SELECT 1' >/dev/null 2>&1; do sleep 0.5; done
  local pg_up=$(($(now_ms) - t))
  endpoint t04-postgres 5432 "$(ip_of postgres)"
  # Operator host = dr-tools image (age, PostgreSQL 16 client, node, aws) + the
  # deployed commit's checkout mounted read-only (runbook §3 runs tools/scripts/*).
  local restore_dir="$BIN/p2-restore"
  rm -rf "$restore_dir" && mkdir -p "$restore_dir" && chmod 700 "$restore_dir"
  dr_run --user "$(id -u):$(id -g)" --memory 512m -v "$WT:/repo:ro" -v "$restore_dir:/secure/restore" \
    -v "$SECRETS/age.key:/secrets/age.key:ro" -w /repo --entrypoint bash "$DR_IMAGE" -c '
set -euo pipefail
aws s3 cp "s3://$1/pg-backups/$2" "/secure/restore/$2" --quiet
echo "fetchedAt=$(date -u +%FT%T.%3NZ)"
age --decrypt -i /secrets/age.key -o /dev/null "/secure/restore/$2"
DATABASE_URL="$3" RESTORE_AS_ROLE=proctira RESTORE_CONFIRM_DB=proctira \
  BACKUP_AGE_IDENTITY_FILE=/secrets/age.key RESTORE_SKIP_ERASURE_REAPPLY=1 \
  bash tools/scripts/pg-restore.sh "/secure/restore/$2"
' _ "$T4_BUCKET" "$artifact" "postgresql://postgres:${PG_SUPER_PASSWORD}@t04-postgres:5432/proctira" \
    >"$EV/p2-restore.log" 2>&1
  python3 "$TOOL/redact.py" "$EV/p2-restore.log"
  local restored=$(($(now_ms) - t))
  (cd "$WT" && MIGRATOR_DATABASE_URL="$MIGRATOR_DATABASE_URL" MIGRATOR_ROLE_EXPECTED=proctira \
    bash tools/scripts/run-target-database-migrations.sh) >"$EV/p2-migrate-noop.log" 2>&1
  local migrated=$(($(now_ms) - t))
  psql "$BOOTSTRAP_DATABASE_URL" -v ON_ERROR_STOP=1 -q -v pw="$BACKUP_ROLE_PASSWORD" >/dev/null <<'SQL'
SELECT format('CREATE ROLE proctira_backup LOGIN BYPASSRLS PASSWORD %L', :'pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'proctira_backup') \gexec
GRANT pg_read_all_data TO proctira_backup;
SQL
  rm -rf "$restore_dir"
  # A fresh cluster (new system identifier) restarts WAL names at ...01: ship it
  # under its own prefix so it never overwrites the old cluster's segments.
  T4_WAL_PREFIX=wal-p2b t4_compose --profile pitr up -d t04-wal-shipper >>"$EV/p2-destroy.log" 2>&1
  wait_recovered p2 "$loss" 3600
  sleep 30
  probe_stop "$pid"
  markers_from "$BOOTSTRAP_DATABASE_URL" t04-p2 "$EV/p2-restored-markers.txt"
  summarize_loss p2 "$loss" "$EV/p2-restored-markers.txt" \
    "{\"phase\":\"P2\",\"artifact\":\"pg-backups/${artifact}\",\"backupMs\":${backup_ms},\"freshPostgresMs\":${pg_up},\"fetchDecryptRestoreDoneMs\":${restored},\"migrateNoopDoneMs\":${migrated},\"artifactBytes\":$(grep -oE 'Encrypted artifact \(([0-9]+) bytes' "$EV/p2-backup.out" | tr -dc '0-9')}" \
    >"$EV/P2.json"
  log "P2 done: $(node -pe 'const j=require(process.argv[1]); JSON.stringify({rto:j.rto,rpo:j.rpo})' "$EV/P2.json")"
}

ready_count() { t4_kns get deploy proctira-api-gateway -o jsonpath='{.status.readyReplicas}'; }
wait_ready3() {
  local start limit="${1:-900}"
  start="$(date +%s)"
  until [[ "$(ready_count)" == 3 ]]; do
    (($(date +%s) - start < limit)) || return 1
    sleep 0.5
  done
}

P3() {
  guard
  local pid victim t_del t_ready t_kill t_back node cid
  wait_ready3 60 || die "gateway not at 3 ready replicas before P3"
  pid="$(probe_start p3)"
  sleep 30
  t4_kns get pods -o wide >"$EV/p3-pods-before.txt"
  victim="$(t4_kns get pods -l app.kubernetes.io/instance="$T4_RELEASE" -o jsonpath='{.items[0].metadata.name}')"
  t_del="$(now_ms)"
  t4_kns delete pod "$victim" --grace-period=0 --force >"$EV/p3-delete.log" 2>&1
  sleep 1
  wait_ready3 600 || die "replicas not restored after pod delete"
  t_ready="$(now_ms)"
  sleep 30
  # Kill one container in place (kubelet restarts it in the same pod).
  victim="$(t4_kns get pods -l app.kubernetes.io/instance="$T4_RELEASE" -o jsonpath='{.items[1].metadata.name}')"
  node="$(t4_kns get pod "$victim" -o jsonpath='{.spec.nodeName}')"
  cid="$(t4_kns get pod "$victim" -o jsonpath='{.status.containerStatuses[0].containerID}')"
  cid="${cid#containerd://}"
  assert_container "$node"
  t_kill="$(now_ms)"
  docker exec "$node" crictl stop --timeout 0 "$cid" >"$EV/p3-kill.log" 2>&1
  sleep 1
  wait_ready3 600 || die "replicas not restored after container kill"
  t_back="$(now_ms)"
  sleep 30
  probe_stop "$pid"
  t4_kns get pods -o wide >"$EV/p3-pods-after.txt"
  markers_from "$BOOTSTRAP_DATABASE_URL" t04-p3 "$EV/p3-restored-markers.txt"
  node --input-type=module -e '
const { computeRpo, readSamples, summarize } = await import(process.argv[1]);
const { readFileSync } = await import("node:fs");
const s = readSamples(process.argv[2]);
const [tDel, tReady, tKill, tBack] = process.argv.slice(4, 8).map(Number);
const markers = readFileSync(process.argv[3], "utf8").split("\n").filter(Boolean);
const win = (a, b) => summarize(s.filter((x) => x.t >= a && x.t < b), { intervalMs: 250 });
console.log(JSON.stringify({ phase: "P3",
  podDelete: { atMs: tDel, replicasRestoredMs: tReady - tDel, probe: win(tDel - 1000, tKill - 1000) },
  containerKill: { atMs: tKill, node: process.argv[8], replicasRestoredMs: tBack - tKill, probe: win(tKill - 1000, Infinity) },
  writes: computeRpo({ samples: s, lossAtMs: Infinity, restoredMarkers: markers }),
  probe: summarize(s, { intervalMs: 250 }) }, null, 2));' \
    "$PROBE" "$EV/probe-p3.jsonl" "$EV/p3-restored-markers.txt" "$t_del" "$t_ready" "$t_kill" "$t_back" "$node" >"$EV/P3.json"
  log "P3 done"
}

P4() {
  guard
  local pid node t_stop t_notready t_ready t_start nodes_ready
  node="${NODE:?NODE=prt1217-workerN}"
  [[ "$node" =~ ^prt1217-worker[23]?$ ]] || die "NODE must be a prt1217 worker"
  assert_container "$node"
  wait_ready3 60 || die "gateway not at 3 ready replicas before P4"
  pid="$(probe_start p4)"
  sleep 30
  t4_kubectl get pods -A -o wide >"$EV/p4-pods-before.txt"
  t_stop="$(now_ms)"
  docker stop "$node" >"$EV/p4-stop.log" 2>&1
  until [[ "$(t4_kubectl get node "$node" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}')" != True ]]; do sleep 1; done
  t_notready="$(now_ms)"
  wait_ready3 900 || die "3 replicas not Ready within 15 min of the node loss"
  t_ready="$(now_ms)"
  sleep 30
  t4_kubectl get pods -A -o wide >"$EV/p4-pods-during.txt"
  t_start="$(now_ms)"
  docker start "$node" >>"$EV/p4-stop.log" 2>&1
  t4_kubectl wait --for=condition=Ready "node/${node}" --timeout=600s >>"$EV/p4-stop.log" 2>&1
  nodes_ready="$(now_ms)"
  sleep 20
  probe_stop "$pid"
  t4_kubectl get nodes >"$EV/p4-nodes-after.txt"
  t4_kubectl get pods -A -o wide >"$EV/p4-pods-after.txt"
  markers_from "$BOOTSTRAP_DATABASE_URL" t04-p4 "$EV/p4-restored-markers.txt"
  node --input-type=module -e '
const { computeRpo, readSamples, summarize } = await import(process.argv[1]);
const { readFileSync } = await import("node:fs");
const s = readSamples(process.argv[2]);
const [tStop, tNot, tReady, tStart, tNodes] = process.argv.slice(4, 9).map(Number);
const markers = readFileSync(process.argv[3], "utf8").split("\n").filter(Boolean);
const win = (a, b) => summarize(s.filter((x) => x.t >= a && x.t < b), { intervalMs: 250 });
console.log(JSON.stringify({ phase: "P4", node: process.argv[9], stopAtMs: tStop,
  nodeNotReadyMs: tNot - tStop, replicasReadyMs: tReady - tStop, nodeBackReadyMs: tNodes - tStart,
  lossWindow: win(tStop - 1000, tStart), rejoinWindow: win(tStart, Infinity),
  writes: computeRpo({ samples: s, lossAtMs: Infinity, restoredMarkers: markers }),
  probe: summarize(s, { intervalMs: 250 }) }, null, 2));' \
    "$PROBE" "$EV/probe-p4.jsonl" "$EV/p4-restored-markers.txt" "$t_stop" "$t_notready" "$t_ready" "$t_start" "$nodes_ready" "$node" >"$EV/P4.json"
  log "P4 done"
}

P5() {
  guard
  local base target k
  base="$(node -pe 'require(process.argv[1]).base' "$EV/P1.json")"
  # T = midway between write k's response and the start of write k+1 (k ~ 60 s into P1).
  IFS="|" read -r target k < <(node --input-type=module -e '
const { readSamples } = await import(process.argv[1]);
const w = readSamples(process.argv[2]).filter((s) => s.check === "write" && s.status >= 200 && s.status < 300);
const first = w[0].t; const i = w.findIndex((s) => s.t >= first + 60000);
const a = w[i], b = w[i + 1];
const T = Math.floor((a.t + a.ms + b.t) / 2);
const iso = new Date(T).toISOString().replace("T", " ").replace("Z", "+00");
console.log(`${iso}|${a.marker.split("-").pop()}`);' "$PROBE" "$EV/probe-p1.jsonl")
  log "P5 target ${target} (cut after tick ${k})"
  # Budget (plan §3): the restore target runs only while the primary is down.
  assert_container prt1217-t04-postgres
  t4_compose --profile pitr stop t04-wal-shipper t04-postgres >"$EV/p5-stop-primary.log" 2>&1
  bash "$TOOL/pitr-restore.sh" "$base" "$target" current >"$EV/p5-restore.txt" 2>"$EV/p5-restore.err"
  local url="postgresql://postgres:${PG_SUPER_PASSWORD}@127.0.0.1:${T4_PG_RESTORE_PORT}/proctira"
  markers_from "$url" t04-p1 "$EV/p5-restored-markers.txt"
  node --input-type=module -e '
const { readSamples } = await import(process.argv[1]);
const { readFileSync } = await import("node:fs");
const k = Number(process.argv[4]);
const acked = readSamples(process.argv[2]).filter((s) => s.check === "write" && s.status >= 200 && s.status < 300);
const restored = new Set(readFileSync(process.argv[3], "utf8").split("\n").filter(Boolean));
const tick = (m) => Number(m.split("-").pop());
const before = acked.filter((s) => tick(s.marker) <= k), after = acked.filter((s) => tick(s.marker) > k);
const missingBefore = before.filter((s) => !restored.has(s.marker)).map((s) => s.marker);
const presentAfter = after.filter((s) => restored.has(s.marker)).map((s) => s.marker);
console.log(JSON.stringify({ phase: "P5", target: process.argv[5], cutAfterTick: k,
  ackedAtOrBeforeT: before.length, ackedAfterT: after.length, restoredP1Markers: restored.size,
  missingAtOrBeforeT: missingBefore, presentAfterT: presentAfter,
  exact: missingBefore.length === 0 && presentAfter.length === 0,
  stagedMs: Number(process.argv[6]), promotedMs: Number(process.argv[7]) }, null, 2));' \
    "$PROBE" "$EV/probe-p1.jsonl" "$EV/p5-restored-markers.txt" "$k" "$target" \
    "$(kv stagedMs "$EV/p5-restore.txt")" "$(kv promotedMs "$EV/p5-restore.txt")" >"$EV/P5.json"
  log "P5 done: exact=$(node -pe 'require(process.argv[1]).exact' "$EV/P5.json")"
}

for phase in "$@"; do
  case "$phase" in
    P1 | P2 | P3 | P4 | P5) "$phase" ;;
    *) die "unknown phase $phase" ;;
  esac
done

#!/usr/bin/env bash
# P4 node loss on the lane-only node prt1217-worker4 (decision PRT-C06).
# Probe on (NodePort -> 4 gateway replicas, one on worker4); docker stop worker4;
# a 1 s sampler records node Ready, the worker4 pods (deletionTimestamp, node, ready)
# and the primary's pg_stat_replication. Milestones:
#   node NotReady -> worker4 gateway pod NotReady -> taint-based eviction (300 s default
#   toleration) -> replacement gateway Ready on another worker;
#   StatefulSet pod: Kubernetes keeps it (Terminating) while the node is unreachable;
#   after STS_WAIT_S the operator applies the documented non-graceful-shutdown taint
#   node.kubernetes.io/out-of-service=nodeshutdown:NoExecute, the pod is deleted and
#   recreated on another worker, re-seeds from the primary, streams and catches up.
# Data integrity: primary vs standby marker set + row counts at the same replay point;
# every acknowledged probe write present on the primary.
# Then docker start worker4, wait Ready, remove the out-of-service taint.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
set -a
# shellcheck disable=SC1091
source "$SECRETS/urls.env"
set +a
NODE=prt1217-worker4
STS_WAIT_S="${STS_WAIT_S:-60}"
PROBE="$WT/tools/scripts/prod-rehearsal/probe.mjs"
TL="$EV/p4-timeline.jsonl"
[[ "$NODE" == prt1217-worker4 ]] || die "only worker4"
assert_container "$NODE"
guard
K() { timeout 30 kubectl --context "$T4_CTX" "$@"; }
pods_json() { K -n "$T4_NS" get pods -o json | node -e '
const j = JSON.parse(require("fs").readFileSync(0, "utf8"));
console.log(JSON.stringify(j.items.map((p) => ({ n: p.metadata.name, node: p.spec.nodeName || null,
  del: p.metadata.deletionTimestamp || null, phase: p.status.phase,
  ready: (p.status.conditions || []).some((c) => c.type === "Ready" && c.status === "True") }))));'; }
node_ready() { K get node "$NODE" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}'; }
repl() { psql "$BOOTSTRAP_DATABASE_URL" -X -At -F, -c "SELECT client_addr, state, replay_lsn FROM pg_stat_replication" | tr '\n' ';'; }
sample() { printf '{"t":%s,"node":"%s","repl":"%s","pods":%s}\n' "$(now_ms)" "$(node_ready)" "$(repl)" "$(pods_json)" >>"$TL"; }
has() { tail -n 1 "$TL" | node -e "const s=JSON.parse(require('fs').readFileSync(0,'utf8')); process.exit(($1)(s) ? 0 : 1)"; }

: >"$TL"
sample
has 's => s.pods.filter(p => p.n.startsWith("prt1217-t04-gw-w4") && p.node === "'$NODE'" && p.ready).length === 1 && s.pods.some(p => p.n === "prt1217-t04-standby-0" && p.node === "'$NODE'" && p.ready) && s.repl.includes("streaming")' \
  || die "precondition: gw-w4 + standby Ready on ${NODE} and streaming"
K -n "$T4_NS" get pods -o wide >"$EV/p4-pods-before.txt"
K get pods -A -o wide >"$EV/p4-pods-all-before.txt"
PROBE_BASE_URL="http://127.0.0.1:${T4_GW_PORT}" PROBE_TOKEN="$(cat "$SECRETS/probe.token")" \
  node "$PROBE" --out "$EV/probe-p4.jsonl" --interval 250 --marker-prefix t04-p4 \
  >"$EV/probe-p4.summary.json" 2>"$EV/probe-p4.err" &
PID=$!
PROBE_BASE_URL="http://127.0.0.1:${T4_GW_PORT}" PROBE_TOKEN="$(cat "$SECRETS/probe.token")" \
  node "$TOOL/probe-nc.mjs" "$EV/probe-p4nc.jsonl" t04-p4nc 2>"$EV/probe-p4nc.err" &
PID2=$!
trap 'kill -TERM $PID $PID2 2>/dev/null || true' EXIT
sleep 30
guard
T_STOP="$(now_ms)"
docker stop "$NODE" >"$EV/p4-stop.log" 2>&1
T_STOPPED="$(now_ms)"
log "P4 ${NODE} stopped (docker stop took $((T_STOPPED - T_STOP)) ms)"
T_NOTREADY="" T_GW_NOTREADY="" T_EVICT="" T_GW_NEW="" T_OOS="" T_STS_NEW="" T_STS_READY="" T_STS_STREAM=""
deadline=$(($(date +%s) + 1800))
while (($(date +%s) < deadline)); do
  sample
  now="$(now_ms)"
  [[ -z "$T_NOTREADY" ]] && has 's => s.node !== "True"' && T_NOTREADY="$now" && log "node NotReady +$((now - T_STOP)) ms"
  [[ -z "$T_GW_NOTREADY" ]] && has 's => s.pods.some(p => p.n.startsWith("prt1217-t04-gw-w4") && p.node === "'$NODE'" && !p.ready)' && T_GW_NOTREADY="$now" && log "worker4 gateway pod NotReady +$((now - T_STOP)) ms"
  [[ -z "$T_EVICT" ]] && has 's => s.pods.some(p => p.node === "'$NODE'" && p.del)' && T_EVICT="$now" && log "eviction (deletionTimestamp) +$((now - T_STOP)) ms"
  [[ -z "$T_GW_NEW" ]] && has 's => s.pods.some(p => p.n.startsWith("prt1217-t04-gw-w4") && p.node && p.node !== "'$NODE'" && p.ready)' && T_GW_NEW="$now" && log "replacement gateway Ready +$((now - T_STOP)) ms"
  if [[ -n "$T_EVICT" && -z "$T_OOS" && $((now - T_EVICT)) -ge $((STS_WAIT_S * 1000)) ]]; then
    K get pods -n "$T4_NS" -o wide >"$EV/p4-pods-sts-stuck.txt"
    K taint node "$NODE" node.kubernetes.io/out-of-service=nodeshutdown:NoExecute --overwrite >>"$EV/p4-stop.log" 2>&1
    T_OOS="$(now_ms)"
    log "operator: out-of-service taint +$((T_OOS - T_STOP)) ms"
  fi
  [[ -z "$T_STS_NEW" && -n "$T_OOS" ]] && has 's => s.pods.some(p => p.n === "prt1217-t04-standby-0" && p.node && p.node !== "'$NODE'")' && T_STS_NEW="$now" && log "standby-0 rescheduled +$((now - T_STOP)) ms"
  [[ -z "$T_STS_READY" && -n "$T_STS_NEW" ]] && has 's => s.pods.some(p => p.n === "prt1217-t04-standby-0" && p.node !== "'$NODE'" && p.ready)' && T_STS_READY="$now" && log "standby-0 Ready +$((now - T_STOP)) ms"
  [[ -z "$T_STS_STREAM" && -n "$T_STS_READY" ]] && has 's => s.repl.includes("streaming")' && T_STS_STREAM="$now" && log "standby streaming +$((now - T_STOP)) ms"
  [[ -n "$T_GW_NEW" && -n "$T_STS_STREAM" ]] && break
  sleep 1
done
[[ -n "$T_GW_NEW" && -n "$T_STS_STREAM" ]] || die "recovery incomplete within 30 min"
K -n "$T4_NS" get pods -o wide >"$EV/p4-pods-during.txt"
sleep 20
kill -TERM "$PID" "$PID2" 2>/dev/null || true
wait "$PID" "$PID2" 2>/dev/null || true
trap - EXIT
# Integrity: wait for the standby to replay the primary's current LSN, then compare.
TARGET_LSN="$(psql "$BOOTSTRAP_DATABASE_URL" -X -At -c 'SELECT pg_current_wal_lsn()')"
SQ() { K -n "$T4_NS" exec prt1217-t04-standby-0 -c postgres -- psql -h 127.0.0.1 -U postgres -d proctira -X -At -c "$1"; }
until [[ "$(SQ "SELECT pg_last_wal_replay_lsn() >= '${TARGET_LSN}'::pg_lsn")" == t ]]; do sleep 1; done
T_CAUGHT="$(now_ms)"
Q="SELECT 'p4_markers', count(*), md5(coalesce(string_agg(title, ',' ORDER BY title), '')) FROM comms_circulars WHERE title LIKE 't04-p4%'
UNION ALL SELECT 'comms_circulars', count(*), '' FROM comms_circulars
UNION ALL SELECT 'students', count(*), '' FROM students
UNION ALL SELECT 'student_attendance', count(*), '' FROM student_attendance
UNION ALL SELECT 'grade_entries', count(*), '' FROM grade_entries
UNION ALL SELECT 'parent_fee_payments', count(*), '' FROM parent_fee_payments"
psql "$BOOTSTRAP_DATABASE_URL" -X -At -c "$Q" >"$EV/p4-integrity-primary.txt"
SQ "$Q" >"$EV/p4-integrity-standby.txt"
INTEGRITY=false
diff "$EV/p4-integrity-primary.txt" "$EV/p4-integrity-standby.txt" >"$EV/p4-integrity-diff.txt" && INTEGRITY=true
psql "$BOOTSTRAP_DATABASE_URL" -X -At -c "SELECT title FROM comms_circulars WHERE title LIKE 't04-p4-%'" >"$EV/p4-restored-markers.txt"
psql "$BOOTSTRAP_DATABASE_URL" -X -At -c "SELECT title FROM comms_circulars WHERE title LIKE 't04-p4nc-%'" >"$EV/p4nc-restored-markers.txt"
# Node back.
guard
T_START="$(now_ms)"
docker start "$NODE" >>"$EV/p4-stop.log" 2>&1
K wait --for=condition=Ready "node/${NODE}" --timeout=600s >>"$EV/p4-stop.log" 2>&1
T_BACK="$(now_ms)"
K taint node "$NODE" node.kubernetes.io/out-of-service- >>"$EV/p4-stop.log" 2>&1 || true
sleep 20
sample
K get nodes -o wide >"$EV/p4-nodes-after.txt"
K get pods -A -o wide >"$EV/p4-pods-all-after.txt"
K get node "$NODE" -o jsonpath='{.spec.taints}' >"$EV/p4-worker4-taints-after.txt"
node --input-type=module -e '
const { computeRpo, readSamples, summarize } = await import(process.argv[1]);
const { readFileSync } = await import("node:fs");
const s = readSamples(process.argv[2]);
const m = JSON.parse(process.argv[4]);
const markers = readFileSync(process.argv[3], "utf8").split("\n").filter(Boolean);
const after = s.filter((x) => x.t >= m.stopAtMs);
const failed = after.filter((x) => !(x.status >= 200 && x.status < 300)).map((x) => x.t);
const rel = (k) => (m[k] ? m[k] - m.stopAtMs : null);
console.log(JSON.stringify({ phase: "P4", node: "prt1217-worker4", ...m,
  dockerStopMs: rel("stoppedAtMs"), nodeNotReadyMs: rel("notReadyAtMs"), gwPodNotReadyMs: rel("gwNotReadyAtMs"),
  evictionMs: rel("evictAtMs"), gwReplacementReadyMs: rel("gwNewAtMs"), outOfServiceTaintMs: rel("oosAtMs"),
  standbyRescheduledMs: rel("stsNewAtMs"), standbyReadyMs: rel("stsReadyAtMs"), standbyStreamingMs: rel("stsStreamAtMs"),
  standbyCaughtUpMs: rel("caughtUpAtMs"), nodeBackReadyMs: m.backAtMs - m.startAtMs,
  failedRequestsAfterStop: failed.length, firstFailMs: failed.length ? Math.min(...failed) - m.stopAtMs : null,
  lastFailMs: failed.length ? Math.max(...failed) - m.stopAtMs : null,
  failedWindowMs: failed.length ? Math.max(...failed) - Math.min(...failed) : 0,
  writes: computeRpo({ samples: s, lossAtMs: Infinity, restoredMarkers: markers }),
  lossWindow: summarize(after, { intervalMs: 250 }), probe: summarize(s, { intervalMs: 250 }),
  newConnectionProbe: (() => {
    const n = readSamples(process.argv[5]); const na = n.filter((x) => x.t >= m.stopAtMs);
    const nf = na.filter((x) => !(x.status >= 200 && x.status < 300)).map((x) => x.t);
    const nm = readFileSync(process.argv[6], "utf8").split("\n").filter(Boolean);
    return { failedRequestsAfterStop: nf.length, requestsAfterStop: na.length,
      firstFailMs: nf.length ? Math.min(...nf) - m.stopAtMs : null, lastFailMs: nf.length ? Math.max(...nf) - m.stopAtMs : null,
      failedWindowMs: nf.length ? Math.max(...nf) - Math.min(...nf) : 0,
      writes: computeRpo({ samples: n, lossAtMs: Infinity, restoredMarkers: nm }),
      lossWindow: summarize(na, { intervalMs: 250 }) };
  })() }, null, 2));' \
  "$PROBE" "$EV/probe-p4.jsonl" "$EV/p4-restored-markers.txt" \
  "{\"stopAtMs\":${T_STOP},\"stoppedAtMs\":${T_STOPPED},\"notReadyAtMs\":${T_NOTREADY:-null},\"gwNotReadyAtMs\":${T_GW_NOTREADY:-null},\"evictAtMs\":${T_EVICT:-null},\"gwNewAtMs\":${T_GW_NEW},\"oosAtMs\":${T_OOS:-null},\"stsNewAtMs\":${T_STS_NEW},\"stsReadyAtMs\":${T_STS_READY},\"stsStreamAtMs\":${T_STS_STREAM},\"caughtUpAtMs\":${T_CAUGHT},\"startAtMs\":${T_START},\"backAtMs\":${T_BACK},\"integrityEqual\":${INTEGRITY},\"stsOperatorWaitS\":${STS_WAIT_S}}" \
  "$EV/probe-p4nc.jsonl" "$EV/p4nc-restored-markers.txt" >"$EV/P4.json"
log "P4 done: integrity=${INTEGRITY}"

#!/usr/bin/env bash
# Apply the post-333 migrations one file at a time with the production runner
# (tools/scripts/apply-sql.sh from the RUN worktree, APPLY_SEEDS=0 APPLY_STRICT_FKS=1
# NODE_ENV=production, default W1-DATA-17 timeouts) over a staging APPLY_SQL_DIR that
# holds symlinks to every RUN-worktree db/sql file <= 333 plus the files applied so far.
# Writes evidence/migrate/<file>.log (epoch-stamped lines), windows.jsonl, counts after each.
set -uo pipefail
source /home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-prod-readiness-tests-2026-12-17/t03-migration-rehearsal/bin/env.sh
M="$L/evidence/migrate"
STAGE="$L/work/sqldir"
mkdir -p "$M" "$STAGE"
SRC="$RUN_WT/db/sql"
if [[ -z "$(ls -A "$STAGE")" ]]; then
  for f in "$SRC"/[0-9]*.sql; do
    b="$(basename "$f")"
    n="${b%%[!0-9]*}"
    if ((10#$n <= 333)); then ln -s "$f" "$STAGE/$b"; fi
  done
fi
mapfile -t NEW < <(cd "$SRC" && ls [0-9]*.sql | LC_ALL=C sort | awk -F_ '{ if ($1 + 0 > 333) print }')
echo "new migrations: ${#NEW[@]} (${NEW[*]})"
stamp() { while IFS= read -r line; do printf '%s %s\n' "$(date +%s.%N)" "$line"; done; }
for b in "${NEW[@]}"; do
  if [[ -e "$STAGE/$b" ]] && grep -q "\"file\":\"$b\".*\"exit\":0" "$M/windows.jsonl" 2>/dev/null; then
    echo "skip $b (done)"; continue
  fi
  guard
  ln -sf "$SRC/$b" "$STAGE/$b"
  t0="$(date +%s.%N)"
  ( cd "$RUN_WT" && MIGRATOR_DATABASE_URL="$MIGRATOR_URL" APPLY_SQL_DIR="$STAGE" \
      APPLY_SEEDS=0 APPLY_STRICT_FKS=1 NODE_ENV=production \
      bash tools/scripts/apply-sql.sh ) 2>&1 | stamp > "$M/$b.log"
  rc="${PIPESTATUS[0]}"
  t1="$(date +%s.%N)"
  a0="$(grep -m1 " ==> Applying " "$M/$b.log" | cut -d' ' -f1)"
  a1="$(grep -m1 " ==> Domain SQL apply complete" "$M/$b.log" | cut -d' ' -f1)"
  printf '{"file":"%s","runStart":%s,"applyStart":%s,"applyEnd":%s,"runEnd":%s,"exit":%s}\n' \
    "$b" "$t0" "${a0:-null}" "${a1:-null}" "$t1" "$rc" >> "$M/windows.jsonl"
  echo "$b exit=$rc apply_s=$( [[ -n "$a0" && -n "$a1" ]] && echo "$a1 - $a0" | bc ) run_s=$(echo "$t1 - $t0" | bc)"
  if [[ "$rc" != 0 ]]; then echo "STOP: $b failed"; tail -20 "$M/$b.log"; exit 1; fi
  bash "$L/bin/counts.sh" "after-${b%.sql}" > /dev/null
  sleep 3
done
echo "all ${#NEW[@]} applied"

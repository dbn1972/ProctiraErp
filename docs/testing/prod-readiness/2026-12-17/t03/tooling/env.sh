# Source me. Lane env for T3 (no secret values are printed).
L=/home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-prod-readiness-tests-2026-12-17/t03-migration-rehearsal
WT=/home/ec2-user/ProctiraErp/.agents/worktrees
RUN_WT=$WT/prt1217-t03-run
BASE_WT=$WT/prt1217-t03-baseline
set -a
# shellcheck disable=SC1091
source "$L/secrets/env"
set +a
DB=proctira_t03
PGHOST_PORT=127.0.0.1:36400
export BOOTSTRAP_URL="postgresql://postgres:${PG_SUPER_PASSWORD}@${PGHOST_PORT}/postgres"
export SUPER_DB_URL="postgresql://postgres:${PG_SUPER_PASSWORD}@${PGHOST_PORT}/${DB}"
export MIGRATOR_URL="postgresql://proctira:${MIGRATOR_PASSWORD}@${PGHOST_PORT}/${DB}"
export APP_URL="postgresql://proctira_app:${APP_ROLE_PASSWORD}@${PGHOST_PORT}/${DB}"

# Compose wrapper: refuses any project other than prt1217-t03 (root compose is proctira-erp).
t3compose() {
  docker compose -p prt1217-t03 -f "$L/bin/compose.yml" "$@"
}
guard() {
  until ~/bin/server-guard.sh; do echo "guard failed $(date -u +%FT%TZ); waiting 60s" >&2; sleep 60; done
}

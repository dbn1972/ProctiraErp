#!/usr/bin/env bash
# =============================================================================
# PRC-M258 — pre-deploy database backup (deploy.yml job predeploy-backup).
# =============================================================================
# Runs one ad-hoc Job from the proctira-platform pg-backup CronJob in the target
# namespace, waits for it to finish, and prints the artifact the Job wrote.
# The Job reuses the CronJob's in-cluster backup credential (BYPASSRLS backup
# role), age recipient and offsite upload, so no new GitHub secret is needed.
# migrate-database `needs` this job, so no migration runs without a fresh dump.
#
# Fails closed when the CronJob is missing, except on a fresh database: the
# very first install has no CronJob yet (deploy-platform creates it after
# migrate-database), so the script then asks the migrator connection whether
# any application table exists. Zero tables (extension-owned ones such as
# PostGIS spatial_ref_sys excluded) means there is nothing to back up and it
# continues with a logged warning; any table, or a failed query, fails. There
# is no workflow-input or env bypass (owner-tracks DR4-5).
#
# Usage (repo root, kube context already set):
#   ENVIRONMENT=production HEAD_SHA=<40 hex> RUN_ID=<n> bash tools/scripts/predeploy-backup.sh
#
# Env:
#   ENVIRONMENT                        staging|production (required)
#   NAMESPACE                          default proctira-${ENVIRONMENT}
#   HEAD_SHA                           commit being deployed (required, hex)
#   RUN_ID / RUN_ATTEMPT               GitHub run id / attempt (job-name suffix)
#   PREDEPLOY_BACKUP_TIMEOUT           seconds to wait for the Job (default 1800)
#   PREDEPLOY_BACKUP_POLL              poll interval seconds (default 10)
#   MIGRATOR_DATABASE_URL              migrator connection, used only when the
#                                      CronJob is missing (fresh-database check)
#   KUBECTL / PSQL                     default kubectl / psql
# Outputs: `artifact=<path>` and `job=<name>` on stdout and in $GITHUB_OUTPUT
# when set; a summary line in $GITHUB_STEP_SUMMARY when set.
# =============================================================================
set -euo pipefail
KUBECTL="${KUBECTL:-kubectl}"
PSQL="${PSQL:-psql}"
die() {
  echo "::error::predeploy-backup: $*" >&2
  exit 1
}
[[ -n "${ENVIRONMENT:-}" ]] || die "ENVIRONMENT must be set"
case "$ENVIRONMENT" in
  staging | production) ;;
  *) die "ENVIRONMENT must be staging or production (got '${ENVIRONMENT}')" ;;
esac
NAMESPACE="${NAMESPACE:-proctira-${ENVIRONMENT}}"
[[ "$NAMESPACE" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || die "invalid NAMESPACE '${NAMESPACE}'"
[[ "${HEAD_SHA:-}" =~ ^[0-9a-f]{12,40}$ ]] || die "HEAD_SHA must be a hex commit id"
RUN_ID="${RUN_ID:-manual}"
[[ "$RUN_ID" =~ ^[a-z0-9]{1,20}$ ]] || die "invalid RUN_ID '${RUN_ID}'"
RUN_ATTEMPT="${RUN_ATTEMPT:-1}"
[[ "$RUN_ATTEMPT" =~ ^[0-9]{1,3}$ ]] || die "invalid RUN_ATTEMPT '${RUN_ATTEMPT}'"
TIMEOUT="${PREDEPLOY_BACKUP_TIMEOUT:-1800}"
POLL="${PREDEPLOY_BACKUP_POLL:-10}"
[[ "$TIMEOUT" =~ ^[0-9]+$ && "$POLL" =~ ^[0-9]+$ && "$POLL" -ge 1 ]] \
  || die "PREDEPLOY_BACKUP_TIMEOUT / PREDEPLOY_BACKUP_POLL must be positive integers"
JOB="predeploy-${HEAD_SHA:0:12}-${RUN_ID}-${RUN_ATTEMPT}"
emit() {
  echo "$1=$2"
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then echo "$1=$2" >>"$GITHUB_OUTPUT"; fi
}
summary() {
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then echo "$*" >>"$GITHUB_STEP_SUMMARY"; fi
}
# Same lookup deploy.yml's "Verify DR CronJobs and workers exist" step uses.
# A failed list (no access, wrong context) is an error, not "no CronJob".
CRONJOBS="$("$KUBECTL" get cronjob -n "$NAMESPACE" -l app.kubernetes.io/part-of=proctira-platform \
  -o name)" || die "could not list CronJobs in ${NAMESPACE}; refusing to migrate (PRC-M258)"
CRONJOB="$(printf '%s\n' "$CRONJOBS" | grep -i 'pg-backup' | head -n 1 || true)"
if [[ -z "$CRONJOB" ]]; then
  # Fresh-database branch (first install only). Application tables are every
  # ordinary/partitioned table outside the system schemas that no extension owns.
  [[ -n "${MIGRATOR_DATABASE_URL:-}" ]] \
    || die "no pg-backup CronJob in ${NAMESPACE} and MIGRATOR_DATABASE_URL is unset, so a fresh database cannot be proven; refusing to migrate without a pre-deploy backup (PRC-M258)"
  APP_TABLES="$("$PSQL" "$MIGRATOR_DATABASE_URL" -At -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p')
      AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass
                      AND d.objid = c.oid AND d.deptype = 'e')")" \
    || die "no pg-backup CronJob in ${NAMESPACE} and the fresh-database query failed; refusing to migrate (PRC-M258)"
  [[ "$APP_TABLES" =~ ^[0-9]+$ ]] || die "unexpected fresh-database query result '${APP_TABLES}'"
  if [[ "$APP_TABLES" != "0" ]]; then
    die "no pg-backup CronJob (label app.kubernetes.io/part-of=proctira-platform) in ${NAMESPACE} and the database has ${APP_TABLES} application table(s); refusing to migrate without a pre-deploy backup (PRC-M258). Install the proctira-platform release (deploy-platform) or restore the CronJob first."
  fi
  echo "::warning::predeploy-backup: no pg-backup CronJob in ${NAMESPACE}; fresh database (0 application tables), nothing to back up — continuing (first install)" >&2
  summary "- Pre-deploy backup: **not needed** (fresh database: 0 application tables, no pg-backup CronJob yet)"
  emit artifact ""
  emit job ""
  exit 0
fi
echo "==> pre-deploy backup: ${CRONJOB} -> job/${JOB} in ${NAMESPACE}"
"$KUBECTL" create job --from="$CRONJOB" "$JOB" -n "$NAMESPACE"
START="$(date +%s)"
STATE=""
while :; do
  CONDITIONS="$("$KUBECTL" get job "$JOB" -n "$NAMESPACE" \
    -o jsonpath='{range .status.conditions[*]}{.type}={.status}{" "}{end}' 2>/dev/null || true)"
  case " ${CONDITIONS} " in
    *" Complete=True "*)
      STATE=complete
      break
      ;;
    *" Failed=True "*)
      STATE=failed
      break
      ;;
  esac
  if (($(date +%s) - START >= TIMEOUT)); then
    STATE=timeout
    break
  fi
  sleep "$POLL"
done
ELAPSED=$(($(date +%s) - START))
LOG="$("$KUBECTL" logs "job/${JOB}" -n "$NAMESPACE" --tail=200 2>&1 || true)"
if [[ "$STATE" != "complete" ]]; then
  echo "$LOG" >&2
  die "job/${JOB} ${STATE} after ${ELAPSED}s (timeout ${TIMEOUT}s); refusing to migrate (PRC-M258)"
fi
# pg-backup.sh prints the kept artifact path as its last stdout line.
ARTIFACT="$(printf '%s\n' "$LOG" | grep -E '^/.*proctira-[0-9TZ]+\.dump(\.age|\.gpg)?$' | tail -n 1 || true)"
SIZE_LINE="$(printf '%s\n' "$LOG" | grep -E '^==> (Encrypted artifact|Dump OK) \(' | tail -n 1 || true)"
[[ -n "$ARTIFACT" ]] || {
  echo "$LOG" >&2
  die "job/${JOB} completed but printed no backup artifact path"
}
echo "==> pre-deploy backup complete in ${ELAPSED}s: ${ARTIFACT} ${SIZE_LINE}"
emit artifact "$ARTIFACT"
emit job "$JOB"
emit duration_seconds "$ELAPSED"
summary "- Pre-deploy backup: \`${ARTIFACT}\` (job \`${JOB}\`, ${ELAPSED}s) ${SIZE_LINE}"

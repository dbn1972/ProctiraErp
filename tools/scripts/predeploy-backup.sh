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
# Fails closed when the CronJob is missing, unless
# ALLOW_FIRST_DEPLOY_WITHOUT_BACKUP=true (very first install only: the CronJob
# is created by deploy-platform, which runs after migrate-database).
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
#   ALLOW_FIRST_DEPLOY_WITHOUT_BACKUP  'true' only for the first production install
#   KUBECTL                            default kubectl
# Outputs: `artifact=<path>` and `job=<name>` on stdout and in $GITHUB_OUTPUT
# when set; a summary line in $GITHUB_STEP_SUMMARY when set.
# =============================================================================
set -euo pipefail
KUBECTL="${KUBECTL:-kubectl}"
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
CRONJOB="$("$KUBECTL" get cronjob -n "$NAMESPACE" -l app.kubernetes.io/part-of=proctira-platform \
  -o name | grep -i 'pg-backup' | head -n 1 || true)"
if [[ -z "$CRONJOB" ]]; then
  if [[ "${ALLOW_FIRST_DEPLOY_WITHOUT_BACKUP:-}" == "true" ]]; then
    echo "::warning::predeploy-backup: no pg-backup CronJob in ${NAMESPACE}; ALLOW_FIRST_DEPLOY_WITHOUT_BACKUP=true (first install only) — continuing WITHOUT a pre-deploy backup" >&2
    summary "- Pre-deploy backup: **skipped** (first install; ALLOW_FIRST_DEPLOY_WITHOUT_BACKUP=true)"
    emit artifact ""
    emit job ""
    exit 0
  fi
  die "no pg-backup CronJob (label app.kubernetes.io/part-of=proctira-platform) in ${NAMESPACE}; refusing to migrate without a pre-deploy backup (PRC-M258). For the very first install only, set the environment variable ALLOW_FIRST_DEPLOY_WITHOUT_BACKUP=true."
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

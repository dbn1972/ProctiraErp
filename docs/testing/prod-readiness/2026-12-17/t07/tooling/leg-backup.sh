#!/usr/bin/env bash
# Leg "backup failure": the T7 pg-backup CronJob runs on its own schedule with a bad
# offsite target (a bucket that does not exist). Expected alert: DrCronJobFailed.
# Usage: leg-backup.sh inject | runbook | recover
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
CJ=prt1217-t07-platform-proctira-platform-pg-backup
BAD=s3://prt1217-t07-no-such-bucket/pg-backups/
GOOD="$(jq -r '.spec.jobTemplate.spec.template.spec.containers[0].env[] | select(.name=="BACKUP_OFFSITE_URI") | .value' "${EV}/backup-cronjob-before.json")"
SCHED="$(jq -r '.spec.schedule' "${EV}/backup-cronjob-before.json")"
patch_cj() {
  kt patch cronjob "$CJ" --type strategic -p "{\"spec\":{\"schedule\":\"$1\",\"jobTemplate\":{\"spec\":{\"template\":{\"spec\":{\"containers\":[{\"name\":\"pg-backup\",\"env\":[{\"name\":\"BACKUP_OFFSITE_URI\",\"value\":\"$2\"}]}]}}}}}}"
}
case "${1:?inject|runbook|recover}" in
  inject)
    # Next whole minute at least 40 s away, UTC (the CronJob has timeZone UTC).
    t=$(($(date -u +%s) + 100))
    M=$(date -u -d "@$t" +%-M) H=$(date -u -d "@$t" +%-H)
    mark backup inject "\"schedule\":\"$M $H * * *\",\"offsite\":\"$BAD\""
    patch_cj "$M $H * * *" "$BAD"
    log "waiting for the scheduled Job"
    since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    for ((i = 0; i < 120; i++)); do
      # Only a Job the CronJob controller scheduled after the patch (<cronjob>-<minutes>).
      J="$(kt get jobs -o json | jq -r --arg cj "$CJ" --arg since "$since" '.items[] | select(.metadata.ownerReferences[]?.name==$cj) | select(.metadata.name | test("^" + $cj + "-[0-9]+$")) | select(.metadata.creationTimestamp >= $since) | .metadata.name' | tail -n 1)"
      [[ -n "$J" ]] && break
      sleep 5
    done
    [[ -n "$J" ]] || die "no Job created"
    mark backup job-created "\"job\":\"$J\""
    echo "$J" >"${LG}/backup-job.txt"
    for ((i = 0; i < 360; i++)); do
      c="$(kt get job "$J" -o json | jq -c '[.status.conditions[]? | select(.status=="True") | {type, lastTransitionTime, reason}]')"
      if jq -e 'map(select(.type=="Failed" or .type=="Complete")) | length > 0' <<<"$c" >/dev/null; then break; fi
      sleep 5
    done
    mark backup job-finished "\"conditions\":$c"
    kt get job "$J" -o json >"${EV}/backup-job-failed.json"
    ;;
  runbook)
    # docs/runbooks/alerts/DrCronJobFailed.md "Diagnosis", NS and names substituted for the lane.
    J="$(cat "${LG}/backup-job.txt")"
    {
      echo "### kubectl -n $NS describe job $J | sed -n '/Conditions/,\$p'"
      kt describe job "$J" | sed -n '/Conditions/,$p'
      echo "### kubectl -n $NS logs job/$J --tail=200"
      kt logs "job/$J" --tail=200 2>&1
      echo "### kubectl -n $NS get cronjob (LAST_SUCCESS / LAST_RUN)"
      kt get cronjob "$CJ" prt1217-t07-platform-proctira-platform-phi-retention \
        -o custom-columns=NAME:.metadata.name,LAST_SUCCESS:.status.lastSuccessfulTime,LAST_RUN:.status.lastScheduleTime
    } >"${EV}/backup-runbook-diagnosis.txt" 2>&1
    mark backup runbook-diagnosis
    ;;
  recover)
    J="$(cat "${LG}/backup-job.txt")"
    # Runbook Mitigation 1: fix the cause (the bucket in the offsite URI) and restore the schedule.
    patch_cj "$SCHED" "$GOOD"
    mark backup fix-cause "\"offsite\":\"$GOOD\",\"schedule\":\"$SCHED\""
    # Mitigation 2: run the job again by hand.
    MJ="prt1217-t07-platform-proctira-platform-pg-backup-manual-$(date +%s)"
    MJ="${MJ:0:63}"
    kt create job --from="cronjob/${CJ}" "$MJ"
    mark backup manual-job "\"job\":\"$MJ\""
    for ((i = 0; i < 360; i++)); do
      c="$(kt get job "$MJ" -o json | jq -c '[.status.conditions[]? | select(.status=="True") | {type, lastTransitionTime}]')"
      if jq -e 'map(select(.type=="Failed" or .type=="Complete")) | length > 0' <<<"$c" >/dev/null; then break; fi
      sleep 5
    done
    mark backup manual-job-finished "\"conditions\":$c"
    kt logs "job/$MJ" --tail=40 >"${EV}/backup-manual-job.log" 2>&1 || true
    jq -e 'map(select(.type=="Complete")) | length > 0' <<<"$c" >/dev/null || die "manual backup did not complete"
    # Mitigation 3: delete the failed Job so the alert resolves.
    kt delete job "$J"
    mark backup delete-failed-job "\"job\":\"$J\""
    ;;
esac

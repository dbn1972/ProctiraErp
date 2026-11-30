#!/usr/bin/env bash
# =============================================================================
# Production rehearsal — teardown and proof (phase R8, Track 5).
#   kind delete cluster proctira-prodrehearsal
#   docker compose -p proctira-prodrehearsal down -v
#   git worktree remove (no --force; refuses a dirty worktree) for the N-1 / N
#   build worktrees, remove ONLY prodrehearsal-* image tags (never uatenv-*),
#   delete ${REHEARSAL_DIR}/secrets and the local backups,
# then proves: no proctira-prodrehearsal container, nothing listening on
# 35500-35699 (except PR (d)'s 35650-35689 block), and the protected containers
# still running with the same count as at R0. Writes ${REHEARSAL_DIR}/R8.json.
# =============================================================================
set -euo pipefail
# shellcheck source=tools/scripts/prod-rehearsal/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
WT_ROOT="${WT_ROOT:-/home/ec2-user/ProctiraErp/.agents/worktrees}"

pr_assert_cluster "$PR_CLUSTER"
if kind get clusters 2>/dev/null | grep -qx "$PR_CLUSTER"; then
  kind delete cluster --name "$PR_CLUSTER"
fi
if [[ -f "${SECRETS_DIR}/compose.env" ]]; then
  pr_compose --profile rehearsal-off down -v --remove-orphans
else
  # Secrets already gone: down by project label only (no file interpolation).
  docker ps -aq --filter "label=com.docker.compose.project=${PR_PROJECT}" | xargs -r docker rm -f
  docker volume ls -q --filter "label=com.docker.compose.project=${PR_PROJECT}" | xargs -r docker volume rm
  docker network ls -q --filter "label=com.docker.compose.project=${PR_PROJECT}" | xargs -r docker network rm
fi

for wt in "${WT_ROOT}/prodrehearsal-n1" "${WT_ROOT}/prodrehearsal-n"; do
  [[ -d "$wt" ]] || continue
  if [[ -n "$(git -C "$wt" status --porcelain)" ]]; then
    pr_log "worktree ${wt} is dirty; leaving it (inspect, then git worktree remove)"
  else
    git -C "$REPO_ROOT" worktree remove "$wt"
  fi
done
git -C "$REPO_ROOT" worktree prune

docker images --format '{{.Repository}}:{{.Tag}}' \
  | { grep -E '(:prodrehearsal-[0-9a-f]{12}|^localhost/proctira-rehearsal/.*:sha-[0-9a-f]{40})$' || true; } \
  | xargs -r docker rmi >/dev/null
rm -rf "${SECRETS_DIR}" "${REHEARSAL_DIR}/backups" "${REHEARSAL_DIR}/bin"

left="$(docker ps -a --filter "name=${PR_PROJECT}" --format '{{.Names}}' | wc -l | tr -d ' ')"
busy=()
for ((p = PR_PORT_MIN; p <= PR_PORT_MAX; p++)); do
  ((p >= 35650 && p <= 35689)) && continue
  ss -Hltn "sport = :${p}" | grep -q . && busy+=("$p")
done
protected_now="$(docker ps --format '{{.Names}}' | grep -cE "$PR_PROTECTED_RE" || true)"
protected_r0="$(cat "${REHEARSAL_DIR}/protected-count-r0.txt" 2>/dev/null || echo unknown)"
# Other workflows start and stop their own protected stacks (aitest-*, uatenv-*)
# on this shared host, so a count change is reported by name, not fatal: the
# rehearsal only ever addresses proctira-prodrehearsal-* (pr_compose -p,
# pr_assert_target_container).
docker ps --format '{{.Names}}' | grep -E "$PR_PROTECTED_RE" | sort >"${REHEARSAL_DIR}/protected-r8.txt" || true
protected_gone="$(comm -23 "${REHEARSAL_DIR}/protected-r0.txt" "${REHEARSAL_DIR}/protected-r8.txt" 2>/dev/null | paste -sd, - || true)"
protected_new="$(comm -13 "${REHEARSAL_DIR}/protected-r0.txt" "${REHEARSAL_DIR}/protected-r8.txt" 2>/dev/null | paste -sd, - || true)"
pr_record R8 "{\"at\":\"$(pr_utc)\",\"containersLeft\":${left},\"portsBusy\":\"${busy[*]:-}\",\"protectedR0\":\"${protected_r0}\",\"protectedNow\":${protected_now},\"protectedGone\":\"${protected_gone}\",\"protectedNew\":\"${protected_new}\",\"secretsDeleted\":$([[ -d "$SECRETS_DIR" ]] && echo false || echo true)}"
[[ "$left" == 0 && ${#busy[@]} -eq 0 ]] || pr_die "teardown incomplete: containers=${left} ports=${busy[*]:-}"
if [[ "$protected_r0" != unknown && "$protected_now" != "$protected_r0" ]]; then
  pr_log "WARNING: protected containers changed since R0 (R0=${protected_r0} now=${protected_now}); gone: ${protected_gone:-none}; new: ${protected_new:-none}. Check their owners' workflows."
fi
pr_log "teardown complete"

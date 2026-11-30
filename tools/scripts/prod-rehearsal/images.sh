#!/usr/bin/env bash
# =============================================================================
# Production rehearsal — build or retag the N-1 and N images (Track 5).
#
#   N-1  api-gateway + web built from a detached worktree of N1_SHA (default
#        5e6d9713c9b5…, the first-parent main commit before #796, schema 319)
#        with the Release Dockerfiles (detect-affected-services docker-config).
#   N    the main tip (N_SHA, default origin/main). When nothing image-relevant
#        changed since UATENV_BASE_SHA (c8e2bb2709a3), the existing main-built
#        proctira/{api-gateway,web}:uatenv-<base12> images are RETAGGED (the
#        empty diff is recorded as provenance); otherwise built from a
#        detached worktree of N_SHA. Never removes or overwrites uatenv-* tags.
#   dr-tools  built from N with infrastructure/docker/Dockerfile.dr-tools.
# Tags: proctira/<svc>:prodrehearsal-<sha12>. Writes ${REHEARSAL_DIR}/images.json.
# =============================================================================
set -euo pipefail
# shellcheck source=tools/scripts/prod-rehearsal/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

WT_ROOT="${WT_ROOT:-/home/ec2-user/ProctiraErp/.agents/worktrees}"
N1_SHA="${N1_SHA:-5e6d9713c9b5b5fbb65dfff859d5e4b3f6f0fea4}"
UATENV_BASE_SHA="${UATENV_BASE_SHA:-c8e2bb2709a3}"
git -C "$REPO_ROOT" fetch -q origin main
N_SHA="${N_SHA:-$(git -C "$REPO_ROOT" rev-parse origin/main)}"
N1_TAG="prodrehearsal-${N1_SHA:0:12}"
N_TAG="prodrehearsal-${N_SHA:0:12}"
IMAGE_PATHS=(apps packages db workers infrastructure/docker Dockerfile.fastify-base Dockerfile.web-base pnpm-lock.yaml tools/scripts/services.json)

build_from() {
  local wt="$1" svc="$2" tag="$3" cfg dockerfile
  cfg="$(cd "$wt" && node tools/scripts/detect-affected-services.mjs docker-config --service "$svc")"
  dockerfile="$(printf '%s\n' "$cfg" | sed -n 's/^dockerfile=//p')"
  [[ -n "$dockerfile" ]] || pr_die "no dockerfile for ${svc} in ${wt}"
  pr_guard
  pr_log "building proctira/${svc}:${tag} from ${wt} (${dockerfile})"
  docker build -q -f "${wt}/${dockerfile}" -t "proctira/${svc}:${tag}" "$wt" >/dev/null
}

ensure_worktree() {
  local path="$1" sha="$2"
  if [[ ! -d "$path" ]]; then
    git -C "$REPO_ROOT" worktree add --detach "$path" "$sha" >/dev/null
  fi
  [[ "$(git -C "$path" rev-parse HEAD)" == "$(git -C "$REPO_ROOT" rev-parse "$sha")" ]] \
    || pr_die "${path} is not at ${sha}"
}

# --- N-1 ---------------------------------------------------------------------
N1_WT="${WT_ROOT}/prodrehearsal-n1"
for svc in api-gateway web; do
  if docker image inspect "proctira/${svc}:${N1_TAG}" >/dev/null 2>&1; then
    pr_log "proctira/${svc}:${N1_TAG} already present"
  else
    ensure_worktree "$N1_WT" "$N1_SHA"
    build_from "$N1_WT" "$svc" "$N1_TAG"
  fi
done

# --- N -----------------------------------------------------------------------
N_PROVENANCE=build
if git -C "$REPO_ROOT" diff --quiet "$UATENV_BASE_SHA" "$N_SHA" -- "${IMAGE_PATHS[@]}" \
  && docker image inspect "proctira/api-gateway:uatenv-${UATENV_BASE_SHA}" >/dev/null 2>&1 \
  && docker image inspect "proctira/web:uatenv-${UATENV_BASE_SHA}" >/dev/null 2>&1; then
  N_PROVENANCE="retag of uatenv-${UATENV_BASE_SHA} (empty image-path diff ${UATENV_BASE_SHA}..${N_SHA:0:12})"
  for svc in api-gateway web; do
    docker tag "proctira/${svc}:uatenv-${UATENV_BASE_SHA}" "proctira/${svc}:${N_TAG}"
  done
else
  N_WT="${WT_ROOT}/prodrehearsal-n"
  ensure_worktree "$N_WT" "$N_SHA"
  for svc in api-gateway web; do build_from "$N_WT" "$svc" "$N_TAG"; done
fi
if ! docker image inspect "proctira/dr-tools:${N_TAG}" >/dev/null 2>&1; then
  pr_guard
  pr_log "building proctira/dr-tools:${N_TAG}"
  docker build -q -f "${REPO_ROOT}/infrastructure/docker/Dockerfile.dr-tools" \
    -t "proctira/dr-tools:${N_TAG}" "$REPO_ROOT" >/dev/null
fi

ids() { docker image inspect --format '{{.Id}}' "$1"; }
pr_record images "$(cat <<JSON
{
  "n1": { "sha": "${N1_SHA}", "tag": "${N1_TAG}",
          "api-gateway": "$(ids "proctira/api-gateway:${N1_TAG}")",
          "web": "$(ids "proctira/web:${N1_TAG}")" },
  "n": { "sha": "${N_SHA}", "tag": "${N_TAG}", "provenance": "${N_PROVENANCE}",
         "api-gateway": "$(ids "proctira/api-gateway:${N_TAG}")",
         "web": "$(ids "proctira/web:${N_TAG}")",
         "dr-tools": "$(ids "proctira/dr-tools:${N_TAG}")" },
  "recordedAt": "$(pr_utc)"
}
JSON
)"
echo "N1_TAG=${N1_TAG}"
echo "N_TAG=${N_TAG}"

#!/usr/bin/env bash
# PRT-T04-2 mechanism check: during first start on an empty volume, sample both
# healthcheck commands every ~0.2 s inside the container:
#   socket: the origin/main healthcheck   pg_isready -U postgres -d proctira
#   tcp:    the fixed healthcheck         pg_isready -h 127.0.0.1 -p 5432 -U postgres -d proctira
# and a real TCP client query. Prints the samples where the socket probe passes
# while TCP is refused (the window in which compose could report "healthy").
# Usage: hc-probe-window.sh <worktree> [cpus]
set -euo pipefail
WT="${1:?worktree}"
CPUS="${2:-0.2}"
N=prt1217-t04-hcprobe
IMG="$(sed -n '/^  postgres:/,/^  [a-z]/s/^    image: //p' "$WT/docker-compose.yml" | head -1)"
docker rm -f "$N" >/dev/null 2>&1 || true
docker run -d --name "$N" --cpus "$CPUS" --network none \
  -e POSTGRES_PASSWORD=probe-only -e POSTGRES_DB=proctira -e MIGRATOR_PASSWORD=probe-only -e APP_ROLE_PASSWORD=probe-only \
  -v "$WT/db/bootstrap/01_runtime_roles.sql:/docker-entrypoint-initdb.d/01_runtime_roles.sql:ro" \
  -v "$WT/db/docker-init/02_local_passwords.sh:/docker-entrypoint-initdb.d/02_local_passwords.sh:ro" \
  "$IMG" >/dev/null
trap 'docker rm -f "$N" >/dev/null 2>&1 || true' EXIT
echo "# image ${IMG}, --cpus ${CPUS}; columns: utc socket-probe tcp-probe tcp-query"
window=0
for _ in $(seq 1 300); do
  line="$(docker exec "$N" sh -c '
    s=fail; pg_isready -q -U postgres -d proctira && s=ok
    t=fail; pg_isready -q -h 127.0.0.1 -p 5432 -U postgres -d proctira && t=ok
    q=fail; PGPASSWORD=probe-only psql -h 127.0.0.1 -U postgres -d proctira -XAtc "select 1" >/dev/null 2>&1 && q=ok
    echo "$s $t $q"' 2>/dev/null || echo 'n/a n/a n/a')"
  echo "$(date -u +%T.%3N) ${line}"
  [[ "$line" == "ok fail fail" ]] && window=$((window + 1))
  [[ "$line" == "ok ok ok" ]] && docker logs "$N" 2>&1 | grep -q 'PostgreSQL init process complete' && break
  sleep 0.2
done
echo "samples with socket probe ok while TCP refused: ${window}"

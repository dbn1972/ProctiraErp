#!/usr/bin/env bash
# =============================================================================
# Production-like synthetic volume seed (restore drill at volume, release
# rehearsal, load-test fixtures). Runs tools/scripts/seed-prodlike-volume.sql
# once per tenant as the MIGRATOR with app.tenant_id bound, so FORCE RLS and
# the strict tenant FKs hold (check-strict-tenant-fks --live stays clean).
#
# Usage:
#   MIGRATOR_DATABASE_URL=postgresql://proctira:...@host/db \
#   SEED_PRODLIKE_CONFIRM_DB=<db> SCALE=1 bash tools/scripts/seed-prodlike-volume.sh
#
# Env:
#   MIGRATOR_DATABASE_URL     migrator URL (required; DATABASE_URL accepted)
#   SEED_PRODLIKE_CONFIRM_DB  must equal current_database() (guard against the
#                             wrong target; synthetic data never goes to production)
#   SCALE                     multiplier (default 1): students per tenant = 2000*SCALE
#                             (minimum 40), attendance days = 180 at any scale
#   TENANTS                   number of tenants (default 5)
#   DAYS                      attendance school days (default 180)
#   FIXTURE_OUT               optional path: write load-test ids per tenant (JSON)
# Refuses NODE_ENV=production / ENVIRONMENT=production.
# At SCALE=1: 5 tenants x 2,000 students; 1.8 M attendance rows; 40,000
# invoices; 30,000 payments; 240,000 grade entries.
# =============================================================================
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DB_URL="${MIGRATOR_DATABASE_URL:-${DATABASE_URL:-}}"
[[ -n "$DB_URL" ]] || {
  echo "seed-prodlike-volume: MIGRATOR_DATABASE_URL is required" >&2
  exit 1
}
if [[ "${NODE_ENV:-}" == "production" || "${ENVIRONMENT:-}" == "production" ]]; then
  echo "seed-prodlike-volume: refusing to seed synthetic volume with NODE_ENV/ENVIRONMENT=production" >&2
  exit 2
fi
CURRENT_DB="$(psql "$DB_URL" -At -v ON_ERROR_STOP=1 -c 'SELECT current_database()')"
if [[ "${SEED_PRODLIKE_CONFIRM_DB:-}" != "$CURRENT_DB" ]]; then
  echo "seed-prodlike-volume: set SEED_PRODLIKE_CONFIRM_DB=${CURRENT_DB} to seed this database" >&2
  exit 1
fi
ROLE_OK="$(psql "$DB_URL" -At -c "SELECT (NOT rolsuper AND NOT rolbypassrls)::text FROM pg_roles WHERE rolname = current_user")"
[[ "$ROLE_OK" == "true" ]] || {
  echo "seed-prodlike-volume: connect as the migrator (NOSUPERUSER NOBYPASSRLS) so RLS WITH CHECK applies" >&2
  exit 1
}
SCALE="${SCALE:-1}"
TENANTS="${TENANTS:-5}"
DAYS="${DAYS:-180}"
[[ "$SCALE" =~ ^[0-9]+(\.[0-9]+)?$ && "$TENANTS" =~ ^[1-9][0-9]?$ && "$DAYS" =~ ^[1-9][0-9]{0,2}$ ]] || {
  echo "seed-prodlike-volume: SCALE must be a number, TENANTS 1-99, DAYS 1-217" >&2
  exit 1
}
((DAYS <= 217)) || {
  echo "seed-prodlike-volume: DAYS must be <= 217 (weekdays in the seeded year)" >&2
  exit 1
}
STUDENTS="$(awk -v s="$SCALE" 'BEGIN { n = int(2000 * s + 0.5); if (n < 40) n = 40; print n }')"

# Deterministic, v4-shaped tenant ids so fixtures and reruns agree.
tenant_uuid() {
  local h
  h="$(printf 'proctira-prodlike-tenant-%s' "$1" | md5sum | cut -c1-32)"
  printf '%s-%s-4%s-8%s-%s' "${h:0:8}" "${h:8:4}" "${h:13:3}" "${h:17:3}" "${h:20:12}"
}

START="$(date +%s)"
for ((n = 1; n <= TENANTS; n++)); do
  t0="$(date +%s)"
  psql "$DB_URL" -q -X -v ON_ERROR_STOP=1 \
    -v tenant_id="$(tenant_uuid "$n")" -v slug="prodlike-${n}" \
    -v students="$STUDENTS" -v days="$DAYS" \
    -f "$ROOT/tools/scripts/seed-prodlike-volume.sql"
  echo "seed-prodlike-volume: prodlike-${n} in $(($(date +%s) - t0))s"
done
# Fresh statistics after a bulk load (the #801 / 308 lesson: stale stats on
# freshly loaded RLS tables give bad join plans).
psql "$DB_URL" -q -X -v ON_ERROR_STOP=1 <<'SQL'
SELECT format('ANALYZE public.%I', tablename) FROM pg_tables
 WHERE schemaname = 'public' AND tableowner = current_user ORDER BY 1 \gexec
SQL
echo "seed-prodlike-volume: ${TENANTS} tenant(s) x ${STUDENTS} students, ${DAYS} days in $(($(date +%s) - START))s"

if [[ -n "${FIXTURE_OUT:-}" ]]; then
  {
    echo '{ "tenants": ['
    for ((n = 1; n <= TENANTS; n++)); do
      tid="$(tenant_uuid "$n")"
      psql "$DB_URL" -At -X -v ON_ERROR_STOP=1 -v tid="$tid" -v slug="prodlike-${n}" <<'SQL'
SELECT set_config('app.tenant_id', :'tid', false) \g /dev/null
SELECT json_build_object(
  'name', :'slug',
  'tenantId', :'tid',
  'token', '',
  'institutionId', c.institution_id,
  'classId', c.id,
  'academicPeriodId', c.academic_period_id,
  'studentIds', (SELECT json_agg(e.student_id ORDER BY e.student_id)
                   FROM (SELECT student_id FROM enrollments
                          WHERE tenant_id = :'tid'::uuid AND class_id = c.id
                          ORDER BY student_id LIMIT 20) e))
FROM classes c WHERE c.tenant_id = :'tid'::uuid ORDER BY c.institution_id, c.name LIMIT 1;
SQL
      ((n < TENANTS)) && echo ','
    done
    echo '] }'
  } >"$FIXTURE_OUT"
  echo "seed-prodlike-volume: fixture ids -> ${FIXTURE_OUT} (tokens are filled by make-fixtures.mjs)"
fi

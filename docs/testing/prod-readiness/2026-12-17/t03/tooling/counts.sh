#!/usr/bin/env bash
# Exact row count of every public base/partitioned table (superuser session, read-only).
# Usage: counts.sh <label>  -> evidence/counts/<label>.tsv
set -euo pipefail
source /home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-prod-readiness-tests-2026-12-17/t03-migration-rehearsal/bin/env.sh
mkdir -p "$L/evidence/counts"
out="$L/evidence/counts/$1.tsv"
psql "$SUPER_DB_URL" -X -At -q -v ON_ERROR_STOP=1 -c "
SELECT string_agg(format('SELECT %L AS t, count(*) AS n FROM public.%I', c.relname, c.relname), ' UNION ALL ' ORDER BY c.relname)
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition" > "$L/evidence/counts/.q.sql"
{ echo 'SET default_transaction_read_only = on;'; cat "$L/evidence/counts/.q.sql"; echo ' ORDER BY 1;'; } \
  | psql "$SUPER_DB_URL" -X -At -F $'\t' -v ON_ERROR_STOP=1 -q > "$out"
rm -f "$L/evidence/counts/.q.sql"
psql "$SUPER_DB_URL" -X -At -c "SELECT 'db_size_bytes', pg_database_size(current_database())" -F $'\t' > "$L/evidence/counts/$1.size"
echo "counts: $(wc -l < "$out") tables -> $out"

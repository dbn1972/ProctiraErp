#!/usr/bin/env bash
# Apply numbered domain SQL under db/sql/ (after Prisma migrate deploy).
# Gap G-002: CI / live setup must apply 001–N so raw-SQL modules hit Postgres.
#
# W1-DATA-05 — ledger-safe resume (fail-closed):
#   - Bootstrap schema_migrations before any file apply.
#   - Per file: skip when ledger checksum matches; fail on mismatch;
#     adopt legacy NULL checksum rows without re-applying.
#   - Prefer one transaction per file (psql --single-transaction) so a failed
#     file rolls back and is not recorded. See "Multi-statement limits" below.
#   - Record filename + sha256 in schema_migrations only after successful apply.
#   - Non-txn / CONCURRENTLY files: statement-level phase ledger
#     (schema_migration_phases) so a mid-file failure resumes at the next
#     unapplied phase. Phases must be idempotent (IF NOT EXISTS / OR REPLACE)
#     so DDL that committed before the phase row was written can re-run safely.
#
# Usage:
#   DATABASE_URL=postgresql://... bash tools/scripts/apply-sql.sh
#   bash tools/scripts/apply-sql.sh --dry-run
#
# Connection:
#   Prefers MIGRATOR_DATABASE_URL (table-owning role for DDL), then DATABASE_URL.
#   If unset, uses libpq defaults (PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE)
#   with PGDATABASE defaulting to "proctira".
#
# W1-DATA-10 role bootstrap:
#   When BOOTSTRAP_DATABASE_URL is set, runs tools/scripts/bootstrap-db-roles.sh
#   before the ledger apply so fresh installs do not need hand-written CREATE ROLE.
#   The only manual prerequisite remains a superuser/CREATEROLE bootstrap URL.
#
# Seeds under db/seeds/ are NOT applied here — they are demo/cert data and may
# be destructive. Apply them explicitly (see db/README.md).
#
# G-705: demo seed files inside db/sql (NNNb_*_seed.sql) are applied only when
#        APPLY_SEEDS=1 (CI / local dev). Production must not set it.
# G-718 / W1-DATA-06: 021a + 021b (create), 068 (VALIDATE), 082 (repair
#        create+validate+assert), and 100 (text→uuid completion for the last 23
#        tables, plus the repo-wide FK assertion) apply when APPLY_STRICT_FKS=1.
#        Default ON when CI=true or NODE_ENV=production; local fixtures may set
#        APPLY_STRICT_FKS=0. Gate: tools/scripts/check-strict-tenant-fks.mjs.
#
# Multi-statement limits (per-file transaction):
#   psql --single-transaction wraps each file + its ledger INSERT. Statements
#   that cannot run inside a transaction block (notably CREATE INDEX
#   CONCURRENTLY, VACUUM, and some ALTER TYPE … ADD VALUE forms on older
#   Postgres) must either be avoided under db/sql/ or applied with
#   APPLY_SQL_NO_TX=1 (disables -1 for every file — use only when required).
#   Files whose text matches CONCURRENTLY are applied without -1 automatically.
#   Non-txn files use schema_migration_phases (per-statement) for resumable
#   recovery; author phases as idempotent compensating-forward DDL.
#   Whole-set atomicity across all numbered files is intentionally not
#   attempted; resume safety is the file ledger + per-file TX (txn path) or
#   the phase ledger (non-txn path).
#
# W1-DATA-17 — session timeouts (online-safe apply):
#   Every psql session sets lock_timeout + statement_timeout before DDL so a
#   blocked ACCESS EXCLUSIVE wait fails the deploy instead of queuing app
#   traffic. Defaults: lock 5s, statement 30min (override via
#   APPLY_SQL_LOCK_TIMEOUT / APPLY_SQL_STATEMENT_TIMEOUT). See
#   tools/scripts/migration-timeouts.sh and docs/audits/DATA_W1_DATA_17_TIMEOUTS.md.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=migration-timeouts.sh
source "$ROOT/tools/scripts/migration-timeouts.sh"
SQL_DIR="${APPLY_SQL_DIR:-$ROOT/db/sql}"
# PRC-L556: reviewed allow-list for seed checksum re-baselines. Consulted ONLY in
# the checksum-mismatch branch and ONLY for seed files; numbered migrations can
# never be re-baselined. A fixture run (APPLY_SQL_DIR set) may override the path.
SEED_REBASELINE_FILE="${SEED_REBASELINE_FILE:-$ROOT/tools/scripts/seed-checksum-rebaseline.json}"
DRY_RUN=0
APPLY_SEEDS="${APPLY_SEEDS:-0}"
# W1-DATA-06 / PRC-L290 / PRC-L380: strict tenant FKs default ON (CI, production
# and any apply with NODE_ENV unset); only NODE_ENV=development|test defaults
# OFF (local unit fixtures, see usage). An explicit APPLY_STRICT_FKS=0|1 always wins.
if [[ -z "${APPLY_STRICT_FKS+x}" ]]; then
  if [[ "${CI:-}" != "true" && ("${NODE_ENV:-}" == "development" || "${NODE_ENV:-}" == "test") ]]; then
    APPLY_STRICT_FKS=0
  else
    APPLY_STRICT_FKS=1
  fi
fi
APPLY_SQL_NO_TX="${APPLY_SQL_NO_TX:-0}"
BOOTSTRAP_SCRIPT="$ROOT/tools/scripts/bootstrap-db-roles.sh"

usage() {
  cat <<'EOF'
Usage: apply-sql.sh [--dry-run] [--help]

Apply all db/sql/[0-9]*.sql files in LC_ALL=C sort order via psql
(-v ON_ERROR_STOP=1). Exits non-zero on first failure.

  --dry-run   List files that would be considered; do not run psql
  --help      Show this help

Environment:
  MIGRATOR_DATABASE_URL  Table-owning / DDL role URL (preferred for apply)
  DATABASE_URL           Used when MIGRATOR_DATABASE_URL is unset
  PGDATABASE             Used when neither URL is set (default: proctira)
  PGHOST/PGPORT/PGUSER/PGPASSWORD  Standard libpq vars when URL unset
  BOOTSTRAP_DATABASE_URL Superuser URL — when set, runs bootstrap-db-roles.sh first
  APPLY_SEEDS=1          Also apply db/sql/*b_*_seed.sql demo rows (never in prod)
  APPLY_STRICT_FKS=1     Apply 021a/021b create, 068 VALIDATE, 082 repair, 100 uuid (prod/CI default)
  APPLY_STRICT_FKS=0     Skip strict tenant FK files (local unit fixtures only)
  APPLY_SQL_DIR          Override SQL directory (tests / fixtures)
  APPLY_SQL_NO_TX=1      Disable per-file --single-transaction for all files
  APPLY_SQL_LOCK_TIMEOUT     Session lock_timeout (default: 5s / MIGRATION_LOCK_TIMEOUT)
  APPLY_SQL_STATEMENT_TIMEOUT Session statement_timeout (default: 30min)

W1-DATA-05 ledger:
  Applied files are recorded in schema_migrations (filename + sha256).
  Re-runs skip unchanged checksums and fail closed on checksum mismatch.
  Non-txn / CONCURRENTLY files also use schema_migration_phases for mid-file resume.

Test-only failure injection (requires APPLY_SQL_ALLOW_FAIL_INJECT=1):
  APPLY_SQL_FAIL_BEFORE_PHASE=N       Exit before applying phase N (0-based)
  APPLY_SQL_FAIL_AFTER_PHASE_DDL=N    Exit after phase N DDL, before phase row
  APPLY_SQL_FAIL_AFTER_PHASE=N        Exit after phase N is recorded

W1-DATA-10 bootstrap:
  See db/bootstrap/README.md and tools/scripts/bootstrap-db-roles.sh.

W1-DATA-17 timeouts:
  Every psql session SETs lock_timeout + statement_timeout before DDL.
  On lock_timeout / lock_not_available, re-run this script after blockers
  release — the failed file is not ledger-recorded (per-file transaction).

W1-DATA-11 privileges:
  After numbered SQL, runs apply-runtime-table-privileges.sh to sync
  proctira_app grants from db/runtime-table-privileges.json (no table
  DEFAULT PRIVILEGES blanket).
EOF
}

is_seed_file() {
  [[ "$(basename "$1")" =~ ^[0-9]+b_.*_seed\.sql$ ]]
}

is_strict_fk_file() {
  local base
  base="$(basename "$1")"
  # Create (021a/021b), VALIDATE (068), repair (082) and the uuid completion (100)
  # share the same gate so 068 cannot be ledger-recorded as a no-op when create
  # was skipped.
  #
  # 100 belongs here: it is the file that finishes W1-DATA-06 by migrating the
  # last 23 text tenant_id columns to uuid and attaching their FKs, and it closes
  # with a repo-wide assertion that every uuid tenant_id column has a validated FK
  # to tenants. Those FKs are created by 021b and validated by 068/082 — so with
  # this gate off, 100 was asserting a state that the same gate had just skipped
  # producing, and a bare `bash tools/scripts/apply-sql.sh` on a clean database
  # failed after 100+ files with a message naming 38 tables 100 does not touch.
  # Gating it keeps the assertion at full repo-wide strength wherever the strict
  # FK chain actually ran (CI, production) instead of weakening the assertion.
  #
  # Gating does not *create* a text/uuid divergence: 100 has no CONCURRENTLY, so
  # it applied under --single-transaction and its failure rolled the whole file
  # back. Those 23 columns were already text in this configuration, and 101/102
  # were stranded behind the abort too. What changes is that the apply now
  # completes and 101/102 land.
  #
  # What an APPLY_STRICT_FKS=0 database is NOT is runnable. 082 and 100 are both
  # in PERMANENT_RUNTIME_INTEGRITY_MIGRATIONS
  # (packages/shared/database/src/schema-readiness.ts), so assertDatabaseSchemaReady
  # throws DatabaseSchemaNotReadyError at boot and names them. 082 already did that
  # before 100 joined the gate, which is why the usage text calls this
  # configuration "local unit fixtures only" — it is a fixture database, not an
  # application database. Run with APPLY_STRICT_FKS=1 to get one you can serve
  # from.
  case "$base" in
    021a_strict_fk_prerequisite_tenants.sql|\
    021b_tenant_fk_constraints.sql|\
    068_validate_tenant_fk_constraints.sql|\
    082_repair_strict_tenant_fk_validate.sql|\
    100_tenant_id_uuid_fks.sql)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

file_checksum() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    echo ""
  fi
}

file_needs_no_tx() {
  # CREATE INDEX CONCURRENTLY (and similar) cannot run inside a transaction.
  grep -qiE '[[:space:]]CONCURRENTLY[[:space:]]' "$1" 2>/dev/null
}

# PRC-L556: look up a seed-checksum re-baseline allow-list entry.
# Args: <basename> <ledger_old_checksum> <current_file_checksum>
# Prints the matching entry's prcId and returns 0 ONLY when:
#   - the allow-list file exists and is valid JSON, AND
#   - is_seed_file(basename) is true (numbered migrations can never re-baseline), AND
#   - exactly one entry has filename == basename, AND
#   - that entry's oldChecksum == the ledger checksum, AND
#   - that entry's newChecksum == the current file checksum.
# Any other condition returns non-zero so the caller fails closed exactly as before.
seed_rebaseline_lookup() {
  local name="$1" ledger="$2" cur="$3"
  [[ -f "$SEED_REBASELINE_FILE" ]] || return 1
  # Seeds only: an allow-list entry naming a non-seed file is rejected here.
  is_seed_file "$name" || return 1
  SRB_NAME="$name" SRB_LEDGER="$ledger" SRB_CUR="$cur" \
    node -e '
      const fs = require("fs");
      let list;
      try { list = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); }
      catch { process.exit(1); }
      if (!Array.isArray(list)) process.exit(1);
      const name = process.env.SRB_NAME;
      const matches = list.filter(e => e && e.filename === name);
      // Reject duplicates or a missing entry.
      if (matches.length !== 1) process.exit(1);
      const e = matches[0];
      // Reject an entry that names a non-seed file.
      if (!/^[0-9]+b_.*_seed\.sql$/.test(String(e.filename))) process.exit(1);
      if (typeof e.oldChecksum !== "string" || typeof e.newChecksum !== "string") process.exit(1);
      if (e.oldChecksum !== process.env.SRB_LEDGER) process.exit(1);
      if (e.newChecksum !== process.env.SRB_CUR) process.exit(1);
      process.stdout.write(String(e.prcId || ""));
    ' "$SEED_REBASELINE_FILE"
}

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done
# PRC-L380: demo seeds must never reach a production database by env mistake.
if [[ "$APPLY_SEEDS" == "1" ]] \
  && [[ "${NODE_ENV:-}" == "production" || "${ENVIRONMENT:-}" == "production" ]] \
  && [[ "${ALLOW_PROD_SEEDS:-}" != "1" ]]; then
  echo "error: APPLY_SEEDS=1 refused with NODE_ENV/ENVIRONMENT=production (set ALLOW_PROD_SEEDS=1 only for an approved demo tenant)" >&2
  exit 2
fi

if [[ ! -d "$SQL_DIR" ]]; then
  echo "error: SQL directory not found: $SQL_DIR" >&2
  exit 1
fi

# Locale C so 006_schema sorts before 006b_seed (en_US.UTF-8 ignores '_').
mapfile -t ALL_SQL_FILES < <(
  shopt -s nullglob
  printf '%s\n' "$SQL_DIR"/[0-9]*.sql | LC_ALL=C sort
)

SQL_FILES=()
SKIPPED=()
for f in "${ALL_SQL_FILES[@]}"; do
  if is_seed_file "$f" && [[ "$APPLY_SEEDS" != "1" ]]; then
    SKIPPED+=("${f#"$ROOT"/} (seed; set APPLY_SEEDS=1)")
    continue
  fi
  if is_strict_fk_file "$f" && [[ "$APPLY_STRICT_FKS" != "1" ]]; then
    SKIPPED+=("${f#"$ROOT"/} (strict FKs; set APPLY_STRICT_FKS=1)")
    continue
  fi
  SQL_FILES+=("$f")
done

if [[ ${#SQL_FILES[@]} -eq 0 ]]; then
  echo "error: no files matching ${SQL_DIR#"$ROOT"/}/[0-9]*.sql (or APPLY_SQL_DIR)" >&2
  exit 1
fi

echo "==> Domain SQL apply order (${#SQL_FILES[@]} files) [W1-DATA-05 ledger-safe]"
for f in "${SQL_FILES[@]}"; do
  echo "  - ${f#"$ROOT"/}"
done
if [[ ${#SKIPPED[@]} -gt 0 ]]; then
  echo "==> Skipped (${#SKIPPED[@]})"
  for s in "${SKIPPED[@]}"; do
    echo "  - $s"
  done
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  if [[ -n "${BOOTSTRAP_DATABASE_URL:-}" ]]; then
    echo "==> Would run W1-DATA-10 bootstrap-db-roles.sh (BOOTSTRAP_DATABASE_URL set)"
  fi
  emit_migration_timeout_banner "==> W1-DATA-17 (dry-run would set)"
  echo "==> Would sync W1-DATA-11 runtime table privileges (apply-runtime-table-privileges.sh)"
  echo "==> Dry run only (seeds under db/seeds/ are documented separately; not applied)"
  exit 0
fi

PSQL_ARGS=(-v ON_ERROR_STOP=1)
# W1-DATA-01: DDL must run as the table owner (migrator), not the runtime app role.
APPLY_DATABASE_URL="${MIGRATOR_DATABASE_URL:-${DATABASE_URL:-}}"
if [[ -n "${APPLY_DATABASE_URL}" ]]; then
  PSQL_TARGET=("$APPLY_DATABASE_URL")
  if [[ -n "${MIGRATOR_DATABASE_URL:-}" ]]; then
    echo "==> Using MIGRATOR_DATABASE_URL for domain SQL apply"
  fi
else
  export PGDATABASE="${PGDATABASE:-proctira}"
  echo "==> DATABASE_URL unset; using libpq defaults (PGDATABASE=$PGDATABASE)"
  PSQL_TARGET=()
fi

if ! command -v psql >/dev/null 2>&1; then
  echo "error: psql not found on PATH" >&2
  exit 1
fi

emit_migration_timeout_banner
# Also export PGOPTIONS so any nested libpq helpers inherit the same bounds.
export_migration_timeout_pgoptions

# W1-DATA-17: prepend SET lock_timeout / statement_timeout on every session.
# stdin (heredoc from callers) is concatenated after the SETs so --single-
# transaction still wraps timeouts + file + ledger INSERT together.
# Always pass -q so SET acknowledgements do not pollute -At capture (ledger
# status / phase digests).
psql_q() {
  {
    printf "SET lock_timeout TO '%s';\n" "${APPLY_SQL_LOCK_TIMEOUT}"
    printf "SET statement_timeout TO '%s';\n" "${APPLY_SQL_STATEMENT_TIMEOUT}"
    # PRC-M205: lets 120_remove_demo_fk_tenant_without_seeds.sql keep demo rows for seed runs.
    if [[ "$APPLY_SEEDS" == "1" ]]; then
      printf "SET app.apply_seeds TO '1';\n"
    fi
    cat
  } | psql "${PSQL_TARGET[@]}" -q "${PSQL_ARGS[@]}" "$@"
}

# W1-DATA-10: create migrator + runtime roles before ledger apply when asked.
maybe_bootstrap_roles() {
  if [[ -z "${BOOTSTRAP_DATABASE_URL:-}" ]]; then
    return 0
  fi
  if [[ ! -x "$BOOTSTRAP_SCRIPT" && ! -f "$BOOTSTRAP_SCRIPT" ]]; then
    echo "error: bootstrap script missing: $BOOTSTRAP_SCRIPT" >&2
    exit 1
  fi
  echo "==> W1-DATA-10: BOOTSTRAP_DATABASE_URL set — running bootstrap-db-roles.sh"
  # shellcheck disable=SC2086
  bash "$BOOTSTRAP_SCRIPT"
}

maybe_bootstrap_roles

# PRC-L380: one apply-sql run per database. The ledger is read and then written
# per file, so two concurrent runs could both apply the same file. A
# session-level advisory lock is held by a coprocess psql for the whole run; it
# is released when this script exits (the coprocess sees EOF and disconnects).
APPLY_SQL_LOCK_KEY="proctira_apply_sql"
APPLY_SQL_LOCK_WAIT_SECONDS="${APPLY_SQL_LOCK_WAIT_SECONDS:-120}"
acquire_apply_sql_lock() {
  local deadline=$((SECONDS + APPLY_SQL_LOCK_WAIT_SECONDS)) got
  coproc APPLY_SQL_LOCK { psql "${PSQL_TARGET[@]}" -X -q -At -v ON_ERROR_STOP=1 2>&1; }
  while :; do
    got=''
    printf "SELECT pg_try_advisory_lock(hashtext('%s'));\n" "$APPLY_SQL_LOCK_KEY" \
      >&"${APPLY_SQL_LOCK[1]}" 2>/dev/null || true
    IFS= read -r -t 30 got <&"${APPLY_SQL_LOCK[0]}" || true
    if [[ "$got" == "t" ]]; then
      echo "==> Holding migration advisory lock ($APPLY_SQL_LOCK_KEY)"
      return 0
    fi
    if [[ "$got" != "f" ]]; then
      echo "error: could not take the apply-sql advisory lock: ${got:-no response from psql}" >&2
      exit 3
    fi
    if ((SECONDS >= deadline)); then
      echo "error: another apply-sql run holds the migration advisory lock ($APPLY_SQL_LOCK_KEY); waited ${APPLY_SQL_LOCK_WAIT_SECONDS}s, refusing to apply concurrently" >&2
      exit 3
    fi
    echo "==> Waiting for migration advisory lock ($APPLY_SQL_LOCK_KEY) held by another run..."
    sleep 2
  done
}
acquire_apply_sql_lock

echo "==> Ensuring schema_migrations + schema_migration_phases ledgers exist"
psql_q -q <<'SQL'
CREATE TABLE IF NOT EXISTS schema_migrations (
  filename    TEXT PRIMARY KEY,
  checksum    TEXT,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  applied_by  TEXT NOT NULL DEFAULT current_user
);
CREATE TABLE IF NOT EXISTS schema_migration_phases (
  filename      TEXT NOT NULL,
  phase_idx     INT NOT NULL,
  phase_digest  TEXT NOT NULL,
  file_checksum TEXT NOT NULL,
  applied_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (filename, phase_idx)
);
SQL

SPLIT_PHASES_JS="$ROOT/tools/scripts/split-sql-phases.mjs"

# Test-only hooks — ignored unless APPLY_SQL_ALLOW_FAIL_INJECT=1.
maybe_fail_inject() {
  local hook="$1"
  local phase_idx="$2"
  if [[ "${APPLY_SQL_ALLOW_FAIL_INJECT:-0}" != "1" ]]; then
    return 0
  fi
  local want="${!hook:-}"
  if [[ -n "$want" && "$want" == "$phase_idx" ]]; then
    echo "error: W1-DATA-05 fail-inject $hook=$phase_idx (test hook)" >&2
    exit 99
  fi
}

# Apply a non-txn file statement-by-statement with resumable phase ledger.
# Phases must be idempotent so a crash between DDL and phase INSERT can re-run.
apply_file_with_phases() {
  local f="$1"
  local name="$2"
  local sum="$3"
  local rel="$4"
  local phase_dir phase_count phase_file phase_idx phase_digest status
  local sql_path_escaped

  if [[ ! -f "$SPLIT_PHASES_JS" ]]; then
    echo "error: W1-DATA-05 phase splitter missing: $SPLIT_PHASES_JS" >&2
    exit 1
  fi

  phase_dir="$(mktemp -d "${TMPDIR:-/tmp}/w1-data05-phases.XXXXXX")"
  # Clean temp phases on success return or fail-inject exit.
  # shellcheck disable=SC2064
  trap "rm -rf -- $(printf '%q' "$phase_dir")" EXIT

  phase_count="$(node "$SPLIT_PHASES_JS" "$f" "$phase_dir" | tr -d '[:space:]')"
  if [[ -z "$phase_count" || "$phase_count" == "0" ]]; then
    echo "error: W1-DATA-05 no executable phases in $rel" >&2
    exit 1
  fi
  echo "==> Phase ledger: $rel ($phase_count phases, resumable non-txn)"

  mapfile -t PHASE_FILES < <(
    shopt -s nullglob
    printf '%s\n' "$phase_dir"/*.sql | LC_ALL=C sort
  )

  phase_idx=0
  for phase_file in "${PHASE_FILES[@]}"; do
    phase_digest="$(file_checksum "$phase_file")"
    if [[ -z "$phase_digest" ]]; then
      echo "error: W1-DATA-05 cannot checksum phase $phase_idx of $rel" >&2
      exit 1
    fi

    status="$(
      psql_q -At -v name="$name" -v idx="$phase_idx" <<'SQL'
SELECT CASE
  WHEN NOT EXISTS (
    SELECT 1 FROM schema_migration_phases
    WHERE filename = :'name' AND phase_idx = (:'idx')::int
  ) THEN 'missing'
  ELSE (
    SELECT phase_digest || '|' || file_checksum
    FROM schema_migration_phases
    WHERE filename = :'name' AND phase_idx = (:'idx')::int
  )
END;
SQL
    )"

    if [[ "$status" == "${phase_digest}|${sum}" ]]; then
      echo "==> Skip phase $phase_idx of $rel (phase ledger match)"
      maybe_fail_inject APPLY_SQL_FAIL_AFTER_PHASE "$phase_idx"
      phase_idx=$((phase_idx + 1))
      continue
    fi

    if [[ "$status" != "missing" ]]; then
      echo "error: W1-DATA-05 phase checksum mismatch for $name phase $phase_idx" >&2
      echo "  ledger: $status" >&2
      echo "  phase:  ${phase_digest}|${sum}" >&2
      echo "  Refusing to re-apply a drifted phase. Restore the original file or add a forward migration." >&2
      exit 1
    fi

    maybe_fail_inject APPLY_SQL_FAIL_BEFORE_PHASE "$phase_idx"

    echo "==> Applying phase $phase_idx of $rel"
    sql_path_escaped="${phase_file//\'/\'\'}"
    psql_q <<SQL
\\i '${sql_path_escaped}'
SQL

    maybe_fail_inject APPLY_SQL_FAIL_AFTER_PHASE_DDL "$phase_idx"

    psql_q -q -v name="$name" -v idx="$phase_idx" -v pdig="$phase_digest" -v sum="$sum" <<'SQL'
INSERT INTO schema_migration_phases (filename, phase_idx, phase_digest, file_checksum)
VALUES (:'name', (:'idx')::int, :'pdig', :'sum');
SQL

    maybe_fail_inject APPLY_SQL_FAIL_AFTER_PHASE "$phase_idx"
    phase_idx=$((phase_idx + 1))
  done

  psql_q -q -v name="$name" -v sum="$sum" <<'SQL'
INSERT INTO schema_migrations (filename, checksum)
VALUES (:'name', :'sum')
ON CONFLICT (filename) DO UPDATE
SET checksum = EXCLUDED.checksum, applied_at = NOW();
-- File complete: phase rows are retained for audit; resume uses schema_migrations
-- first and only consults phases when the file ledger row is still missing.
SQL

  rm -rf -- "$phase_dir"
  trap - EXIT
}

APPLIED=0
LEDGER_SKIPPED=0
ADOPTED=0

for f in "${SQL_FILES[@]}"; do
  rel="${f#"$ROOT"/}"
  name="$(basename "$f")"
  sum="$(file_checksum "$f")"
  if [[ -z "$sum" || "$sum" == "n/a" ]]; then
    echo "error: W1-DATA-05 fail-closed: cannot compute sha256 for $rel (need sha256sum or shasum)" >&2
    exit 1
  fi

  # status: missing | null | <hex>
  # -q suppresses "SET" lines from the W1-DATA-17 timeout preamble so the
  # captured status is a single token (not SET\nSET\nmissing).
  status="$(
    psql_q -Atq -v name="$name" <<'SQL'
SELECT CASE
  WHEN NOT EXISTS (
    SELECT 1 FROM schema_migrations WHERE filename = :'name'
  ) THEN 'missing'
  WHEN (
    SELECT checksum FROM schema_migrations WHERE filename = :'name'
  ) IS NULL THEN 'null'
  ELSE (
    SELECT checksum FROM schema_migrations WHERE filename = :'name'
  )
END;
SQL
  )"
  # Tolerate incidental whitespace from psql wrappers.
  status="$(printf '%s' "$status" | tr -d '\r' | awk 'NF{p=$0} END{print p}')"

  if [[ "$status" == "$sum" ]]; then
    echo "==> Skip $rel (ledger checksum match)"
    LEDGER_SKIPPED=$((LEDGER_SKIPPED + 1))
    continue
  fi

  if [[ "$status" != "missing" && "$status" != "null" ]]; then
    # PRC-L556: a reviewed seed re-baseline updates the ledger checksum without
    # re-applying, mirroring the NULL-adoption path below. Accepted ONLY for a
    # seed file whose allow-list entry's {oldChecksum,newChecksum} exactly match
    # the ledger checksum and the current file checksum. Every other mismatch
    # (unlisted file, wrong old value, listed non-seed migration) falls through
    # to the existing fail-closed error.
    if rebaseline_prc="$(seed_rebaseline_lookup "$name" "$status" "$sum")"; then
      echo "==> Re-baseline seed $rel: ledger $status → $sum (${rebaseline_prc:-reviewed}; skip re-apply)"
      psql_q -q -v name="$name" -v sum="$sum" <<'SQL'
UPDATE schema_migrations
SET checksum = :'sum', applied_at = NOW()
WHERE filename = :'name';
SQL
      LEDGER_SKIPPED=$((LEDGER_SKIPPED + 1))
      continue
    fi
    echo "error: W1-DATA-05 checksum mismatch for $name" >&2
    echo "  ledger: $status" >&2
    echo "  file:   $sum" >&2
    echo "  Refusing to re-apply a drifted migration. Restore the original file or add a new numbered forward migration." >&2
    exit 1
  fi

  if [[ "$status" == "null" ]]; then
    # Legacy self-insert / pre-checksum ledger row: adopt current digest, do not re-apply.
    echo "==> Adopt NULL checksum for $rel → $sum (skip re-apply)"
    psql_q -q -v name="$name" -v sum="$sum" <<'SQL'
UPDATE schema_migrations
SET checksum = :'sum', applied_at = NOW()
WHERE filename = :'name' AND checksum IS NULL;
SQL
    ADOPTED=$((ADOPTED + 1))
    LEDGER_SKIPPED=$((LEDGER_SKIPPED + 1))
    continue
  fi

  use_tx=1
  if [[ "$APPLY_SQL_NO_TX" == "1" ]] || file_needs_no_tx "$f"; then
    use_tx=0
    echo "==> Applying $rel (no single-transaction; CONCURRENTLY or APPLY_SQL_NO_TX=1)"
  else
    echo "==> Applying $rel (per-file transaction)"
  fi

  if [[ "$use_tx" -eq 0 ]]; then
    apply_file_with_phases "$f" "$name" "$sum" "$rel"
  else
    # Same psql session: \i the file then record checksum so --single-transaction
    # commits both or neither.
    sql_path_escaped="${f//\'/\'\'}"
    if ! psql_q --single-transaction -v name="$name" -v sum="$sum" <<SQL
\i '${sql_path_escaped}'
INSERT INTO schema_migrations (filename, checksum)
VALUES (:'name', :'sum')
ON CONFLICT (filename) DO UPDATE
SET checksum = EXCLUDED.checksum, applied_at = NOW();
SQL
    then
      echo "error: W1-DATA-17 apply failed for $rel" >&2
      echo "  If psql reported lock_not_available / canceling statement due to lock_timeout:" >&2
      echo "  wait for the blocking session to end (or schedule a maintenance window), then" >&2
      echo "  re-run this script. Ledger-safe resume: $name was not recorded in schema_migrations." >&2
      echo "  Drill: node tools/scripts/migration-lock-recovery-drill.mjs" >&2
      exit 1
    fi
  fi

  APPLIED=$((APPLIED + 1))
done

echo "==> Domain SQL apply complete (applied=$APPLIED, ledger_skipped=$LEDGER_SKIPPED, null_checksum_adopted=$ADOPTED)"

# W1-DATA-11: classify proctira_app privileges from
# db/runtime-table-privileges.json (no blanket TABLE DEFAULT PRIVILEGES).
PRIV_SYNC="$ROOT/tools/scripts/apply-runtime-table-privileges.sh"
if [[ ! -f "$PRIV_SYNC" ]]; then
  echo "error: missing privilege sync script: $PRIV_SYNC" >&2
  exit 1
fi
# Preserve migrator URL for the sync (same connection posture as numbered SQL).
if [[ -n "${APPLY_DATABASE_URL}" ]]; then
  MIGRATOR_DATABASE_URL="${MIGRATOR_DATABASE_URL:-$APPLY_DATABASE_URL}" \
    bash "$PRIV_SYNC"
else
  bash "$PRIV_SYNC"
fi

echo "Note: db/seeds/*.sql (demo/cert data) were not applied. See db/README.md."

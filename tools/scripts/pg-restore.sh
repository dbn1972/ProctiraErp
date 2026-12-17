#!/usr/bin/env bash
# G-503 / W1-OPS-04 — Restore a pg_dump custom-format backup into DATABASE_URL.
# Accepts plaintext .dump or encrypted .dump.age / .dump.gpg artifacts.
# PRC-L383: encrypted artifacts are decrypted into a pipe straight into
# pg_restore (custom format, no -j), never into a file, so a killed restore
# (SIGKILL included) leaves no decrypted child data on disk. Before the
# destructive --clean restore, one full decrypt pass (pg_restore --list,
# input drained) proves the whole artifact decrypts and is a pg_dump archive.
# Usage:
#   DATABASE_URL=postgresql://... bash tools/scripts/pg-restore.sh path/to/backup.dump[.age|.gpg]
# Env (decrypt):
#   BACKUP_AGE_IDENTITY_FILE  path to age identity (private key)
#   BACKUP_AGE_IDENTITY       age identity inline (from secret)
# Env (ownership, AIT-T08-006):
#   RESTORE_AS_ROLE       restore so every object is owned by this role (the
#                         migrator, `proctira`): pg_restore --no-owner
#                         --role=<role>, objects in schema public only,
#                         extension config-table data skipped, extensions the
#                         dump needs created first (CREATE EXTENSION IF NOT
#                         EXISTS). DATABASE_URL may be the migrator itself or a
#                         superuser/bootstrap role that is a member of it (only
#                         that one can create untrusted extensions such as
#                         postgis). Without it the legacy restore runs and the
#                         connecting role owns every object.
#   RESTORE_APPLY_GRANTS  with RESTORE_AS_ROLE, default 1: re-apply the runtime
#                         and PHI-retention table grants
#                         (apply-runtime-table-privileges.sh, BACKUP_RESTORE.md
#                         §3.5) as that role, because the restore runs --no-acl.
#                         Set 0 to skip.
# Env (erasures, AIT-T10-003):
#   ERASURE_SOURCE_DATABASE_URL  database holding the newest erasure history (the
#                         damaged database kept for forensics, or the one this
#                         restore replaces). When set, every erasure completed
#                         there is re-applied to the restored database
#                         (tools/scripts/reapply-erasures.mjs) and a failed
#                         re-apply fails the restore. Needs a repo checkout with
#                         dependencies installed (not the dr-tools image).
#   RESTORE_REAPPLY_DATABASE_URL  restored database URL for the re-apply, as the
#                         runtime role (default: DATABASE_URL).
#   RESTORE_SKIP_ERASURE_REAPPLY=1  silence the warning when no source is given
#                         (restore drills into a disposable database).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=tools/scripts/backup-crypto.sh
source "$ROOT/tools/scripts/backup-crypto.sh"

DB_URL="${DATABASE_URL:?DATABASE_URL is required}"
DUMP_FILE="${1:?Usage: pg-restore.sh <backup.dump[.age|.gpg]>}"

if [[ ! -f "$DUMP_FILE" ]]; then
  echo "ERROR: dump file not found: $DUMP_FILE" >&2
  exit 1
fi

TOC_LIST=""
cleanup() {
  if [[ -n "$TOC_LIST" ]]; then rm -f "$TOC_LIST"; fi
}
trap cleanup EXIT

ENCRYPTED=0
case "$DUMP_FILE" in
  *.age | *.gpg) ENCRYPTED=1 ;;
esac
# Run pg_restore with the artifact as input: the plaintext file directly, or
# the decrypt stream on stdin. The consumer drains the rest of the stream so
# the decryptor reads (and authenticates) the whole artifact and never dies of
# SIGPIPE when pg_restore stops early (pg_restore -l reads only the TOC).
pg_restore_artifact() {
  if [[ "$ENCRYPTED" != "1" ]]; then
    pg_restore "$@" "$DUMP_FILE"
    return
  fi
  backup_stream_plaintext "$DUMP_FILE" | {
    rc=0
    pg_restore "$@" || rc=$?
    cat >/dev/null
    exit "$rc"
  }
}
if [[ "$ENCRYPTED" == "1" ]]; then
  echo "==> verify: full decrypt of ${DUMP_FILE} into pg_restore --list (no file written)" >&2
  pg_restore_artifact --list >/dev/null \
    || { echo "ERROR: ${DUMP_FILE} does not decrypt to a readable pg_dump archive" >&2; exit 1; }
fi

# --- M438: destructive-restore guard ---------------------------------------
# pg_restore --clean DROPs objects in the target DB. Refuse to run unless the
# operator has explicitly confirmed the exact target database name, so a
# mis-set DATABASE_URL cannot wipe the wrong database.
CURRENT_DB="$(psql "$DB_URL" -At -c 'SELECT current_database();' 2>/dev/null || true)"
if [[ -z "$CURRENT_DB" ]]; then
  echo "ERROR: could not connect to target to resolve current_database()" >&2
  exit 1
fi
if [[ "${RESTORE_CONFIRM_DB:-}" != "$CURRENT_DB" ]]; then
  echo "ERROR: refusing destructive --clean restore." >&2
  echo "       Set RESTORE_CONFIRM_DB to the exact target database name to proceed." >&2
  echo "       target current_database() = '${CURRENT_DB}'" >&2
  exit 1
fi

RESTORE_AS_ROLE="${RESTORE_AS_ROLE:-}"
RESTORE_ARGS=()
if [[ -n "$RESTORE_AS_ROLE" ]]; then
  if ! [[ "$RESTORE_AS_ROLE" =~ ^[a-z_][a-z0-9_]{0,62}$ ]]; then
    echo "ERROR: RESTORE_AS_ROLE must be a plain role name (got '${RESTORE_AS_ROLE}')" >&2
    exit 1
  fi
  ROLE_OK="$(psql "$DB_URL" -At -v ON_ERROR_STOP=1 -v r="$RESTORE_AS_ROLE" <<'SQL' 2>/dev/null || true
SELECT (EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'r')
        AND pg_has_role(current_user, :'r', 'USAGE'))::text;
SQL
)"
  if [[ "$ROLE_OK" != "true" ]]; then
    echo "ERROR: role '${RESTORE_AS_ROLE}' does not exist or $(psql "$DB_URL" -At -c 'SELECT current_user') cannot SET ROLE to it" >&2
    exit 1
  fi
  # AIT-T08-006: a fresh cluster already has the bootstrap extensions (owned by
  # the superuser); `--clean` would try to DROP them and the migrator is not
  # their owner. Create what the dump needs up front, then restore only the
  # application objects (schema public) without the extension-owned rows.
  EXTENSIONS="$(pg_restore_artifact -l | awk '$4 == "EXTENSION" && $5 == "-" {print $6}')"
  for ext in $EXTENSIONS; do
    [[ "$ext" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "ERROR: unexpected extension name in dump: ${ext}" >&2; exit 1; }
    if ! psql "$DB_URL" -q -v ON_ERROR_STOP=1 -c "CREATE EXTENSION IF NOT EXISTS \"${ext}\"" >/dev/null 2>&1; then
      echo "ERROR: extension '${ext}' is missing and $(psql "$DB_URL" -At -c 'SELECT current_user') cannot create it." >&2
      echo "       Create it as the bootstrap superuser first (tools/scripts/bootstrap-db-roles.sh, BOOTSTRAP_EXTENSIONS=1)," >&2
      echo "       or connect DATABASE_URL as the bootstrap role with RESTORE_AS_ROLE=${RESTORE_AS_ROLE}." >&2
      exit 1
    fi
  done
  TOC_LIST="$(mktemp "${TMPDIR:-/tmp}/proctira-restore.XXXXXX.list")"
  EXT_CONFIG="$(psql "$DB_URL" -At -v ON_ERROR_STOP=1 -c "SELECT n.nspname || ' ' || c.relname
    FROM pg_extension e CROSS JOIN LATERAL unnest(e.extconfig) AS cfg(oid)
    JOIN pg_class c ON c.oid = cfg.oid JOIN pg_namespace n ON n.oid = c.relnamespace")"
  pg_restore_artifact -l --schema=public \
    | awk -v cfg="$EXT_CONFIG" 'BEGIN { n = split(cfg, rows, "\n"); for (i = 1; i <= n; i++) if (rows[i] != "") skip["TABLE DATA " rows[i] " "] = 1 }
        { for (k in skip) if (index($0, k)) next; print }' >"$TOC_LIST"
  RESTORE_ARGS=(--role="$RESTORE_AS_ROLE" --use-list="$TOC_LIST")
  echo "==> restore as role ${RESTORE_AS_ROLE} (schema public; extension config data skipped)"
fi

echo "==> pg_restore ← ${DUMP_FILE} (target db: ${CURRENT_DB})"
# --single-transaction + --exit-on-error: all-or-nothing restore that aborts on
# the first error instead of leaving a half-restored database.
pg_restore_artifact \
  --dbname="$DB_URL" \
  --clean \
  --if-exists \
  --no-owner \
  --no-acl \
  --single-transaction \
  --exit-on-error \
  ${RESTORE_ARGS[@]+"${RESTORE_ARGS[@]}"}

# Post-restore sanity: the DB must be queryable and have user tables.
TABLE_COUNT="$(psql "$DB_URL" -At -c \
  "SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema');" 2>/dev/null || echo 0)"
if [[ "${TABLE_COUNT:-0}" -lt 1 ]]; then
  echo "ERROR: post-restore sanity check failed — no user tables present" >&2
  exit 1
fi

if [[ -n "$RESTORE_AS_ROLE" ]]; then
  NOT_OWNED="$(psql "$DB_URL" -At -v ON_ERROR_STOP=1 -v r="$RESTORE_AS_ROLE" <<'SQL'
SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
   AND pg_get_userbyid(c.relowner) <> :'r'
   AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e');
SQL
)"
  if [[ "$NOT_OWNED" != "0" ]]; then
    echo "ERROR: ${NOT_OWNED} restored public relation(s) are not owned by ${RESTORE_AS_ROLE}" >&2
    exit 1
  fi
  echo "==> every restored public relation is owned by ${RESTORE_AS_ROLE}"
  if [[ "${RESTORE_APPLY_GRANTS:-1}" == "1" ]]; then
    # §3.5: --no-acl dropped the runtime / PHI-retention grants; re-apply them as
    # the owning role (PGOPTIONS role= works for the migrator or a member of it).
    PGOPTIONS="-c role=${RESTORE_AS_ROLE}${PGOPTIONS:+ ${PGOPTIONS}}" MIGRATOR_DATABASE_URL="$DB_URL" \
      bash "$ROOT/tools/scripts/apply-runtime-table-privileges.sh"
  fi
fi

# AIT-T10-003: a dump taken before an erasure brings the erased subject back
# (DPDP s.12(3)); re-apply the erasures completed after it before any traffic.
if [[ -n "${ERASURE_SOURCE_DATABASE_URL:-}" ]]; then
  echo "==> re-applying erasures completed in the source database"
  DATABASE_URL="${RESTORE_REAPPLY_DATABASE_URL:-$DB_URL}" \
    node "$ROOT/tools/scripts/reapply-erasures.mjs"
elif [[ "${RESTORE_SKIP_ERASURE_REAPPLY:-}" != "1" ]]; then
  echo "WARNING: ERASURE_SOURCE_DATABASE_URL is not set: erasures completed after this dump" >&2
  echo "         are not re-applied. Run tools/scripts/reapply-erasures.mjs before switching" >&2
  echo "         traffic (docs/runbooks/restore.md §3a)." >&2
fi
echo "==> Restore OK: ${DUMP_FILE} (${TABLE_COUNT} tables)"

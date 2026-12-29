// T3 lock sampler + hot-table probe (lane tooling, not product code).
//
// Sampler: one superuser session polls pg_locks x pg_stat_activity every 100 ms and
// writes every relation lock that blocks DML (ShareLock and stronger) plus every
// ungranted relation lock, as JSONL.
// Probe: one proctira_app session per hot table with app.tenant_id bound; every
// 100 ms one read (PK lookup) and one write (UPDATE ... SET col = col on one row of
// the bound tenant inside BEGIN/ROLLBACK, so row counts never change; for
// audit_log_entries, which the app may only INSERT, LOCK TABLE ... IN ROW EXCLUSIVE
// MODE, the lock an INSERT takes). Each op's wall time is written as JSONL.
//
// Env: SAMPLER_URL, APP_URL, TENANT_ID, OUT_DIR, STOP_FILE (exit when it exists).
import { createRequire } from 'node:module';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire(process.env.PG_RESOLVE_FROM);
const { Client } = require('pg');

const { SAMPLER_URL, APP_URL, TENANT_ID, OUT_DIR, STOP_FILE } = process.env;
for (const [k, v] of Object.entries({ SAMPLER_URL, APP_URL, TENANT_ID, OUT_DIR, STOP_FILE })) {
  if (!v) throw new Error(`${k} is required`);
}
mkdirSync(OUT_DIR, { recursive: true });
const locksOut = join(OUT_DIR, 'locks.jsonl');
const probeOut = join(OUT_DIR, 'probe.jsonl');
const INTERVAL_MS = 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stopped = () => existsSync(STOP_FILE);

// table -> [read SQL, write SQL, pick-row SQL]. $1 = row id.
const HOT = {
  students: ['first_name'],
  enrollments: ['status'],
  student_attendance: ['status'],
  parent_fee_invoices: ['status'],
  parent_fee_payments: ['status'],
  grade_entries: ['letter_grade'],
  staff: ['first_name'],
  institutions: ['name'],
  tenants: ['name'],
  audit_log_entries: [null],
  section_meetings: ['status'],
  sections: ['name'],
  library_loans: ['status'],
  library_items: ['title'],
};

const LOCK_SQL = `
SELECT to_char(clock_timestamp(), 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS ts,
       l.pid, a.application_name AS app, a.usename AS usr,
       c.relname AS rel, c.relkind AS kind, l.mode, l.granted,
       a.wait_event_type AS wet, a.wait_event AS we,
       to_char(a.xact_start, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS xact_start,
       left(regexp_replace(a.query, '\\s+', ' ', 'g'), 100) AS q
  FROM pg_locks l
  JOIN pg_stat_activity a ON a.pid = l.pid
  LEFT JOIN pg_class c ON c.oid = l.relation
 WHERE l.locktype = 'relation'
   AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
   AND l.pid <> pg_backend_pid()
   AND (l.mode IN ('ShareLock', 'ShareRowExclusiveLock', 'ExclusiveLock', 'AccessExclusiveLock')
        OR NOT l.granted)`;

async function sampler() {
  const c = new Client({ connectionString: SAMPLER_URL, application_name: 'prt1217-t03-sampler' });
  await c.connect();
  await c.query("SET statement_timeout = '5s'");
  while (!stopped()) {
    const t0 = Date.now();
    try {
      const { rows } = await c.query(LOCK_SQL);
      if (rows.length)
        appendFileSync(locksOut, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    } catch (e) {
      appendFileSync(
        locksOut,
        JSON.stringify({ ts: new Date().toISOString(), samplerError: String(e.message) }) + '\n',
      );
    }
    await sleep(Math.max(0, INTERVAL_MS - (Date.now() - t0)));
  }
  await c.end();
}

async function probe(table, col) {
  const c = new Client({
    connectionString: APP_URL,
    application_name: `prt1217-t03-probe-${table}`,
  });
  await c.connect();
  await c.query("SET statement_timeout = '60s'");
  await c.query("SELECT set_config('app.tenant_id', $1, false)", [TENANT_ID]);
  const idCol = table === 'tenants' ? 'id' : 'id';
  const pick = await c.query(
    table === 'tenants'
      ? 'SELECT id FROM tenants WHERE id = $1::uuid'
      : `SELECT ${idCol} AS id FROM ${table} WHERE tenant_id = $1::uuid ORDER BY ${idCol} LIMIT 1`,
    [TENANT_ID],
  );
  const rowId = pick.rows[0]?.id ?? '00000000-0000-4000-8000-000000000000';
  const readSql = `SELECT * FROM ${table} WHERE ${idCol} = $1`;
  const writeSql = col
    ? `UPDATE ${table} SET ${col} = ${col} WHERE ${idCol} = $1`
    : `LOCK TABLE ${table} IN ROW EXCLUSIVE MODE`;
  appendFileSync(
    probeOut,
    JSON.stringify({ ts: new Date().toISOString(), table, start: true, rowFound: !!pick.rows[0] }) +
      '\n',
  );
  while (!stopped()) {
    const loop0 = Date.now();
    for (const op of ['read', 'write']) {
      const started = new Date();
      const h0 = process.hrtime.bigint();
      let err = null;
      try {
        if (op === 'read') {
          await c.query(readSql, [rowId]);
        } else {
          await c.query('BEGIN');
          await c.query(writeSql, col ? [rowId] : []);
          await c.query('ROLLBACK');
        }
      } catch (e) {
        err = String(e.message);
        try {
          await c.query('ROLLBACK');
        } catch {
          /* connection-level error is recorded above */
        }
      }
      const ms = Number(process.hrtime.bigint() - h0) / 1e6;
      appendFileSync(
        probeOut,
        JSON.stringify({
          ts: started.toISOString(),
          table,
          op,
          ms: Math.round(ms * 10) / 10,
          err,
        }) + '\n',
      );
    }
    await sleep(Math.max(0, INTERVAL_MS - (Date.now() - loop0)));
  }
  await c.end();
}

await Promise.all([sampler(), ...Object.entries(HOT).map(([t, [col]]) => probe(t, col))]);

/**
 * Backup -> disaster -> restore drill with measured RTO and RPO, using the
 * shipped scripts and the documented procedure:
 *
 * 1. Backup role per docs/BACKUP_RESTORE.md §3.5 (BYPASSRLS + pg_read_all_data).
 * 2. Marked writes, then a tenant snapshot, then tools/scripts/pg-backup.sh
 *    (BACKUP_ALLOW_PLAINTEXT=1: synthetic data in a mode-700 state dir).
 * 3. More marked writes after the backup (the writes a daily dump loses).
 * 4. Disaster: the Postgres container and its volume are destroyed (compose
 *    `down -v postgres` on this throwaway project only).
 * 5. Fresh Postgres of the same project (init scripts recreate the roles),
 *    tools/scripts/pg-restore.sh as the bootstrap superuser (the only role
 *    that may write FORCE-RLS tables into an empty cluster), then the §3.5
 *    post-restore step tools/scripts/apply-runtime-table-privileges.sh as the
 *    migrator.
 * 6. Recovery: every gateway /health/ready 200 and a marked write accepted on
 *    each; if they do not recover on their own within the budget they are
 *    restarted ("restore + redeploy", §2.1) and that is reported.
 * 7. Verification: snapshot parity for tenant S (non-volatile tables), every
 *    pre-backup marker present, migrator can still run the schema path.
 *
 * RTO = loss -> service recovered; RPO = newest ack before the loss - newest
 * ack the restored database holds (rto.ts), next to the documented targets.
 * Runs inside resilience.aitest.ts (last: it is destructive) and as an
 * operator script: `node --import tsx backup-restore.ts` with
 * AITEST_STACK_STATE / AITEST_OUT_DIR of a kept stack.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import pg from 'pg';

import {
  composeExec,
  diffSnapshots,
  loadStackContext,
  ResultsRecorder,
  run,
  snapshotTenant,
  stackDbUrls,
  startService,
  stopService,
  TENANTS,
  waitForPostgres,
  type StackState,
} from '../../foundation/index.js';

import { waitContainerHealthy } from './faults.js';
import { isAck, statusHistogram, type LedgerEntry } from './ledger.js';
import { defaultWriteKinds, KeycloakTokens, LoadGenerator, type WriteKind } from './load.js';
import {
  ASSERTED_TARGET,
  compareToTargets,
  formatDuration,
  measureRecovery,
  renderTargetsTable,
  type RecoveryMeasure,
  type RestoreTimeline,
} from './rto.js';
import { deadServices } from './run-drill.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface RestoreEnv {
  s: StackState;
  tenantId: string;
  tokens: KeycloakTokens;
  kinds: WriteKind[];
  recorder: ResultsRecorder;
  runId: string;
  outDir: string;
  log(line: string): void;
  /** Writes before / after the backup (ms of load each). */
  preBackupLoadMs?: number;
  postBackupLoadMs?: number;
  /** Budget for the gateways to recover on their own before they are restarted. */
  selfRecoveryBudgetMs?: number;
}

export interface RestoreReport {
  timeline?: RestoreTimeline;
  measure?: RecoveryMeasure;
  steps: Array<{ step: string; ok: boolean; ms: number; detail: string }>;
  dumpBytes?: number;
  gatewaysRestarted: boolean;
  preBackupMarkers: { written: number; restored: number };
  postBackupMarkers: { written: number; restored: number };
  snapshotDiff: string[];
  notes: string[];
}

export const RESTORE_CASES = [
  'restore:backup-role',
  'restore:backup-script',
  'restore:destroy',
  'restore:restore-as-migrator',
  'restore:restore-script',
  'restore:privileges-step',
  'restore:snapshot-parity',
  'restore:pre-backup-markers',
  'restore:service-self-recovery',
  'restore:runtime-write',
  'restore:migrator-can-migrate',
  'restore:rto-within-target',
  'restore:rpo-within-target',
] as const;

function parentEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of [
    'DATABASE_URL',
    'MIGRATOR_DATABASE_URL',
    'PGHOST',
    'PGPORT',
    'PGUSER',
    'PGPASSWORD',
    'PGDATABASE',
    'PGOPTIONS',
    'APPLY_SEEDS',
    'APPLY_STRICT_FKS',
  ])
    delete env[k];
  return env;
}

async function script(
  env: RestoreEnv,
  label: string,
  args: string[],
  vars: Record<string, string>,
): Promise<{ ok: boolean; ms: number; tail: string }> {
  const logFile = join(env.outDir, 'restore-logs', `${label}.log`);
  mkdirSync(join(env.outDir, 'restore-logs'), { recursive: true, mode: 0o700 });
  const started = Date.now();
  const r = await run(args[0]!, args.slice(1), {
    cwd: env.s.repoRoot,
    env: { ...parentEnv(), ...vars },
    logFile,
    timeoutMs: 30 * 60_000,
  });
  const { readFileSync } = await import('node:fs');
  const tail = existsSync(logFile)
    ? readFileSync(logFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .slice(-4)
        .join(' | ')
        // Never echo a connection string with credentials.
        .replace(/(\w+:\/\/)[^@\s/]+@/g, '$1***@')
    : '';
  return {
    ok: r.code === 0,
    ms: Date.now() - started,
    tail: `exit ${r.code}: ${tail.slice(0, 400)}`,
  };
}

async function markerAcks(
  env: RestoreEnv,
  entries: readonly LedgerEntry[],
): Promise<Map<string, number>> {
  const rows = new Map<string, number>();
  const c = new pg.Client({ connectionString: stackDbUrls(env.s).bootstrap });
  await c.connect();
  try {
    for (const k of new Map(env.kinds.map((x) => [`${x.table}.${x.column}`, x])).values()) {
      const r = await c.query<{ m: string; n: string }>(
        `SELECT ${k.column} AS m, count(*)::text AS n FROM ${k.table} WHERE tenant_id = $1 AND ${k.column} LIKE $2 GROUP BY 1`,
        [env.tenantId, `aitest-t08-${env.runId}-%`],
      );
      for (const x of r.rows) rows.set(x.m, (rows.get(x.m) ?? 0) + Number(x.n));
    }
  } finally {
    await c.end();
  }
  void entries;
  return rows;
}

async function gatewaysRecovered(
  env: RestoreEnv,
  load: LoadGenerator,
): Promise<{ ready: boolean; write: boolean; last: string }> {
  for (const u of env.s.urls.gateways) {
    try {
      const r = await fetch(`${u}/health/ready`, { signal: AbortSignal.timeout(5_000) });
      const t = await r.text();
      if (!r.ok)
        return { ready: false, write: false, last: `ready ${r.status} ${t.slice(0, 120)}` };
    } catch (err) {
      return { ready: false, write: false, last: String(err).slice(0, 120) };
    }
  }
  for (let g = 0; g < env.s.urls.gateways.length; g++) {
    const e = await load.write(g, load.marker(), 'recovery');
    if (!isAck(e))
      return {
        ready: true,
        write: false,
        last: `write ${e.status || (e.error ?? 'error')} ${(e.bodySnippet ?? '').slice(0, 200)}`,
      };
  }
  return { ready: true, write: true, last: 'ok' };
}

/** Destroys the Postgres container and its named volume (this project only). */
async function destroyPostgres(s: StackState): Promise<{ ok: boolean; detail: string }> {
  const r = await composeExec(s, ['down', '-v', '--timeout', '5', 'postgres']);
  const vols = await run('docker', [
    'volume',
    'ls',
    '-q',
    '--filter',
    `label=com.docker.compose.project=${s.project}`,
    '--filter',
    'label=com.docker.compose.volume=postgres-data',
  ]);
  const left = vols.stdout.split('\n').filter(Boolean);
  return {
    ok: r.code === 0 && left.length === 0,
    detail: `compose down -v postgres exit ${r.code}; postgres-data volumes left: ${left.length}`,
  };
}

export async function runBackupRestoreDrill(env: RestoreEnv): Promise<RestoreReport> {
  const rec = env.recorder;
  const report: RestoreReport = {
    steps: [],
    gatewaysRestarted: false,
    preBackupMarkers: { written: 0, restored: 0 },
    postBackupMarkers: { written: 0, restored: 0 },
    snapshotDiff: [],
    notes: [
      `Dataset: synthetic seed (tenants S, A, REG, ...); RTO on a small database is a lower bound, not a production RTO. Rerun the operator script on a production-sized copy.`,
    ],
  };
  const step = (name: string, ok: boolean, ms: number, detail: string) => {
    report.steps.push({ step: name, ok, ms, detail });
    env.log(`restore ${name}: ${ok ? 'ok' : 'FAILED'} (${formatDuration(ms)}) ${detail}`);
  };
  const urls = stackDbUrls(env.s);
  const dumpDir = join(env.s.projectDir, 'backups');
  mkdirSync(dumpDir, { recursive: true, mode: 0o700 });
  const dump = join(dumpDir, `proctira-t08-${env.runId}.dump`);
  const recorded = new Set<string>();
  const record = (
    id: (typeof RESTORE_CASES)[number],
    ok: boolean | 'skip',
    meta: { detail?: string; reason?: string },
  ) => {
    recorded.add(id);
    rec.record(id, ok, meta);
  };
  const skipRest = (why: string) => {
    for (const id of RESTORE_CASES) if (!recorded.has(id)) rec.record(id, 'skip', { reason: why });
  };

  // 1. Backup role (§3.5).
  const backupPassword = randomBytes(18).toString('base64url');
  let t = Date.now();
  try {
    const c = new pg.Client({ connectionString: urls.bootstrap });
    await c.connect();
    try {
      await c.query(`DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'proctira_backup') THEN
            CREATE ROLE proctira_backup LOGIN BYPASSRLS;
          END IF; END $$`);
      await c.query(`ALTER ROLE proctira_backup WITH LOGIN BYPASSRLS PASSWORD '${backupPassword}'`);
      await c.query('GRANT pg_read_all_data TO proctira_backup');
    } finally {
      await c.end();
    }
    step('backup-role', true, Date.now() - t, 'proctira_backup LOGIN BYPASSRLS + pg_read_all_data');
    record('restore:backup-role', true, {
      detail: 'backup role created per BACKUP_RESTORE.md §3.5',
    });
  } catch (err) {
    step('backup-role', false, Date.now() - t, String(err));
    record('restore:backup-role', false, { detail: String(err) });
    skipRest('backup role could not be created');
    return report;
  }
  const backupUrl = urls.bootstrap.replace(
    /^postgresql:\/\/[^@]+@/,
    `postgresql://proctira_backup:${encodeURIComponent(backupPassword)}@`,
  );

  // 2. Writes, snapshot, backup.
  const users = [...new Set(env.kinds.map((k) => k.user))];
  await env.tokens.refreshAll(users);
  const load = new LoadGenerator({
    gatewayUrls: env.s.urls.gateways,
    tokens: env.tokens,
    tenantId: env.tenantId,
    kinds: env.kinds,
    runId: env.runId,
  });
  load.phase = 'pre';
  load.start();
  await sleep(env.preBackupLoadMs ?? 15_000);
  await load.stop();
  const preBackup = load.entries.filter(isAck).map((e) => e.marker);
  report.preBackupMarkers.written = preBackup.length;
  await sleep(2_000);
  const snapBefore = await snapshotTenant(env.s, env.tenantId);
  const backupStartedAt = Date.now();
  const b = await script(env, 'pg-backup', ['bash', 'tools/scripts/pg-backup.sh', dump], {
    DATABASE_URL: backupUrl,
    BACKUP_ALLOW_PLAINTEXT: '1',
    BACKUP_DIR: dumpDir,
  });
  const backupFinishedAt = Date.now();
  report.dumpBytes = existsSync(dump) ? statSync(dump).size : 0;
  step('pg-backup.sh', b.ok, b.ms, `${report.dumpBytes} bytes; ${b.tail}`);
  record('restore:backup-script', b.ok && (report.dumpBytes ?? 0) > 1024, {
    detail: `pg-backup.sh as proctira_backup -> ${b.ok ? 'ok' : 'failed'}, dump ${report.dumpBytes} bytes in ${formatDuration(b.ms)}`,
  });
  if (!b.ok) {
    skipRest('backup failed');
    return report;
  }

  // 3. Writes the dump does not hold.
  load.phase = 'fault';
  const postFrom = load.entries.length;
  await env.tokens.refreshAll(users);
  load.start();
  await sleep(env.postBackupLoadMs ?? 20_000);
  await load.stop();
  const postEntries = load.entries.slice(postFrom).filter(isAck);
  report.postBackupMarkers.written = postEntries.length;
  const lastAckBeforeLossAt = Math.max(
    backupFinishedAt,
    ...load.entries.filter(isAck).map((e) => e.startedAt + e.ms),
  );

  // 4. Disaster.
  const lossAt = Date.now();
  t = lossAt;
  const destroyed = await destroyPostgres(env.s);
  step('destroy postgres + volume', destroyed.ok, Date.now() - t, destroyed.detail);
  record('restore:destroy', destroyed.ok, { detail: destroyed.detail });
  if (!destroyed.ok) {
    skipRest('could not destroy the Postgres volume');
    return report;
  }

  // 5. Fresh Postgres, restore, post-restore privileges step.
  t = Date.now();
  const up = await composeExec(env.s, ['up', '-d', '--wait', '--wait-timeout', '180', 'postgres']);
  await waitContainerHealthy(env.s, 'postgres', 180_000).catch(() => undefined);
  await waitForPostgres(env.s, 180_000);
  step('fresh postgres', up.code === 0, Date.now() - t, `compose up postgres exit ${up.code}`);
  // AIT-T08-006 (#842): docs/BACKUP_RESTORE.md §6 and docs/runbooks/restore.md
  // restore as the migrator with RESTORE_AS_ROLE=<migrator>, connecting as the
  // bootstrap role (a member of every role; it can create the dump's
  // extensions), so every restored object is owned by the migrator and the
  // runtime grants are re-applied. pg-restore.sh is all-or-nothing
  // (--single-transaction), so a refused attempt leaves the database empty and
  // the drill falls back to the legacy superuser restore.
  const migratorRole = decodeURIComponent(new URL(urls.migrator).username);
  const rm = await script(
    env,
    'pg-restore-migrator',
    ['bash', 'tools/scripts/pg-restore.sh', dump],
    {
      DATABASE_URL: urls.bootstrap,
      RESTORE_AS_ROLE: migratorRole,
      RESTORE_CONFIRM_DB: 'proctira',
    },
  );
  step(`pg-restore.sh RESTORE_AS_ROLE=${migratorRole} (§6 runbook)`, rm.ok, rm.ms, rm.tail);
  record('restore:restore-as-migrator', rm.ok, {
    detail: `pg-restore.sh with RESTORE_AS_ROLE=${migratorRole} (docs/BACKUP_RESTORE.md §6, docs/runbooks/restore.md) -> ${rm.tail}`,
  });
  let r = rm;
  if (!rm.ok) {
    r = await script(env, 'pg-restore', ['bash', 'tools/scripts/pg-restore.sh', dump], {
      DATABASE_URL: urls.bootstrap,
      RESTORE_CONFIRM_DB: 'proctira',
    });
    step('pg-restore.sh as the bootstrap superuser (fallback)', r.ok, r.ms, r.tail);
    if (r.ok)
      report.notes.push(
        'Restored as the bootstrap superuser after the migrator was refused; with --no-owner every restored object is then owned by the superuser.',
      );
  }
  record('restore:restore-script', r.ok, {
    detail: `pg-restore.sh (${rm.ok ? 'migrator' : 'bootstrap superuser fallback'}) -> ${r.tail}`,
  });
  if (!r.ok) {
    skipRest('pg-restore.sh failed');
    return report;
  }
  const p = await script(
    env,
    'privileges-migrator',
    ['bash', 'tools/scripts/apply-runtime-table-privileges.sh'],
    {
      MIGRATOR_DATABASE_URL: urls.migrator,
    },
  );
  step('apply-runtime-table-privileges.sh (migrator, §3.5)', p.ok, p.ms, p.tail);
  record('restore:privileges-step', p.ok, {
    detail: `documented post-restore step apply-runtime-table-privileges.sh as the migrator -> ${p.tail}`,
  });
  if (!p.ok) {
    const p2 = await script(
      env,
      'privileges-bootstrap',
      ['bash', 'tools/scripts/apply-runtime-table-privileges.sh'],
      {
        MIGRATOR_DATABASE_URL: urls.bootstrap,
      },
    );
    step(
      'apply-runtime-table-privileges.sh (bootstrap superuser, workaround)',
      p2.ok,
      p2.ms,
      p2.tail,
    );
    report.notes.push(
      `Post-restore privileges step failed as the migrator; rerun as the bootstrap superuser: ${p2.ok ? 'ok' : 'failed'}.`,
    );
  }
  const restoredAt = Date.now();

  // 7a. Parity before any new write reaches the restored database.
  const snapAfter = await snapshotTenant(env.s, env.tenantId);
  const diff = diffSnapshots(snapBefore, snapAfter);
  report.snapshotDiff = diff.map((x) => `${x.table} ${x.before.count}->${x.after.count}`);
  record('restore:snapshot-parity', diff.length === 0, {
    detail: `${Object.keys(snapBefore.tables).length} non-volatile tenant tables of S compared; ${diff.length} differ${diff.length ? `: ${report.snapshotDiff.slice(0, 6).join(', ')}` : ''}`,
  });
  const rows = await markerAcks(env, load.entries);
  report.preBackupMarkers.restored = preBackup.filter((m) => (rows.get(m) ?? 0) > 0).length;
  report.postBackupMarkers.restored = postEntries.filter(
    (e) => (rows.get(e.marker) ?? 0) > 0,
  ).length;
  record(
    'restore:pre-backup-markers',
    report.preBackupMarkers.restored === report.preBackupMarkers.written,
    {
      detail: `${report.preBackupMarkers.restored}/${report.preBackupMarkers.written} writes acknowledged before the backup are back; ${report.postBackupMarkers.restored}/${report.postBackupMarkers.written} written after it (expected 0: the RPO window)`,
    },
  );
  const restoredAcks = load.entries
    .filter((e) => isAck(e) && (rows.get(e.marker) ?? 0) > 0)
    .map((e) => e.startedAt + e.ms);
  const newestRestoredAckAt = restoredAcks.length ? Math.max(...restoredAcks) : null;

  // 6. Service recovery.
  load.phase = 'recovery';
  await env.tokens.refreshAll(users);
  const selfBudget = env.selfRecoveryBudgetMs ?? 120_000;
  let last = { ready: false, write: false, last: '' };
  const deadline = Date.now() + selfBudget;
  while (Date.now() < deadline) {
    last = await gatewaysRecovered(env, load);
    if (last.ready && last.write) break;
    await sleep(2_000);
  }
  const selfRecovered = last.ready && last.write;
  const crashed = deadServices(env.s);
  if (crashed.length)
    report.notes.push(`Processes that exited while the database was gone: ${crashed.join(', ')}.`);
  record('restore:service-self-recovery', selfRecovered, {
    detail: selfRecovered
      ? `gateways ready and writing ${formatDuration(Date.now() - restoredAt)} after the restore, no restart`
      : `gateways not serving ${formatDuration(selfBudget)} after the restore without a restart (last: ${last.last}${crashed.length ? `; exited: ${crashed.join(', ')}` : ''})`,
  });
  if (!selfRecovered) {
    report.gatewaysRestarted = true;
    for (const svc of ['gateway', 'gateway2'] as const) {
      if (!env.s.services[svc]) continue;
      await stopService(env.s, svc, 'SIGTERM');
      await startService(env.s, svc);
    }
    const d2 = Date.now() + 300_000;
    while (Date.now() < d2) {
      last = await gatewaysRecovered(env, load);
      if (last.ready && last.write) break;
      await sleep(2_000);
    }
  }
  const serviceRecoveredAt = Date.now();
  const recovered = last.ready && last.write;
  record('restore:runtime-write', recovered, {
    detail: recovered
      ? `marked write accepted on every gateway${report.gatewaysRestarted ? ' after a gateway restart' : ''}`
      : `no write accepted after the restore${report.gatewaysRestarted ? ' and a gateway restart' : ''} (last: ${last.last})`,
  });
  const recoveryWrites = load.entries.filter((e) => e.phase === 'recovery');
  report.notes.push(`Recovery-phase writes: ${statusHistogram(recoveryWrites)}.`);

  // 7b. Next release's schema path still works for the migrator.
  const m1 = await script(
    env,
    'migrate-deploy',
    ['pnpm', '--filter', '@proctira/database', 'run', 'prisma:migrate:deploy'],
    {
      DATABASE_URL: urls.migrator,
    },
  );
  const m2 = await script(env, 'apply-sql', ['bash', 'tools/scripts/apply-sql.sh'], {
    MIGRATOR_DATABASE_URL: urls.migrator,
    DATABASE_URL: urls.runtime,
  });
  step(
    'migrator schema path (prisma migrate deploy + apply-sql.sh)',
    m1.ok && m2.ok,
    m1.ms + m2.ms,
    `${m1.tail} || ${m2.tail}`,
  );
  record('restore:migrator-can-migrate', m1.ok && m2.ok, {
    detail: `prisma migrate deploy -> ${m1.ok ? 'ok' : m1.tail}; apply-sql.sh -> ${m2.ok ? 'ok' : m2.tail}`,
  });

  // RTO / RPO.
  if (recovered) {
    report.timeline = {
      backupStartedAt,
      backupFinishedAt,
      lastAckBeforeLossAt,
      lossAt,
      restoredAt,
      serviceRecoveredAt,
      newestRestoredAckAt,
    };
    report.measure = measureRecovery(report.timeline);
    const cmp = compareToTargets(report.measure)[0]!;
    record('restore:rto-within-target', cmp.rto.met === true, {
      detail: `RTO ${formatDuration(report.measure.rtoMs)} vs target ${formatDuration(ASSERTED_TARGET.rtoMs)} (${ASSERTED_TARGET.source})`,
    });
    record('restore:rpo-within-target', cmp.rpo.met === true, {
      detail: `RPO ${formatDuration(report.measure.rpoMs)} vs target ${formatDuration(ASSERTED_TARGET.rpoMs)} (${ASSERTED_TARGET.source}); with the documented daily dump the worst case is the full 24 h backup interval`,
    });
  }
  skipRest('service did not recover after the restore');
  writeRestoreReport(env.outDir, report);
  return report;
}

export function renderRestoreMd(r: RestoreReport): string {
  const lines = ['# t08 backup and restore drill', ''];
  if (r.measure) {
    lines.push(
      `Measured: RTO ${formatDuration(r.measure.rtoMs)} (loss -> every gateway ready and writing), restore step ${formatDuration(r.measure.restoreMs)}, backup ${formatDuration(r.measure.backupMs)}, RPO ${formatDuration(r.measure.rpoMs)} (acknowledged writes lost).`,
      '',
      renderTargetsTable(r.measure),
      '',
    );
  } else lines.push('No RTO/RPO measured: the service did not recover.', '');
  lines.push('| Step | OK | Time | Detail |', '|---|---|---|---|');
  for (const s of r.steps)
    lines.push(
      `| ${s.step} | ${s.ok ? 'yes' : 'no'} | ${formatDuration(s.ms)} | ${s.detail.replace(/\|/g, '\\|')} |`,
    );
  lines.push(
    '',
    `Markers: before backup ${r.preBackupMarkers.restored}/${r.preBackupMarkers.written} restored; after backup ${r.postBackupMarkers.restored}/${r.postBackupMarkers.written} restored. Dump ${r.dumpBytes ?? 0} bytes. Gateways restarted: ${r.gatewaysRestarted ? 'yes' : 'no'}. Snapshot differences: ${r.snapshotDiff.length ? r.snapshotDiff.join(', ') : 'none'}.`,
    '',
    ...r.notes.map((n) => `- ${n}`),
    '',
  );
  return lines.join('\n');
}

export function writeRestoreReport(outDir: string, r: RestoreReport): void {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'rto-rpo.json'), `${JSON.stringify(r, null, 2)}\n`);
  writeFileSync(join(outDir, 'rto-rpo.md'), renderRestoreMd(r));
}

/** Operator entry: drill a kept stack (AITEST_STACK_STATE, AITEST_OUT_DIR). */
async function main(): Promise<void> {
  const ctx = loadStackContext();
  if (!ctx.state.keycloak)
    throw new Error('the drill uses Keycloak users: start the stack with the t08 suite options');
  const recorder = new ResultsRecorder(join(ctx.outDir, 'restore-only'), 't08-resilience-recovery');
  const students = ctx.fixtures.ids['students']?.S ?? [];
  const report = await runBackupRestoreDrill({
    s: ctx.state,
    tenantId: TENANTS.S.id,
    tokens: new KeycloakTokens(ctx.state),
    kinds: defaultWriteKinds(students),
    recorder,
    runId: `op${Date.now().toString(36)}`,
    outDir: ctx.outDir,
    log: (l) => process.stderr.write(`[t08] ${l}\n`),
  });
  recorder.write();
  process.stdout.write(renderRestoreMd(report));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err: unknown) => {
    process.stderr.write(`${String(err)}\n`);
    process.exit(1);
  });
}

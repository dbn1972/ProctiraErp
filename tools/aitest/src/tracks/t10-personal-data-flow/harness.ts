/**
 * t10 personal-data flow harness: phases shared by the suite entry
 * (personal-data-flow.aitest.ts). Every phase records cases into one
 * ResultsRecorder and adds finding drafts; findings are written at the end
 * in a stable order (severity, then key) so their ids stay the same between
 * runs and pending-fixes.json keeps pointing at the right finding.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  csvCell,
  withPg,
  type Finding,
  type FindingsWriter,
  type ResultsRecorder,
  type StackContext,
} from '../../foundation/index.js';

import { buildCanaries, findCanaries, newRunId, type Canary, type FieldClass } from './canary.js';
import {
  buildInventory,
  collectColumns,
  diffInventory,
  readInventory,
  readOverrides,
  type FieldInventory,
} from './inventory/build-field-inventory.js';
import {
  consentConsumers,
  consentWithdrawal,
  eraseSubject,
  heldCounselling,
  legalHoldChecks,
  placeSubjectHold,
  retentionDryRun,
  retentionEnforcers,
  RETENTION_CLASSES,
  type ErasureOutcome,
} from './lifecycle.js';
import { RULES, ruleKindFor } from './rules.js';
import { seedCanaries, staffPrincipal, type SeedResult } from './seed.js';
import {
  EXPORT_ROUTE,
  exposureMatrix,
  routeFieldCases,
  walkApi,
  type ApiWalkResult,
} from './sinks/api.js';
import { restoreReappliesErasure, runBackupSink } from './sinks/backup.js';
import {
  bindTopicExchanges,
  drainRabbitTap,
  scanKafka,
  scanMinio,
  startRabbitTap,
} from './sinks/bus.js';
import { scanDatabase, type DbHit, type DbSink } from './sinks/db.js';
import { exportAuditChecks, runReportExports, type ReportExport } from './sinks/exports.js';
import { logContext, scanServiceLogs } from './sinks/logs.js';

type Severity = Finding['severity'];
type Category = Finding['category'];

interface FindingDraft {
  key: string;
  severity: Severity;
  category: Category;
  module: string;
  title: string;
  evidence: string;
  expected: string;
  actual: string;
  prc_match: string;
  cases: string[];
}

export interface T10Harness {
  ctx: StackContext;
  recorder: ResultsRecorder;
  findings: FindingsWriter;
  run: string;
  canaries: Canary[];
  seed?: SeedResult;
  walk?: ApiWalkResult;
  drafts: Map<string, FindingDraft>;
  sinkSummary: Record<string, unknown>;
  rabbitBound: string[];
  phiEnvelope: boolean;
}

const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

export function createHarness(
  ctx: StackContext,
  recorder: ResultsRecorder,
  findings: FindingsWriter,
): T10Harness {
  const run = process.env['AITEST_T10_RUN'] ?? newRunId();
  const gwEnv = ctx.state.options.serviceEnv?.['gateway'] ?? {};
  return {
    ctx,
    recorder,
    findings,
    run,
    canaries: buildCanaries(run),
    drafts: new Map(),
    sinkSummary: {},
    rabbitBound: [],
    phiEnvelope: Boolean(gwEnv['PHI_ENVELOPE_PROVIDER'] || gwEnv['PHI_ENCRYPTION_KEY']),
  };
}

/** Records a case and, when it fails, attaches it to a finding draft. */
function check(
  h: T10Harness,
  caseId: string,
  ok: boolean | 'skip',
  detail: string,
  draft?: Omit<FindingDraft, 'cases'>,
): void {
  if (ok === 'skip') {
    h.recorder.record(caseId, 'skip', { reason: detail });
    return;
  }
  h.recorder.record(caseId, ok, { detail: detail.slice(0, 600) });
  if (!ok && draft) {
    const d = h.drafts.get(draft.key) ?? { ...draft, cases: [] };
    d.cases.push(caseId);
    h.drafts.set(draft.key, d);
  }
}

const classesOf = (h: T10Harness, fields: readonly string[]): Set<FieldClass> =>
  new Set(h.canaries.filter((c) => fields.includes(c.field)).flatMap((c) => [...c.classes]));

const moduleOfRoute = (routeKey: string): string =>
  routeKey.replace(/^GET \/api\/v1\//, '').split('/')[0] ?? 'api';

// ─── Phase 0: inventory drift ────────────────────────────────────────────────

export async function inventoryPhase(h: T10Harness): Promise<FieldInventory> {
  const columns = await withPg(h.ctx.db.bootstrapUrl(), (c) => collectColumns(c));
  const fresh = buildInventory(columns, h.ctx.state.repoRoot, readOverrides());
  mkdirSync(h.ctx.outDir, { recursive: true });
  writeFileSync(join(h.ctx.outDir, 'field-inventory.json'), `${JSON.stringify(fresh, null, 2)}\n`);
  const diff = diffInventory(readInventory(), fresh);
  const drift = [...diff.added, ...diff.removed, ...diff.reclassified];
  check(
    h,
    'pii:inventory:drift',
    drift.length === 0,
    drift.length
      ? `added ${diff.added.join(' ')} removed ${diff.removed.join(' ')} reclassified ${diff.reclassified.join(' ')}`
      : `${fresh.entries.length} tagged columns match the committed inventory`,
    {
      key: 'inventory:drift',
      severity: 'low',
      category: 'other',
      module: 'aitest-t10',
      title: 'Field inventory is out of date with the migrated schema',
      evidence: `diff of committed field-inventory.json vs live information_schema: ${drift.slice(0, 20).join(' ')}`,
      expected:
        'committed inventory equals the schema (regenerate with build-field-inventory.ts and review tags)',
      actual: `${drift.length} column(s) differ`,
      prc_match: '',
    },
  );
  h.recorder.coverage('schema columns tagged', fresh.entries.length, fresh.counts['columns'] ?? 0);
  return fresh;
}

// ─── Phase 1: seed ──────────────────────────────────────────────────────────

export async function seedPhase(h: T10Harness): Promise<void> {
  try {
    h.rabbitBound = await startRabbitTap(h.ctx);
    check(
      h,
      'bus:rabbitmq-tap-bound',
      h.rabbitBound.length > 0,
      `bound to ${h.rabbitBound.join(', ')}`,
    );
  } catch (err) {
    check(h, 'bus:rabbitmq-tap-bound', false, err instanceof Error ? err.message : String(err));
  }
  h.seed = await seedCanaries(h.ctx, h.run, h.canaries, h.recorder);
  h.recorder.coverage('canary fields planted', h.seed.planted.size, h.canaries.length);
}

// ─── Phase 2: API responses per role ────────────────────────────────────────

export async function apiPhase(h: T10Harness): Promise<void> {
  const seed = h.seed;
  if (!seed?.studentId) {
    check(h, 'pii:api:walk', 'skip', 'canary student was not seeded');
    return;
  }
  h.walk = await walkApi(h.ctx, seed);
  const walk = h.walk;
  const total = walk.probes.length + walk.skippedUnresolved.length;
  h.recorder.coverage('GET routes walked (params resolved)', walk.probes.length, total);
  h.recorder.coverage(
    'GET routes returning a canary to some principal',
    new Set(walk.observations.filter((o) => o.fields.length).map((o) => o.routeKey)).size,
    walk.probes.length,
  );
  h.recorder.coverage('walk principals', walk.principals.length, walk.principals.length);
  check(
    h,
    'pii:api-control:admin-reads-canary-student',
    walk.observations.some(
      (o) =>
        o.principal === 'admin' &&
        o.routeKey === 'GET /api/v1/students/:id' &&
        o.fields.includes('student.lastName'),
    ),
    'harness sanity: admin receives the planted student name on GET /students/:id',
  );
  for (const c of routeFieldCases(walk)) {
    const rule = RULES[c.ruleKind as keyof typeof RULES];
    const portalOnly = c.violators.every((p) =>
      /^(guardian|parent|student|applicant)(@|$)/.test(p),
    );
    const health = c.ruleKind === 'health' || c.ruleKind === 'counselling-notes';
    const severity: Severity =
      health && portalOnly && c.violators.some((p) => !p.endsWith('@linked'))
        ? 'critical'
        : health || c.ruleKind === 'student-national-id'
          ? 'high'
          : c.ruleKind === 'staff-identity'
            ? 'medium'
            : 'high';
    check(
      h,
      c.caseId,
      c.violators.length === 0,
      `received by ${c.receivedBy.join(',')}; denied by rule: ${c.violators.join(',') || '-'}`,
      {
        key: `api:${c.ruleKind}:${c.routeKey}`,
        severity,
        category: 'privacy',
        module: moduleOfRoute(c.routeKey),
        title: `${c.routeKey} returns ${c.ruleKind.replace(/-/g, ' ')} data to roles the code rule denies`,
        evidence: `t10 API walk, canary fields planted through the API; rule: ${rule.source}`,
        expected: `only roles allowed by ${rule.kind} receive the value (masked or omitted otherwise)`,
        actual: `received by denied principals: ${c.violators.join(', ')}`,
        prc_match: '',
      },
    );
  }
  const matrix = exposureMatrix(walk);
  const csv = [
    'principal,field,rule,allowed,routes_count,routes',
    ...matrix.map((m) =>
      [
        m.principal,
        m.field,
        ruleKindFor(m.field),
        String(m.allowed),
        String(m.routes.length),
        m.routes.join(' '),
      ]
        .map(csvCell)
        .join(','),
    ),
  ].join('\n');
  writeFileSync(join(h.ctx.outDir, 'exposure-matrix.csv'), `${csv}\n`);
  h.sinkSummary['api'] = {
    probes: walk.probes.length,
    unresolved: walk.skippedUnresolved,
    requests: walk.observations.length,
    transportErrors: walk.errors,
  };
}

// ─── Phase 3: exports ───────────────────────────────────────────────────────

export async function exportsPhase(h: T10Harness): Promise<void> {
  const seed = h.seed;
  if (!seed?.studentId || !h.walk) {
    check(h, 'pii:export:reports', 'skip', 'no canary student / API walk');
    return;
  }
  const reports: ReportExport[] = await runReportExports(
    h.ctx,
    seed,
    h.walk.principals,
    h.recorder,
  );
  const byKey = new Map<string, ReportExport[]>();
  for (const r of reports) {
    const list = byKey.get(r.reportKey) ?? [];
    list.push(r);
    byKey.set(r.reportKey, list);
  }
  for (const [reportKey, list] of byKey) {
    const adminRuns = list.filter((r) => r.principal === 'admin');
    const generated = adminRuns.filter((r) => r.status >= 200 && r.status < 300);
    check(
      h,
      `pii:export:report:${reportKey}:generates`,
      generated.length > 0,
      adminRuns.map((r) => `${r.format}:${r.status}${r.detail ? ` ${r.detail}` : ''}`).join('; '),
      {
        key: `export:generate:${reportKey}`,
        severity: 'low',
        category: 'other',
        module: 'report',
        title: `Report catalogue export ${reportKey} cannot be generated`,
        evidence:
          'POST /api/v1/reports/generate as admin on the t10 stack (REPORT_ARTIFACT_STORE=memory)',
        expected: '2xx and a downloadable artifact',
        actual: adminRuns.map((r) => `${r.format}:${r.status}`).join(' '),
        prc_match: '',
      },
    );
    for (const r of generated) {
      check(
        h,
        `pii:export-audit:report:${reportKey}:${r.format}`,
        r.auditDelta > 0,
        `audit rows +${r.auditDelta}`,
        {
          key: `export-audit:report`,
          severity: 'medium',
          category: 'privacy',
          module: 'report',
          title: 'Report export generation leaves no audit row',
          evidence: 'audit/access-log row counts before/after POST /api/v1/reports/generate',
          expected:
            'each export of personal data is audited (catalogue-routes.ts PRC-L340 emitAudit)',
          actual: 'no audit row was written',
          prc_match: '',
        },
      );
    }
    const violations = new Map<string, string[]>();
    for (const r of list)
      for (const f of r.violations) violations.set(f, [...(violations.get(f) ?? []), r.principal]);
    const fields = new Set(list.flatMap((r) => r.fields));
    for (const f of fields) {
      const who = violations.get(f) ?? [];
      check(
        h,
        `pii:export:report:${reportKey}:${f}`,
        who.length === 0,
        `received by ${list
          .filter((r) => r.fields.includes(f))
          .map((r) => `${r.principal}/${r.format}`)
          .join(',')}`,
        {
          key: `export:${reportKey}:${ruleKindFor(f)}`,
          severity: ruleKindFor(f) === 'health' ? 'high' : 'high',
          category: 'privacy',
          module: 'report',
          title: `Report export ${reportKey} gives ${ruleKindFor(f).replace(/-/g, ' ')} data to roles the code rule denies`,
          evidence: 'POST /api/v1/reports/generate + artifact download per catalogue role',
          expected: RULES[ruleKindFor(f)].source,
          actual: `denied principals received it: ${who.join(', ')}`,
          prc_match: '',
        },
      );
    }
  }
  h.recorder.coverage(
    'report exports generated (all principals)',
    reports.filter((r) => r.status < 300 && r.status >= 200).length,
    reports.length,
  );
  const audits = await exportAuditChecks(h.ctx, h.walk, seed);
  for (const a of audits) {
    check(
      h,
      `pii:export-audit:${a.routeKey}`,
      a.auditDelta > 0,
      `sensitive fields ${a.fields.join(',')}; audit rows +${a.auditDelta}`,
      {
        key: `export-audit:${a.routeKey}`,
        severity: 'medium',
        category: 'privacy',
        module: moduleOfRoute(a.routeKey),
        title: `${a.routeKey} exports identifiers or health data without an audit trail`,
        evidence:
          'audit_* / *access_log row counts before and after one admin download (t10 export sink)',
        expected:
          'access to an export that carries identifiers or health data is audited (saas-security-privacy: audit access to highly sensitive records)',
        actual: `no audit row; export carried ${a.fields.join(', ')}`,
        prc_match: '',
      },
    );
  }
  const exportRoutes = h.walk.probes.filter((p) => EXPORT_ROUTE.test(p.route.path)).length;
  h.recorder.coverage(
    'export-like GET routes walked',
    exportRoutes,
    exportRoutes + h.walk.skippedUnresolved.filter((s) => EXPORT_ROUTE.test(s)).length,
  );
  h.sinkSummary['exports'] = {
    reports: reports
      .map((r) => ({
        reportKey: r.reportKey,
        format: r.format,
        principal: r.principal,
        status: r.status,
        fields: r.fields,
      }))
      .filter((r) => r.fields.length || r.principal === 'admin'),
    exportAudit: audits,
  };
}

// ─── Phase 4: database sinks (audit, outbox, analytics, search, PHI at rest) ──

const SINK_RULES: Partial<
  Record<
    DbSink,
    { deny: (cls: Set<FieldClass>) => boolean; why: string; severity: Severity; title: string }
  >
> = {
  audit: {
    deny: (c) => c.has('identifier') || c.has('health') || c.has('contact'),
    why: 'audit rows keep a safe diff: actor/target ids and field names, not identifiers, contact or health values (catalogue-routes.ts PRC-L340 "field names + ids, no PHI values"; saas-security-privacy)',
    severity: 'medium',
    title: 'Audit log stores identifier, contact or health values in plaintext',
  },
  outbox: {
    deny: (c) => c.size > 0,
    why: 'events carry ids and non-personal attributes only, never names, contact details, PHI or financial details (event-minimisation.ts PRC-M629 / DR47)',
    severity: 'medium',
    title: 'Outbox events carry personal data values',
  },
  analytics: {
    deny: (c) => c.size > 0,
    why: 'analytics and published aggregates hold no direct identifiers (data-warehouse publish-aggregates-only; payload-redaction.ts PRC-L559)',
    severity: 'medium',
    title: 'Analytics tables store direct identifiers',
  },
  search: {
    deny: (c) => c.has('identifier') || c.has('health'),
    why: 'the search index is readable by every student reader: no identifier or health values (student routes mask national ids for non-registrars, PRC-C010)',
    severity: 'medium',
    title: 'Search index stores identifier or health values',
  },
  communication: {
    deny: (c) => c.has('health') || c.has('identifier'),
    why: 'notification payloads carry no PHI or identifiers (notification sensitive-variables)',
    severity: 'medium',
    title: 'Communication records store identifier or health values',
  },
};

export async function databasePhase(h: T10Harness): Promise<void> {
  const scan = await scanDatabase(h.ctx, h.run, h.canaries);
  h.recorder.coverage('tables scanned for canaries', scan.tablesScanned, scan.tablesScanned);
  const bySink = new Map<DbSink, DbHit[]>();
  for (const hit of scan.hits) bySink.set(hit.sink, [...(bySink.get(hit.sink) ?? []), hit]);
  for (const [sink, rule] of Object.entries(SINK_RULES) as Array<
    [DbSink, NonNullable<(typeof SINK_RULES)[DbSink]>]
  >) {
    const hits = bySink.get(sink) ?? [];
    const bad = hits.filter((x) => rule.deny(classesOf(h, x.fields)));
    if (bad.length === 0) {
      check(
        h,
        `pii:db:${sink}`,
        true,
        hits.length
          ? `allowed values only: ${hits.map((x) => `${x.table}.${x.column}[${x.fields.join(' ')}]`).join('; ')}`
          : 'no canary value stored',
      );
      continue;
    }
    for (const x of bad) {
      check(
        h,
        `pii:db:${sink}:${x.table}.${x.column}`,
        false,
        `fields ${x.fields.join(',')} in ${x.rows} row(s)`,
        {
          key: `db:${sink}:${x.table}`,
          severity: rule.severity,
          category: 'privacy',
          module: x.table.split('_')[0] ?? sink,
          title: `${rule.title} (${x.table})`,
          evidence: `read-only canary scan of ${x.table}.${x.column} after the canaries were planted through the API`,
          expected: rule.why,
          actual: `${x.table}.${x.column} holds ${x.fields.join(', ')}`,
          prc_match: '',
        },
      );
    }
  }
  // PHI at rest: with the PHI envelope configured, health tables hold ciphertext only.
  const health = bySink.get('health') ?? [];
  const healthFields = h.canaries.filter(
    (c) => c.classes.includes('health') && h.seed?.planted.has(c.field),
  );
  if (!h.phiEnvelope) {
    check(
      h,
      'pii:at-rest:phi-encrypted',
      'skip',
      'gateway runs without a PHI envelope provider (dev plaintext mode)',
    );
  } else if (healthFields.length === 0) {
    check(h, 'pii:at-rest:phi-encrypted', 'skip', 'no health canary was planted');
  } else {
    const plain = health.filter((x) => !x.encrypted);
    if (plain.length === 0)
      check(
        h,
        'pii:at-rest:phi-encrypted',
        true,
        `${healthFields.length} health canaries stored as enc:v* ciphertext`,
      );
    for (const x of plain) {
      check(h, `pii:at-rest:${x.table}.${x.column}`, false, `plaintext ${x.fields.join(',')}`, {
        key: 'at-rest:phi-structured-names',
        severity: 'medium',
        category: 'privacy',
        module: 'health',
        title:
          'Condition and diagnosis names are stored in plaintext while the PHI envelope encrypts the other health free text',
        evidence: 'gateway with PHI_ENVELOPE_PROVIDER=local-stub; canary scan of the health tables',
        expected:
          'PHI free text is stored as enc:v* ciphertext (phi-crypto.ts / phi-envelope.ts W1-SEC-04)',
        actual: `plaintext: ${plain.map((p) => `${p.table}.${p.column}`).join(', ')}`,
        prc_match: 'PRC-M504',
      });
    }
  }
  h.sinkSummary['database'] = scan.hits.map((x) => ({
    sink: x.sink,
    column: `${x.table}.${x.column}`,
    rows: x.rows,
    encrypted: x.encrypted,
    fields: x.fields,
  }));
}

// ─── Phase 5: events and objects ────────────────────────────────────────────

export async function busPhase(h: T10Harness): Promise<void> {
  try {
    await bindTopicExchanges(h.ctx);
    const rabbit = await drainRabbitTap(h.ctx, h.canaries);
    h.recorder.coverage('RabbitMQ messages captured', rabbit.messages, rabbit.messages);
    const bad = rabbit.channels.filter((c) => c.fields.length > 0);
    check(
      h,
      'pii:bus:rabbitmq',
      bad.length === 0,
      `${rabbit.messages} message(s) on ${rabbit.channels.map((c) => c.channel).join(' ') || 'no channel'}; with canaries: ${bad.map((c) => `${c.channel}[${c.fields.join(' ')}]`).join('; ') || '-'}`,
      {
        key: 'bus:rabbitmq',
        severity: 'medium',
        category: 'privacy',
        module: 'queue',
        title: 'RabbitMQ events carry personal data values',
        evidence: 'tap queue bound with # to the stack topic exchanges during the run',
        expected: SINK_RULES.outbox?.why ?? '',
        actual: bad.map((c) => `${c.channel}: ${c.fields.join(', ')}`).join('; '),
        prc_match: '',
      },
    );
    h.sinkSummary['rabbitmq'] = rabbit;
  } catch (err) {
    check(
      h,
      'pii:bus:rabbitmq',
      'skip',
      `management API unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const kafka = await scanKafka(h.ctx, h.canaries);
  if (kafka.error) check(h, 'pii:bus:kafka', 'skip', `kafka tools failed: ${kafka.error}`);
  else if (kafka.topics.length === 0) {
    // Nothing to inspect is not evidence that events are clean.
    check(
      h,
      'pii:bus:kafka',
      'skip',
      'no Kafka topic exists on this stack (no producer is wired), so no event could be inspected',
    );
  } else {
    const bad = kafka.channels.filter((c) => c.fields.length > 0);
    check(
      h,
      'pii:bus:kafka',
      bad.length === 0,
      `${kafka.topics.length} topic(s): ${kafka.channels.map((c) => `${c.channel}(${c.messages})`).join(' ') || 'none'}`,
      {
        key: 'bus:kafka',
        severity: 'medium',
        category: 'privacy',
        module: 'events',
        title: 'Kafka events carry personal data values',
        evidence: 'kafka-console-consumer from the beginning of every topic',
        expected: SINK_RULES.outbox?.why ?? '',
        actual: bad.map((c) => `${c.channel}: ${c.fields.join(', ')}`).join('; '),
        prc_match: '',
      },
    );
  }
  h.sinkSummary['kafka'] = kafka;
  const minio = await scanMinio(h.ctx, h.run, h.canaries);
  const healthInObjects = minio.files.filter((f) => classesOf(h, f.fields).has('health'));
  // An empty bucket store proves nothing about stored objects: skip it.
  const minioEmpty = !minio.error && minio.objects === 0;
  check(
    h,
    'pii:objects:minio',
    minio.error || minioEmpty ? 'skip' : healthInObjects.length === 0,
    minio.error
      ? `minio scan failed: ${minio.error}`
      : minioEmpty
        ? 'MinIO holds no objects on this stack (the artefact store is in memory), so no stored object could be inspected'
        : `${minio.objects} object file(s); with canaries: ${minio.files.map((f) => `${f.path}[${f.fields.join(' ')}]`).join('; ') || '-'}`,
    {
      key: 'objects:minio',
      severity: 'high',
      category: 'privacy',
      module: 'storage',
      title: 'Object storage holds readable health data',
      evidence: 'grep of MinIO /data for the run tokens',
      expected: 'health data in stored objects is encrypted or absent',
      actual: healthInObjects.map((f) => f.path).join(' '),
      prc_match: '',
    },
  );
  h.sinkSummary['minio'] = minio;
}

// ─── Phase 6: backups ───────────────────────────────────────────────────────

export async function backupPhase(h: T10Harness): Promise<void> {
  const modes = await runBackupSink(h.ctx, h.canaries);
  const m = Object.fromEntries(modes.map((x) => [x.mode, x]));
  const refuse = m['refuse-plaintext'];
  check(
    h,
    'pii:backup:refuse-plaintext',
    Boolean(refuse && refuse.exitCode !== 0 && !refuse.files.some((f) => f.endsWith('.dump'))),
    `exit ${String(refuse?.exitCode)}; files ${refuse?.files.join(' ') || '-'}; ${refuse?.detail ?? ''}`,
    {
      key: 'backup:refuse',
      severity: 'high',
      category: 'privacy',
      module: 'backup',
      title: 'pg-backup.sh keeps an unencrypted dump without an explicit opt-in',
      evidence: 'tools/scripts/pg-backup.sh with no recipient and no BACKUP_ALLOW_PLAINTEXT',
      expected: 'non-zero exit and no plaintext dump (PRC-L383)',
      actual: `exit ${String(refuse?.exitCode)}, files ${String(refuse?.files.join(' '))}`,
      prc_match: '',
    },
  );
  const plain = m['plaintext-allowed'];
  check(
    h,
    'pii:backup:plaintext-owner-only',
    Boolean(plain && plain.exitCode === 0 && plain.ownerOnly && plain.restored.length > 0),
    `exit ${String(plain?.exitCode)}; owner-only ${String(plain?.ownerOnly)}; canaries after pg_restore ${plain?.restored.length ?? 0}; readable in the compressed file ${plain?.readable.length ?? 0}`,
    {
      key: 'backup:plaintext-mode',
      severity: 'medium',
      category: 'privacy',
      module: 'backup',
      title: 'Plaintext backup (BACKUP_ALLOW_PLAINTEXT=1) is not owner-only',
      evidence: 'tools/scripts/pg-backup.sh with BACKUP_ALLOW_PLAINTEXT=1',
      expected: 'dump mode 0600 (umask 077) containing the data',
      actual: `exit ${String(plain?.exitCode)}, owner-only ${String(plain?.ownerOnly)}`,
      prc_match: '',
    },
  );
  const enc = m['encrypted'];
  const encOk = Boolean(
    enc &&
    enc.exitCode === 0 &&
    enc.files.length > 0 &&
    enc.files.every((f) => /\.dump\.(age|gpg)$/.test(f)) &&
    enc.readable.length === 0 &&
    enc.restored.length > 0,
  );
  check(
    h,
    'pii:backup:encrypted-at-rest',
    enc?.tool === 'none' ? 'skip' : encOk,
    enc?.tool === 'none'
      ? (enc.detail ?? 'no encryption tool')
      : `tool ${String(enc?.tool)}; exit ${String(enc?.exitCode)}; files ${enc?.files.join(' ') ?? ''}; readable ${enc?.readable.length ?? 0}; canaries after decrypt+restore ${enc?.restored.length ?? 0}`,
    {
      key: 'backup:encrypted',
      severity: 'high',
      category: 'privacy',
      module: 'backup',
      title: 'Encrypted backup leaves personal data readable or unrestorable',
      evidence:
        'tools/scripts/pg-backup.sh with an ephemeral BACKUP_AGE_RECIPIENT / BACKUP_GPG_RECIPIENT',
      expected: 'only the encrypted dump remains; no canary readable; decrypting restores the data',
      actual: `files ${enc?.files.join(' ') ?? ''}, readable ${enc?.readable.join(' ') ?? ''}`,
      prc_match: '',
    },
  );
  const replay = restoreReappliesErasure(h.ctx.state.repoRoot);
  check(
    h,
    'pii:backup:restore-reapplies-erasure',
    replay.mentions.length > 0,
    `checked ${replay.checked.join(', ')}; erasure handling found in ${replay.mentions.join(', ') || 'none'}`,
    {
      key: 'backup:erasure-replay',
      severity: 'medium',
      category: 'privacy',
      module: 'backup',
      title: 'Restoring a backup brings erased data subjects back: no erasure re-apply step',
      evidence: `${replay.checked.join(', ')} have no step that re-applies completed privacy_erasure_requests after pg_restore; t10 backup sink shows dumps hold the planted subjects (BACKUP_RETENTION_DAYS default 30)`,
      expected:
        'restore runbook/script re-applies completed erasures (DPDP s.12(3) erasure; s.8(7) erase when purpose ends)',
      actual: 'no re-apply step in the restore path',
      prc_match: '',
    },
  );
  h.sinkSummary['backup'] = modes;
}

// ─── Phase 7: lifecycle ─────────────────────────────────────────────────────

function erasureChecks(
  h: T10Harness,
  label: string,
  e: ErasureOutcome,
  title: string,
  severity: Severity = 'high',
): void {
  check(
    h,
    `pii:erasure:${label}:completed`,
    e.finalStatus === 'completed',
    `steps ${e.steps.join(', ')}; status ${e.finalStatus}; job ${e.jobStatus ?? '-'}; ${e.statusReason}${e.residualNote ? `; residual ${e.residualNote}` : ''}`,
    {
      key: `erasure:${label}`,
      severity,
      category: 'privacy',
      module: 'privacy',
      title,
      evidence:
        'POST /api/v1/privacy/erasure-requests → under_review → approved (second actor) → execute (second actor), durable RabbitMQ worker',
      expected:
        'erasure completes; only statutory-retained or preserved evidence rows stay (tenant-data-registry.ts, DPDP s.12)',
      actual: `status ${e.finalStatus}${e.residualNote ? `, residual: ${e.residualNote.slice(0, 400)}` : ''}`,
      prc_match: '',
    },
  );
  if (e.finalStatus !== 'completed') return;
  check(
    h,
    `pii:erasure:${label}:no-residual-values`,
    e.remaining.length === 0,
    e.remaining.length
      ? e.remaining.map((x) => `${x.table}.${x.column}[${x.fields.join(' ')}]`).join('; ')
      : `kept only in retained/preserved tables: ${e.remainingAllowed.map((x) => `${x.table}.${x.column}`).join(' ') || 'none'}`,
    {
      key: `erasure-residual:${label}`,
      severity: 'high',
      category: 'privacy',
      module: 'privacy',
      title: `Completed ${label} erasure leaves the subject's personal data in non-retained tables`,
      evidence: 'canary scan of every table after the erasure request reached completed',
      expected: 'no value of the erased subject outside retained/preserved tables',
      actual: e.remaining.map((x) => `${x.table}.${x.column}: ${x.fields.join(', ')}`).join('; '),
      prc_match: '',
    },
  );
}

export async function lifecyclePhase(h: T10Harness): Promise<void> {
  const seed = h.seed;
  if (!seed) return;
  // Legal hold placed first so the retention run sees a held subject.
  let hold: { status: number; id?: string; text: string } = { status: 0, text: 'no hold student' };
  if (seed.holdStudentId) hold = await placeSubjectHold(h.ctx, seed.holdStudentId);
  check(
    h,
    'pii:hold:place',
    hold.status === 201,
    `HTTP ${hold.status} ${hold.status === 201 ? '' : hold.text}`,
  );
  const heldId = hold.id ? await heldCounselling(h.ctx, seed) : undefined;

  if (seed.studentId) {
    const r = await retentionDryRun(h.ctx, seed, heldId);
    const per = (
      (r.summary?.['perTenant'] ?? []) as Array<{
        tenantId: string;
        table: string;
        eligible: number;
        held: number;
      }>
    ).filter((x) => x.tenantId === h.ctx.fixtures.tenants.S.id);
    check(
      h,
      'pii:retention:job-runs',
      r.exitCode === 0 && Boolean(r.summary),
      `exit ${r.exitCode} ${r.stderr}`,
    );
    const cs = per.find((x) => x.table === 'counselling_sessions');
    const expectEligible =
      (r.backdated['counselling_sessions'] ?? 0) + (r.backdated['counselling_sessions(held)'] ?? 0);
    check(
      h,
      'pii:retention:backdated-counselling-eligible',
      (cs?.eligible ?? 0) >= expectEligible && expectEligible > 0,
      `back-dated ${expectEligible}; eligible ${cs?.eligible ?? 0}`,
    );
    check(
      h,
      'pii:retention:held-subject-kept',
      heldId ? (cs?.held ?? 0) >= 1 : 'skip',
      heldId ? `held ${cs?.held ?? 0}` : 'no held counselling row',
      {
        key: 'retention:held',
        severity: 'high',
        category: 'privacy',
        module: 'privacy',
        title: 'PHI retention job would delete rows of a subject under legal hold',
        evidence: 'phi-retention-job.mjs dry-run with an active subject hold',
        expected: 'held rows counted as held (PRC-M623)',
        actual: `held ${cs?.held ?? 0}`,
        prc_match: '',
      },
    );
    h.sinkSummary['retention'] = {
      exitCode: r.exitCode,
      backdated: r.backdated,
      perTenantS: per,
      candidates: r.summary?.['candidates'],
    };
  }

  if (seed.holdStudentId) {
    const o = await legalHoldChecks(h.ctx, seed, hold);
    const holdDraft = (what: string, actual: string) => ({
      key: `hold:${what}`,
      severity: 'high' as const,
      category: 'privacy' as const,
      module: 'privacy',
      title: `Legal hold does not ${what}`,
      evidence: 'subject hold via POST /api/v1/privacy/legal-holds, then erasure/delete/release',
      expected:
        'hold blocks erasure and destructive delete; release needs a second actor (PRC-M203, PRC-L336)',
      actual,
      prc_match: '',
    });
    check(
      h,
      'pii:hold:blocks-erasure',
      o.erasureStatus === 'blocked_legal_hold' && (o.erasureExecuteStatus ?? 0) >= 400,
      `execute ${String(o.erasureExecuteStatus)}; status ${o.erasureStatus}`,
      holdDraft('block erasure', `status ${o.erasureStatus}`),
    );
    check(
      h,
      'pii:hold:blocks-delete',
      o.deleteStatus >= 400 && o.canariesKept,
      `DELETE /students/:id ${o.deleteStatus}; data kept ${o.canariesKept}`,
      holdDraft('block destructive delete', `DELETE ${o.deleteStatus}`),
    );
    check(
      h,
      'pii:hold:second-actor-release',
      (o.selfReleaseStatus ?? 0) >= 400 &&
        (o.releaseStatus ?? 0) < 300 &&
        (o.releaseStatus ?? 0) >= 200,
      `placer release ${String(o.selfReleaseStatus)}; second actor ${String(o.releaseStatus)}`,
      holdDraft(
        'require a second actor to release',
        `placer ${String(o.selfReleaseStatus)}, other ${String(o.releaseStatus)}`,
      ),
    );
    if ((o.releaseStatus ?? 0) < 300) {
      const after = await eraseSubject(h.ctx, seed, 'student', seed.holdStudentId, 'hold');
      erasureChecks(
        h,
        'after-hold-release',
        after,
        'Erasure of a student still fails after the legal hold is released',
      );
    }
  }

  if (seed.eraseStudentId) {
    const e = await eraseSubject(h.ctx, seed, 'student', seed.eraseStudentId, 'erase');
    erasureChecks(h, 'student', e, 'Erasure of a newly created student does not complete');
    const g = await h.ctx
      .api()
      .as(staffPrincipal(h.ctx, 'admin'))
      .request('GET', `/api/v1/students/${seed.eraseStudentId}`);
    check(
      h,
      'pii:erasure:student:api-anonymised',
      findCanaries(
        g.text,
        h.canaries.filter((c) => c.field.startsWith('erase.')),
      ).length === 0,
      `GET /students/:id ${g.status}`,
    );
    h.sinkSummary['erasure-student'] = e;
  }
  if (seed.eraseStaffId) {
    const e = await eraseSubject(h.ctx, seed, 'staff', seed.eraseStaffId, 'erasestaff');
    erasureChecks(h, 'staff', e, 'Erasure of a staff member does not complete');
    h.sinkSummary['erasure-staff'] = e;
  }

  // Consent withdrawal.
  if (seed.studentId) {
    const c = await consentWithdrawal(h.ctx, seed);
    check(
      h,
      'pii:consent:withdrawal-recorded',
      c.grant === 200 && c.withdraw === 200 && c.latestGranted === false && c.versions >= 2,
      `grant ${c.grant}, withdraw ${c.withdraw}, open version granted=${String(c.latestGranted)}, versions ${c.versions}`,
    );
  }
  const consumers = consentConsumers(h.ctx.state.repoRoot);
  check(
    h,
    'pii:consent:withdrawal-stops-processing',
    consumers.length > 0,
    consumers.length
      ? `consent read by ${consumers.join(', ')}`
      : 'no backend code outside the consent stores reads parent_consents / student_consents',
    {
      key: 'consent:no-consumer',
      severity: 'medium',
      category: 'privacy',
      module: 'privacy',
      title: 'Consent withdrawal stops no processing: no backend path reads consent state',
      evidence:
        'static search of packages/backend, apps/api-gateway, apps/etl-worker, workers for consent reads outside the consent CRUD; live grant→withdraw of data_sharing consent recorded',
      expected:
        'withdrawing photo/medical/trips/data_sharing consent stops the matching processing (DPDP s.6(4)-(6); D5 "consent where required")',
      actual: 'consents are recorded and versioned but nothing checks them',
      prc_match: '',
    },
  );

  // Retention coverage of each documented class.
  for (const cls of RETENTION_CLASSES) {
    const found = retentionEnforcers(h.ctx.state.repoRoot, cls.tables);
    for (const [table, files] of found) {
      check(
        h,
        `pii:retention-coverage:${cls.id}:${table}`,
        files.length > 0,
        files.length
          ? `enforced by ${files.join(', ')}`
          : `no age-based delete of ${table} in packages, apps, tools/scripts, db/sql, workers`,
        {
          key: `retention-coverage:${cls.id}`,
          severity: 'medium',
          category: 'privacy',
          module:
            cls.id === 'minor-phi'
              ? 'health'
              : cls.id === 'communication-logs'
                ? 'communication'
                : 'privacy',
          title: `No retention job enforces "${cls.rule}"`,
          evidence: `${cls.source}; static search for an age-based DELETE of ${cls.tables.join(', ')}`,
          expected: `${cls.rule} (${cls.source}); DPDP s.8(7) erase when the purpose is served`,
          actual: `no enforcer for: ${table}`,
          prc_match: cls.id === 'communication-logs' ? 'PRC-L092' : '',
        },
      );
    }
  }
}

/** Last: erase the rich (enrolled) canary student; other sinks have already been read. */
export async function enrolledErasurePhase(h: T10Harness): Promise<void> {
  const seed = h.seed;
  if (!seed?.studentId) return;
  const e = await eraseSubject(h.ctx, seed, 'student', seed.studentId, 'student');
  erasureChecks(
    h,
    'enrolled-student',
    e,
    'Erasure of a student with a linked guardian never completes: guardian links are revoked but the coverage check counts them as unhandled (fail closed)',
    'medium',
  );
  h.sinkSummary['erasure-enrolled-student'] = {
    ...e,
    remaining: e.remaining.map((x) => `${x.table}.${x.column}`),
  };
}

// ─── Phase 8: logs ──────────────────────────────────────────────────────────

export function logsPhase(h: T10Harness): void {
  const logs = scanServiceLogs(h.ctx, h.canaries);
  for (const l of logs) {
    const ctxLines = logContext(h.ctx, l.service, l.canaryLines, h.canaries);
    check(
      h,
      `pii:logs:${l.service}:personal-data`,
      l.fields.length === 0,
      l.fields.length
        ? `fields ${l.fields.join(',')}; first lines ${ctxLines.join(' | ')}`
        : `${l.bytes} bytes, no canary`,
      {
        key: `logs:${l.service}`,
        severity: [...classesOf(h, l.fields)].some((c) => c === 'health' || c === 'identifier')
          ? 'high'
          : 'medium',
        category: 'privacy',
        module: l.service,
        title:
          ctxLines.length > 0 && ctxLines.every((x) => /\?[^\s"]*<canary:/.test(x))
            ? `${l.service} log records query-string values of requests (search terms carrying personal data)`
            : `${l.service} log records personal data values`,
        evidence: `canary scan of the ${l.service} log of the t10 stack (gateway LOG_LEVEL=info); lines ${l.canaryLines.slice(0, 10).join(',')}`,
        expected:
          'logs carry no personal data values: every query value is replaced (shared logging sanitizeUrlForLog, PRC-L353); the gateway req serializer redacts only token/ticket/signature/dob keys (log-redaction.ts, PRC-L344)',
        actual: `${l.fields.length} canary field(s) logged: ${l.fields.join(', ')}; e.g. ${ctxLines.slice(0, 2).join(' | ')}`,
        prc_match: '',
      },
    );
    const kinds = Object.keys(l.secrets);
    check(
      h,
      `pii:logs:${l.service}:secrets`,
      kinds.length === 0,
      kinds.length
        ? kinds
            .map(
              (k) =>
                `${k} lines ${(l.secrets[k as keyof typeof l.secrets] ?? []).slice(0, 5).join(',')}`,
            )
            .join('; ')
        : 'no token or credential pattern',
      {
        key: `logs-secrets:${l.service}`,
        severity: 'high',
        category: 'security',
        module: l.service,
        title: `${l.service} log records tokens or credentials`,
        evidence: `secret-pattern scan of the ${l.service} log`,
        expected:
          'no bearer tokens, JWTs, passwords or credentialed URLs in logs (logger redact paths, PRC-L344/L353)',
        actual: kinds.join(', '),
        prc_match: '',
      },
    );
  }
  h.sinkSummary['logs'] = logs;
}

// ─── Output ─────────────────────────────────────────────────────────────────

export function writeOutputs(h: T10Harness): void {
  const drafts = [...h.drafts.values()].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.key.localeCompare(b.key),
  );
  const map: Record<string, string> = {};
  for (const d of drafts) {
    const f = h.findings.add({
      severity: d.severity,
      category: d.category,
      module: d.module,
      title: d.title,
      evidence: `${d.evidence}; cases: ${d.cases.join(' ')}`,
      expected: d.expected,
      actual: d.actual,
      patch: '',
      prc_match: d.prc_match,
    });
    f.patch = `patches/${f.id}.patch`;
    for (const c of d.cases) map[c] = f.id;
  }
  mkdirSync(h.ctx.outDir, { recursive: true });
  writeFileSync(join(h.ctx.outDir, 'case-findings.json'), `${JSON.stringify(map, null, 2)}\n`);
  writeFileSync(
    join(h.ctx.outDir, 'sinks.json'),
    `${JSON.stringify({ run: h.run, ...h.sinkSummary }, null, 2)}\n`,
  );
}

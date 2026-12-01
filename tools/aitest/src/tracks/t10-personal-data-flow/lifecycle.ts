/**
 * t10 lifecycle checks against the privacy code and DPDP duties:
 * - erasure (s.12): request → review → approve (second actor) → execute
 *   (second actor) through /api/v1/privacy, wait for the anonymization job,
 *   then search every table for the subject's canaries;
 * - legal hold: a subject hold blocks erasure and destructive delete, and
 *   lifts only by a second actor;
 * - retention: back-dated PHI rows and a held subject through the PHI
 *   retention job in dry-run mode (tools/scripts/phi-retention-job.mjs);
 * - retention coverage: each retention class of docs/DATA_RETENTION.md and
 *   decision D5 has code that enforces it;
 * - consent withdrawal (s.6(4)): withdrawal is recorded, and some code path
 *   reads consent state before processing.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { TENANT_WIPE_REGISTRY, SUBJECT_LINK_REGISTRY } from '@proctira/backend-privacy';

import { run, sleep, withPg, type ApiResponse, type StackContext } from '../../foundation/index.js';

import { canaryByField, type Canary } from './canary.js';
import { staffPrincipal, type SeedResult } from './seed.js';
import { scanDatabase, type DbHit } from './sinks/db.js';

export const DPO_A = 'aitest-dpo-a';
export const DPO_B = 'aitest-dpo-b';

async function priv(
  ctx: StackContext,
  sub: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiResponse> {
  const p = ctx.tokens.principal('super-admin', 'S', { sub, institutions: 'all' });
  try {
    return await ctx
      .api()
      .as(p)
      .request(method, `/api/v1/privacy${path}`, body === undefined ? {} : { body });
  } catch (err) {
    return {
      status: 0,
      headers: {},
      text: err instanceof Error ? err.message : String(err),
      ms: 0,
    };
  }
}

const json = (r: ApiResponse) => (r.json ?? {}) as Record<string, unknown>;

export interface ErasureOutcome {
  subjectType: string;
  subjectId: string;
  requestId?: string;
  steps: string[];
  finalStatus: string;
  statusReason: string;
  jobStatus?: string;
  residualNote?: string;
  /** Canary hits for the subject left after the erasure, by table.column. */
  remaining: DbHit[];
  /** Remaining hits in tables the registry retains/preserves for this subject kind. */
  remainingAllowed: DbHit[];
  executeStatus?: number;
}

/** Tables where the registry allows a subject's rows to stay after erasure. */
export function allowedResidualTables(kind: 'student' | 'staff'): Set<string> {
  const out = new Set<string>();
  for (const l of SUBJECT_LINK_REGISTRY[kind]) if (l.handling === 'retained') out.add(l.table);
  for (const [t, d] of TENANT_WIPE_REGISTRY) {
    if (
      d.action === 'preserve' &&
      (d.domain === 'audit_archives' || d.domain === 'privacy_evidence')
    ) {
      out.add(t);
    }
  }
  return out;
}

async function jobFor(ctx: StackContext, requestId: string) {
  return withPg(ctx.db.bootstrapUrl(), async (c) => {
    const r = await c.query<{
      status: string;
      residual_note: string | null;
      status_reason: string | null;
    }>(
      `SELECT status, residual_note, status_reason FROM privacy_anonymization_jobs
        WHERE erasure_request_id::text = $1 ORDER BY created_at DESC LIMIT 1`,
      [requestId],
    );
    return r.rows[0];
  });
}

/** Drives one erasure request through the four-eyes flow and waits for the result. */
export async function eraseSubject(
  ctx: StackContext,
  seed: SeedResult,
  subjectType: 'student' | 'staff',
  subjectId: string,
  fieldPrefix: string,
): Promise<ErasureOutcome> {
  const steps: string[] = [];
  const out: ErasureOutcome = {
    subjectType,
    subjectId,
    steps,
    finalStatus: 'not-created',
    statusReason: '',
    remaining: [],
    remainingAllowed: [],
  };
  const create = await priv(ctx, DPO_A, 'POST', '/erasure-requests', {
    subjectType,
    subjectId,
    requestType: 'erasure',
    reason: 'aitest t10 DPDP s.12 erasure drill (synthetic subject)',
  });
  steps.push(`create ${create.status}`);
  const id = json(create)['id'] as string | undefined;
  if (!id) return { ...out, statusReason: create.text.slice(0, 300) };
  out.requestId = id;
  for (const status of ['under_review', 'approved']) {
    const t = await priv(ctx, DPO_B, 'POST', `/erasure-requests/${id}/transition`, {
      status,
      statusReason: `aitest ${status}`,
    });
    steps.push(`${status} ${t.status}`);
  }
  const ex = await priv(ctx, DPO_B, 'POST', `/erasure-requests/${id}/execute`);
  out.executeStatus = ex.status;
  steps.push(`execute ${ex.status}`);
  const deadline = Date.now() + 120_000;
  let last: Record<string, unknown> = json(ex);
  while (Date.now() < deadline) {
    const g = await priv(ctx, DPO_A, 'GET', `/erasure-requests/${id}`);
    last = json(g);
    const st = String(last['status'] ?? '');
    const job = await jobFor(ctx, id);
    if (st === 'completed' || st === 'blocked_legal_hold' || st === 'rejected') break;
    if (job && ['completed', 'failed', 'blocked_legal_hold'].includes(job.status)) break;
    if (ex.status >= 400 && st !== 'in_progress') break;
    await sleep(2_000);
  }
  out.finalStatus = String(last['status'] ?? 'unknown');
  out.statusReason = String(last['statusReason'] ?? '');
  const job = await jobFor(ctx, id);
  if (job) {
    out.jobStatus = job.status;
    if (job.residual_note) out.residualNote = job.residual_note;
  }
  const subjectCanaries = seed.canaries.filter((c) => c.field.startsWith(`${fieldPrefix}.`));
  const scan = await scanDatabase(ctx, seed.run, subjectCanaries);
  const allowed = allowedResidualTables(subjectType);
  out.remaining = scan.hits.filter((h) => !allowed.has(h.table));
  out.remainingAllowed = scan.hits.filter((h) => allowed.has(h.table));
  return out;
}

export interface LegalHoldOutcome {
  holdId?: string;
  placeStatus: number;
  erasureExecuteStatus?: number;
  erasureStatus: string;
  deleteStatus: number;
  selfReleaseStatus?: number;
  releaseStatus?: number;
  afterRelease?: ErasureOutcome;
  canariesKept: boolean;
}

export async function placeSubjectHold(
  ctx: StackContext,
  subjectId: string,
): Promise<{ status: number; id?: string; text: string }> {
  const r = await priv(ctx, DPO_A, 'POST', '/legal-holds', {
    scope: 'subject',
    subjectType: 'student',
    subjectId,
    reason: 'aitest t10 litigation hold drill (synthetic subject)',
  });
  const id = json(r)['id'] as string | undefined;
  return { status: r.status, ...(id ? { id } : {}), text: r.text.slice(0, 300) };
}

/** Hold blocks erasure and delete; the placer cannot release; a second actor can. */
export async function legalHoldChecks(
  ctx: StackContext,
  seed: SeedResult,
  hold: { status: number; id?: string },
): Promise<LegalHoldOutcome> {
  const sid = seed.holdStudentId ?? '';
  const out: LegalHoldOutcome = {
    placeStatus: hold.status,
    ...(hold.id ? { holdId: hold.id } : {}),
    erasureStatus: 'not-created',
    deleteStatus: 0,
    canariesKept: false,
  };
  const create = await priv(ctx, DPO_A, 'POST', '/erasure-requests', {
    subjectType: 'student',
    subjectId: sid,
    requestType: 'erasure',
    reason: 'aitest t10 erasure under hold',
  });
  const id = json(create)['id'] as string | undefined;
  if (id) {
    for (const status of ['under_review', 'approved']) {
      await priv(ctx, DPO_B, 'POST', `/erasure-requests/${id}/transition`, { status });
    }
    const ex = await priv(ctx, DPO_B, 'POST', `/erasure-requests/${id}/execute`);
    out.erasureExecuteStatus = ex.status;
    const g = await priv(ctx, DPO_A, 'GET', `/erasure-requests/${id}`);
    out.erasureStatus = String(json(g)['status'] ?? 'unknown');
  }
  try {
    const del = await ctx
      .api()
      .as(staffPrincipal(ctx, 'admin'))
      .request('DELETE', `/api/v1/students/${sid}`);
    out.deleteStatus = del.status;
  } catch {
    out.deleteStatus = 0;
  }
  const scan = await scanDatabase(
    ctx,
    seed.run,
    seed.canaries.filter((c) => c.field.startsWith('hold.')),
  );
  out.canariesKept = scan.hits.some((h) => h.table === 'students');
  if (hold.id) {
    out.selfReleaseStatus = (
      await priv(ctx, DPO_A, 'POST', `/legal-holds/${hold.id}/release`)
    ).status;
    out.releaseStatus = (await priv(ctx, DPO_B, 'POST', `/legal-holds/${hold.id}/release`)).status;
  }
  return out;
}

export interface RetentionRun {
  exitCode: number;
  summary?: Record<string, unknown>;
  backdated: Record<string, number>;
  stderr: string;
}

/**
 * Back-dates the canary student's counselling row and the held student's
 * counselling row by 11 years (past both the adult and the minor cutoff), then runs the
 * PHI retention job in dry-run mode as its own role (password set for this
 * throwaway database only).
 */
export async function retentionDryRun(
  ctx: StackContext,
  seed: SeedResult,
  heldCounsellingId: string | undefined,
): Promise<RetentionRun> {
  const backdated: Record<string, number> = {};
  const password = randomBytes(18).toString('hex');
  await withPg(ctx.db.bootstrapUrl(), async (c) => {
    for (const t of ['counselling_sessions']) {
      const r = await c.query(
        `UPDATE ${t} SET created_at = now() - interval '11 years'
          WHERE student_id::text = $1 AND tenant_id::text = $2`,
        [seed.studentId, ctx.fixtures.tenants.S.id],
      );
      backdated[t] = r.rowCount ?? 0;
    }
    if (heldCounsellingId) {
      const r = await c.query(
        `UPDATE counselling_sessions SET created_at = now() - interval '11 years' WHERE id::text = $1`,
        [heldCounsellingId],
      );
      backdated['counselling_sessions(held)'] = r.rowCount ?? 0;
    }
    await c.query(`ALTER ROLE proctira_phi_retention LOGIN PASSWORD '${password}'`);
  });
  const db = new URL(ctx.db.bootstrapUrl());
  db.username = 'proctira_phi_retention';
  db.password = password;
  const artifactDir = join(ctx.outDir, 'phi-retention');
  mkdirSync(artifactDir, { recursive: true });
  const r = await run('node', [join(ctx.state.repoRoot, 'tools/scripts/phi-retention-job.mjs')], {
    env: {
      PATH: process.env['PATH'],
      HOME: process.env['HOME'],
      DATABASE_URL: db.toString(),
      RETENTION_DRY_RUN: '1',
      ARTIFACT_DIR: artifactDir,
    },
    timeoutMs: 300_000,
  });
  await withPg(ctx.db.bootstrapUrl(), (c) =>
    c.query('ALTER ROLE proctira_phi_retention PASSWORD NULL'),
  );
  const file = join(artifactDir, 'summary.json');
  return {
    exitCode: r.code,
    ...(existsSync(file)
      ? { summary: JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> }
      : {}),
    backdated,
    stderr: r.stderr.split('\n').slice(-5).join(' ').slice(0, 400),
  };
}

/** Creates a counselling row for the held student (health_admin) and returns its id. */
export async function heldCounselling(
  ctx: StackContext,
  seed: SeedResult,
): Promise<string | undefined> {
  if (!seed.holdStudentId) return undefined;
  const r = await ctx
    .api()
    .as(staffPrincipal(ctx, 'health_admin'))
    .request('POST', '/api/v1/health/counselling/sessions', {
      body: {
        studentId: seed.holdStudentId,
        counsellorId: seed.staffId,
        sessionDate: '2026-06-03',
        sessionType: 'individual',
        reason: 'aitest held subject',
        caseNotes: 'aitest held subject notes',
        followUpRequired: false,
        status: 'completed',
      },
    });
  return (json(r)['id'] as string | undefined) ?? undefined;
}

// ─── Retention coverage (static, against the repository) ──────────────────────

export interface RetentionClass {
  id: string;
  rule: string;
  source: string;
  tables: string[];
}

/** Retention classes of docs/DATA_RETENTION.md and decision D5 (counsel-draft defaults). */
export const RETENTION_CLASSES: readonly RetentionClass[] = [
  {
    id: 'health-records',
    rule: 'Health records: duration of enrolment + as required by law (PHI job covers counselling and special-needs only)',
    source: 'D5 retention schedule; docs/DATA_RETENTION.md policy summary',
    tables: [
      'counselling_sessions',
      'health_special_needs_assessments',
      'health_allergies',
      'health_conditions',
      'health_diagnoses',
      'health_measurements',
      'health_vaccinations',
      'health_nurse_incidents',
      'health_referrals',
      'health_accommodation_plans',
      'health_insurance',
    ],
  },
  {
    id: 'communication-logs',
    rule: 'Communication logs 18 months',
    source: 'docs/audits/remediation/decisions/D5-privacy-retention.md retention schedule',
    tables: ['notifications', 'comms_delivery_log', 'comms_circular_acks', 'parent_messages'],
  },
  {
    id: 'audit-logs',
    rule: 'Audit logs 24 months (minimum 12)',
    source: 'D5 retention schedule (PRC-L256)',
    tables: ['audit_log_entries'],
  },
  {
    id: 'consent-records',
    rule: 'Consent records life of relationship + 3 years',
    source: 'D5 retention schedule',
    tables: ['parent_consents', 'student_consents'],
  },
];

function listSources(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) listSources(p, out);
    else if (/\.(ts|mjs|js|sql|sh)$/.test(name) && !/\.(test|spec)\.|__tests__/.test(p))
      out.push(p);
  }
  return out;
}

/**
 * Source text with comments removed, so a static check matches code only and
 * a comment or commented-out SQL cannot satisfy it. Line comments count only
 * at the start of a line or after whitespace (so `http://` survives).
 */
export function stripComments(text: string, file: string): string {
  if (/\.sh$/.test(file)) return text.replace(/(^|\s)#.*$/gm, '$1');
  const noBlocks = text.replace(/\/\*[\s\S]*?\*\//g, ' ');
  if (/\.sql$/.test(file)) return noBlocks.replace(/--.*$/gm, '');
  return noBlocks.replace(/(^|\s)\/\/.*$/gm, '$1');
}

/** A read of consent state in code: SQL on the consent tables, or a call of a consent reader. */
const CONSENT_READ_RE =
  /\b(?:FROM|JOIN)\s+"?(?:parent|student)_consents\b|(?:[.!=(&|?:,]|\bawait|\breturn)\s*(?:[\w$]+\.)*(?:listConsents|getConsents|consentGranted|hasConsent)\s*\(/i;

/** True when `text` (from `file`) reads consent state outside comments. */
export function readsConsent(text: string, file: string): boolean {
  return CONSENT_READ_RE.test(stripComments(text, file));
}

/** True when `text` (from `file`) has an age-based DELETE of `table` outside comments. */
export function deletesByAge(text: string, file: string, table: string): boolean {
  const re = new RegExp(
    `DELETE\\s+FROM\\s+"?${table}"?\\b[\\s\\S]{0,600}?(interval|cutoff|retention|older|created_at\\s*<|expires_at\\s*<)`,
    'i',
  );
  return re.test(stripComments(text, file));
}

/** table → files with an age-based DELETE (or archival) of that table. */
export function retentionEnforcers(
  repoRoot: string,
  tables: readonly string[],
): Map<string, string[]> {
  const files = ['packages', 'apps', 'tools/scripts', 'db/sql', 'workers'].flatMap((d) =>
    listSources(join(repoRoot, d)),
  );
  const out = new Map<string, string[]>(tables.map((t) => [t, []]));
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    for (const t of tables) {
      const phiJob =
        f.endsWith('phi-retention-job.mjs') &&
        new RegExp(`table:\\s*'${t}'`).test(stripComments(text, f));
      if (deletesByAge(text, f, t) || phiJob) out.get(t)?.push(f.slice(repoRoot.length + 1));
    }
  }
  return out;
}

/** Files outside the consent stores/routes/anonymizers that read consent state. */
export function consentConsumers(repoRoot: string): string[] {
  // Backend processing code only (the web client and schema contract list are not gates).
  const files = [
    'packages/backend',
    'apps/api-gateway/src',
    'apps/etl-worker/src',
    'workers',
  ].flatMap((d) => listSources(join(repoRoot, d)));
  const owners =
    /(parent-portal\/src\/(in-memory-repository|parent-portal-repository|parent-portal-service|pg-parent-portal-repository|routes|schemas|index)\.ts|students-360\/(store|service|routes|schemas|index)\.ts|privacy\/src\/(domain-anonymizers|tenant-data-registry)\.ts)$/;
  return files
    .filter((f) => !owners.test(f))
    .filter((f) => readsConsent(readFileSync(f, 'utf8'), f))
    .map((f) => f.slice(repoRoot.length + 1));
}

/** Records and withdraws a photo consent for the canary student through the API. */
export async function consentWithdrawal(
  ctx: StackContext,
  seed: SeedResult,
): Promise<{ grant: number; withdraw: number; latestGranted?: boolean; versions: number }> {
  const admin = staffPrincipal(ctx, 'admin');
  const api = ctx.api().as(admin);
  const path = `/api/v1/students/${String(seed.studentId)}/consents`;
  const g = await api.request('PUT', path, { body: { kind: 'data_sharing', granted: true } });
  const w = await api.request('PUT', path, { body: { kind: 'data_sharing', granted: false } });
  const rows = await withPg(ctx.db.bootstrapUrl(), (c) =>
    c.query<{ granted: boolean; valid_to: string | null }>(
      `SELECT granted, valid_to FROM student_consents
        WHERE student_id::text = $1 AND kind = 'data_sharing' ORDER BY version`,
      [seed.studentId],
    ),
  );
  const open = rows.rows.filter((r) => r.valid_to === null);
  return {
    grant: g.status,
    withdraw: w.status,
    ...(open.length === 1 ? { latestGranted: open[0]?.granted } : {}),
    versions: rows.rows.length,
  };
}

/** Canary of a subject prefix (for evidence strings). */
export function fieldsOf(seed: SeedResult, prefix: string): Canary[] {
  return seed.canaries.filter((c) => c.field.startsWith(`${prefix}.`));
}

export { canaryByField };

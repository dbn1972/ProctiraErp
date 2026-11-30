/**
 * Live environment of the compressed year: the stack context, the simulated
 * clock, API clients whose tokens carry the simulated `iat`, a read-only
 * bootstrap Postgres connection for the SQL recomputations, and the state the
 * phases share (ids, the attendance the harness sent, the payments it made).
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import pg from 'pg';

import type {
  ApiResponse,
  Principal,
  ResultsRecorder,
  StackContext,
} from '../../foundation/index.js';
import { ApiClient, TENANTS } from '../../foundation/index.js';

import { buildYear, type YearPlan } from './calendar.js';
import { SimClock } from './clock.js';

export const S = TENANTS.S.id;

export type Role = 'admin' | 'bursar' | 'examinations_officer' | 'timetable_officer';

export interface SampleClass {
  key: string;
  gradeCode: string;
  name: string;
  id: string;
  students: string[];
}

export interface PaymentMade {
  invoiceId: string;
  amountCents: number;
  paidAt: Date;
  status: number;
}

export interface World {
  ctx: StackContext;
  clock: SimClock;
  plan: YearPlan;
  rec: ResultsRecorder;
  span: 'probe' | 'term1' | 'year';
  institutionId: string;
  /** Seeded year the opening rollover starts from (the year before the plan). */
  sourcePeriodId: string;
  /** The simulated year. */
  periodId: string;
  termIds: string[];
  nextPeriodId: string;
  sample: SampleClass[];
  probeClass: SampleClass | null;
  /** Fresh v4-id students enrolled in the first sample class (exam candidates). */
  freshStudents: string[];
  fees: {
    structureId: string;
    classId: string;
    invoices: Array<{ id: string; studentId: string; amountCents: number }>;
    instalments: Array<{ sequence: number; amountCents: number; dueDate: string }>;
    payments: PaymentMade[];
    /** asOf date -> dues report snapshot taken at that month end. */
    snapshots: Map<string, { ym: string; report: unknown }>;
  };
  /** classId -> date -> studentId -> status the harness recorded. */
  sent: Map<string, Map<string, Map<string, string>>>;
  as(role: Role): ApiClient;
  /** Request whose failure throws (setup steps); returns the parsed body. */
  must<T = Record<string, unknown>>(
    r: Promise<ApiResponse>,
    what: string,
    ok?: number[],
  ): Promise<T>;
  q<T extends Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Sets the simulated clock (gateway and harness). */
  at(instant: Date | string): Promise<void>;
  close(): Promise<void>;
}

const SUBS: Record<Role, string> = {
  admin: randomUUID(),
  bursar: randomUUID(),
  examinations_officer: randomUUID(),
  timetable_officer: randomUUID(),
};

export function brief(r: ApiResponse): string {
  return `${r.status} ${r.text.slice(0, 240)}`;
}

export async function createWorld(
  ctx: StackContext,
  rec: ResultsRecorder,
  env: NodeJS.ProcessEnv = process.env,
): Promise<World> {
  const plan = buildYear(env['AITEST_YEAR'] ?? '2027-28');
  const spanRaw = env['AITEST_T06_SPAN'] ?? 'year';
  if (spanRaw !== 'probe' && spanRaw !== 'term1' && spanRaw !== 'year') {
    throw new Error(`AITEST_T06_SPAN must be probe, term1 or year, got ${spanRaw}`);
  }
  const gateway = ctx.state.urls.gateways[0];
  if (!gateway) throw new Error('t06 needs a gateway');
  const clockFile = join(ctx.state.projectDir, 'clock.json');
  const clock = new SimClock(clockFile, async () => {
    const r = await fetch(`${gateway}/health`, { signal: AbortSignal.timeout(10_000) });
    return ((await r.json()) as { timestamp?: string }).timestamp;
  });
  const db = new pg.Client({
    connectionString: ctx.db.bootstrapUrl(),
    application_name: 'proctira-aitest-t06',
  });
  await db.connect();
  await db.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await db.query(sql, params)).rows as T[];
  const api = new ApiClient(gateway, {
    timeoutMs: 120_000,
    mint: (p: Principal) => ctx.tokens.mint(p, { issuedAtSec: clock.nowSec() - 5 }),
  });
  const principal = (role: Role) =>
    ctx.tokens.principal(role, 'S', { sub: SUBS[role], institutions: 'all' });
  // The seeded year with the most ENROLLED students in the main school.
  const [home] = await q<{ institution_id: string; academic_period_id: string }>(
    `SELECT institution_id::text AS institution_id, academic_period_id::text AS academic_period_id
       FROM enrollments WHERE tenant_id = $1 AND status = 'ENROLLED'
      GROUP BY 1, 2 ORDER BY count(DISTINCT class_id) DESC, count(*) DESC LIMIT 1`,
    [S],
  );
  if (!home) throw new Error('no ENROLLED S students');
  return {
    ctx,
    clock,
    plan,
    rec,
    span: spanRaw,
    institutionId: home.institution_id,
    sourcePeriodId: home.academic_period_id,
    periodId: '',
    termIds: [],
    nextPeriodId: '',
    sample: [],
    probeClass: null,
    freshStudents: [],
    fees: {
      structureId: '',
      classId: '',
      invoices: [],
      instalments: [],
      payments: [],
      snapshots: new Map(),
    },
    sent: new Map(),
    as: (role) => api.as(principal(role)),
    async must<T>(r: Promise<ApiResponse>, what: string, ok: number[] = [200, 201]) {
      const res = await r;
      if (!ok.includes(res.status)) throw new Error(`${what} -> ${brief(res)}`);
      return (res.json ?? {}) as T;
    },
    q,
    async at(instant) {
      await clock.set(instant);
    },
    async close() {
      await db.end();
    },
  };
}

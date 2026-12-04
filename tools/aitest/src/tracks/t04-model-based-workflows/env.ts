/**
 * Shared environment for the workflow machines: one API client, principals
 * for tenant S, a read-only bootstrap Postgres client (used only to discover
 * seeded reference data and for table digests, never to change state), and
 * the S reference data every machine builds its entities on.
 */
import { randomUUID } from 'node:crypto';

import pg from 'pg';

import type { ApiClient, ApiResponse, Principal, StackContext } from '../../foundation/index.js';
import { TENANTS } from '../../foundation/index.js';

export const S = TENANTS.S.id;

export interface Placement {
  institutionId: string;
  academicPeriodId: string;
  gradeId: string;
  classId: string;
}

export interface WfEnv {
  ctx: StackContext;
  api: ApiClient;
  db: pg.Client;
  /** Largest S placement (institution, active period, grade) of ENROLLED students, with a run-local class. */
  home: Placement;
  /** A second S institution in the same period and grade, with a run-local class (transfer destination). */
  other: Placement;
  /** Seeded S staff ids (leave requests). */
  staffIds: string[];
  /** Principal of `role` in tenant S; `name` gives a distinct user of the same role. */
  as(role: string, name?: string): Principal;
  /** Client acting as `role` in S. */
  client(role: string, name?: string): ApiClient;
  /** Next unused day offset (per process) for date-bound entities such as leaves. */
  nextDay(): number;
  /** Next unused year (per process) for academic periods created by the promotion machine. */
  nextYear(): number;
  /** A new student enrolled at `home` through the API. */
  freshStudent(tag: string): Promise<{ studentId: string; enrollmentId: string }>;
  q<T extends Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  close(): Promise<void>;
}

export const uid = () => randomUUID().slice(0, 8);

/** YYYY-MM-DD `days` from today (UTC). */
export const isoDay = (days: number) =>
  new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
export const today = () => isoDay(0);

export function bodyId(r: ApiResponse): string | undefined {
  const j = r.json as { id?: unknown; data?: { id?: unknown } } | undefined;
  const id = j?.id ?? j?.data?.id;
  return typeof id === 'string' ? id : undefined;
}

/** Throws with the response when the call did not succeed (entity set-up only). */
export function must(
  r: ApiResponse,
  what: string,
  ok: readonly number[] = [200, 201],
): ApiResponse {
  if (!ok.includes(r.status)) throw new Error(`${what} -> ${r.status} ${r.text.slice(0, 300)}`);
  return r;
}

export function mustId(r: ApiResponse, what: string): string {
  must(r, what);
  const id = bodyId(r);
  if (!id) throw new Error(`${what}: no id in ${r.text.slice(0, 200)}`);
  return id;
}

/** `data` array of a list response (or the body when it is an array). */
export function listOf<T>(r: ApiResponse): T[] {
  const j = r.json as { data?: unknown } | unknown[] | undefined;
  if (Array.isArray(j)) return j as T[];
  const d = (j as { data?: unknown } | undefined)?.data;
  if (Array.isArray(d)) return d as T[];
  const nested = (d as { items?: unknown } | undefined)?.items;
  return Array.isArray(nested) ? (nested as T[]) : [];
}

export async function createWfEnv(ctx: StackContext): Promise<WfEnv> {
  const db = new pg.Client({
    connectionString: ctx.db.bootstrapUrl(),
    application_name: 'proctira-aitest-t04',
  });
  await db.connect();
  await db.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await db.query(sql, params)).rows as T[];
  const placements = await q<{
    institution_id: string;
    academic_period_id: string;
    grade_id: string;
    class_id: string;
  }>(
    `SELECT institution_id::text, academic_period_id::text, grade_id::text, class_id::text
       FROM enrollments
      WHERE tenant_id = $1 AND status = 'ENROLLED' AND class_id IS NOT NULL
      GROUP BY 1, 2, 3, 4 ORDER BY count(*) DESC`,
    [S],
  );
  const toPlacement = (p: (typeof placements)[number]): Placement => ({
    institutionId: p.institution_id,
    academicPeriodId: p.academic_period_id,
    gradeId: p.grade_id,
    classId: p.class_id,
  });
  const first = placements[0];
  if (!first) throw new Error('no ENROLLED S placements');
  const second = placements.find(
    (p) =>
      p.institution_id !== first.institution_id &&
      p.academic_period_id === first.academic_period_id &&
      p.grade_id === first.grade_id,
  );
  if (!second) throw new Error('no second S institution with the same period and grade');
  const staffIds = (
    await q<{ id: string }>(
      `SELECT id::text AS id FROM staff WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY id`,
      [S],
    )
  ).map((r) => r.id);
  const api = ctx.api(0);
  const as = (role: string, name?: string) =>
    ctx.tokens.principal(role, 'S', {
      sub: `aitest-t04-${role}-${name ?? 'a'}`.replace(/[^a-z0-9-]+/gi, '-').toLowerCase(),
    });
  // The seeded classes are over capacity (1100 students in a 40-seat class), so
  // admissions and transfers would be refused for capacity. Each run adds one
  // roomy class per placement through the API.
  const newClass = async (p: Placement, tag: string): Promise<Placement> => ({
    ...p,
    classId: mustId(
      await api.as(as('admin')).post('/api/v1/classes', {
        institutionId: p.institutionId,
        gradeId: p.gradeId,
        academicPeriodId: p.academicPeriodId,
        name: `aitest t04 ${tag} ${uid()}`,
        capacity: 32000,
      }),
      'class create',
    ),
  });
  // Offsets far from today and from other tracks' fixed dates, unique per process.
  let day = 400 + Math.floor(Math.random() * 2000) * 3;
  // Academic years may not overlap: start after every year an earlier run made.
  const [last] = await q<{ y: number | null }>(
    `SELECT max(extract(year FROM end_date))::int AS y FROM academic_periods
      WHERE tenant_id = $1 AND name LIKE 'aitest t04 %'`,
    [S],
  );
  let year = Math.max(2200, (last?.y ?? 0) + 1);
  const home = await newClass(toPlacement(first), 'home');
  const other = await newClass(toPlacement(second), 'other');
  const env: WfEnv = {
    ctx,
    api,
    db,
    home,
    other,
    staffIds,
    as,
    client: (role, name) => api.as(as(role, name)),
    nextDay: () => (day += 3),
    nextYear: () => (year += 2),
    async freshStudent(tag) {
      const admin = env.client('admin');
      const studentId = mustId(
        await admin.post('/api/v1/students', {
          firstName: 'Aitest',
          lastName: `T4${tag}${uid()}`.slice(0, 60),
          dateOfBirth: '2012-03-01',
          gender: 'female',
        }),
        'student create',
      );
      const enrollmentId = mustId(
        await admin.post('/api/v1/enrollments', {
          studentId,
          institutionId: home.institutionId,
          gradeId: home.gradeId,
          classId: home.classId,
          academicPeriodId: home.academicPeriodId,
          enrolledAt: today(),
        }),
        'enrollment create',
      );
      return { studentId, enrollmentId };
    },
    q,
    close: () => db.end(),
  };
  return env;
}

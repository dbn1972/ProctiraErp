/**
 * Plants the t10 canaries through the gateway API in tenant S (synthetic
 * data only):
 * - a rich seeded student (enrolled, with attendance, fees, marks and a
 *   linked guardian principal) is renamed with canary names, national id,
 *   identity document, contacts and a guardian block;
 * - health records for that student (allergy, condition with medication,
 *   special-needs diagnosis, counselling session with case notes);
 * - a seeded staff member is renamed with canary names, identity number,
 *   phone and email;
 * - fresh subjects for the lifecycle checks: a student to erase (with an
 *   allergy), a student under legal hold, and a staff member to erase.
 * Each step is a `seed:<step>` case; later sinks skip what failed to seed.
 */
import {
  withPg,
  type ApiResponse,
  type Principal,
  type ResultsRecorder,
  type StackContext,
} from '../../foundation/index.js';

import { canaryByField, type Canary } from './canary.js';

export interface SeedResult {
  run: string;
  canaries: Canary[];
  studentId?: string;
  /** Guardian principal sub linked to the canary student (positive control). */
  linkedGuardianSub?: string;
  staffId?: string;
  eraseStudentId?: string;
  holdStudentId?: string;
  eraseStaffId?: string;
  healthIds: Record<string, string>;
  /** Fields actually planted (a failed step leaves its fields out). */
  planted: Set<string>;
}

export const STUDENT_PATH = '/api/v1/students';
export const STAFF_PATH = '/api/v1/staff';

/** Staff principal with all institutions of S (health and student routes check scope). */
export function staffPrincipal(ctx: StackContext, role: string, sub?: string): Principal {
  return ctx.tokens.principal(role, 'S', { institutions: 'all', ...(sub ? { sub } : {}) });
}

function idOf(r: ApiResponse): string | undefined {
  const j = r.json as { id?: string; data?: { id?: string } } | undefined;
  return j?.id ?? j?.data?.id;
}

async function call(
  ctx: StackContext,
  p: Principal,
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiResponse> {
  try {
    return await ctx
      .api()
      .as(p)
      .request(method, path, body === undefined ? {} : { body });
  } catch (err) {
    return {
      status: 0,
      headers: {},
      text: err instanceof Error ? err.message : String(err),
      ms: 0,
    };
  }
}

/** Picks the canary student: linked to a guardian principal other than the default one. */
export async function pickSubjects(ctx: StackContext): Promise<{
  studentId?: string;
  linkedGuardianSub?: string;
  staffId?: string;
  counsellorId?: string;
}> {
  const tenantId = ctx.fixtures.tenants.S.id;
  const guardians = ctx.fixtures.principals.guardians.S ?? [];
  const defaultGuardian = guardians[0] ?? '';
  const selfStudents = (ctx.fixtures.principals.students.S ?? []).map((s) => s.studentId);
  return withPg(ctx.db.bootstrapUrl(), async (c) => {
    const st = await c.query<{ id: string; parent: string }>(
      `SELECT s.id::text AS id, p.parent_user_id AS parent
         FROM students s
         JOIN parent_child_links p ON p.student_id = s.id AND p.tenant_id = s.tenant_id
        WHERE s.tenant_id = $1 AND s.deleted_at IS NULL
          AND p.parent_user_id = ANY($2::text[]) AND p.parent_user_id <> $3
          AND NOT (s.id::text = ANY($4::text[]))
          AND NOT EXISTS (SELECT 1 FROM parent_child_links q
                           WHERE q.student_id = s.id AND q.parent_user_id = $3)
        ORDER BY (SELECT count(*) FROM student_attendance a WHERE a.student_id = s.id) DESC, s.id
        LIMIT 1`,
      [tenantId, guardians, defaultGuardian, selfStudents],
    );
    const staff = await c.query<{ id: string }>(
      `SELECT s.id::text AS id FROM staff s
        WHERE s.tenant_id = $1 AND s.deleted_at IS NULL
        ORDER BY (SELECT count(*) FROM staff_assignments a WHERE a.staff_id = s.id) DESC, s.id
        LIMIT 2`,
      [tenantId],
    );
    return {
      ...(st.rows[0] ? { studentId: st.rows[0].id, linkedGuardianSub: st.rows[0].parent } : {}),
      ...(staff.rows[0] ? { staffId: staff.rows[0].id } : {}),
      ...(staff.rows[1] ? { counsellorId: staff.rows[1].id } : {}),
    };
  });
}

export async function seedCanaries(
  ctx: StackContext,
  run: string,
  canaries: Canary[],
  recorder: ResultsRecorder,
): Promise<SeedResult> {
  const v = (f: string) => canaryByField(canaries, f).value;
  const out: SeedResult = { run, canaries, healthIds: {}, planted: new Set() };
  const admin = staffPrincipal(ctx, 'admin');
  const health = staffPrincipal(ctx, 'health_admin');
  const step = (id: string, r: ApiResponse, fields: string[], okStatus = [200, 201]) => {
    const ok = okStatus.includes(r.status);
    recorder.record(`seed:${id}`, ok, {
      detail: ok ? `HTTP ${r.status}` : `HTTP ${r.status} ${r.text.slice(0, 300)}`,
    });
    if (ok) for (const f of fields) out.planted.add(f);
    return ok;
  };

  const picked = await pickSubjects(ctx);
  if (!picked.studentId || !picked.staffId) {
    recorder.record('seed:pick-subjects', false, { detail: JSON.stringify(picked) });
    return out;
  }
  recorder.record('seed:pick-subjects', true, {
    detail: `student ${picked.studentId} (guardian ${String(picked.linkedGuardianSub)}), staff ${picked.staffId}`,
  });
  out.studentId = picked.studentId;
  if (picked.linkedGuardianSub) out.linkedGuardianSub = picked.linkedGuardianSub;
  out.staffId = picked.staffId;

  const stu = await call(ctx, admin, 'PUT', `${STUDENT_PATH}/${picked.studentId}`, {
    firstName: v('student.firstName'),
    lastName: v('student.lastName'),
    nationalId: v('student.nationalId'),
    contacts: [
      { type: 'phone', value: v('student.phone'), isPrimary: true },
      { type: 'address', value: v('student.address'), isPrimary: false },
    ],
    guardians: [
      {
        firstName: v('guardian.name'),
        lastName: 'Aitest',
        relationship: 'mother',
        contactPhone: v('guardian.phone'),
        contactEmail: v('guardian.email'),
      },
    ],
    identityDocuments: [{ type: 'aadhaar', number: v('student.identityDocument') }],
  });
  step('student-profile', stu, [
    'student.firstName',
    'student.lastName',
    'student.nationalId',
    'student.phone',
    'student.address',
    'student.identityDocument',
    'guardian.name',
    'guardian.phone',
    'guardian.email',
  ]);

  const stf = await call(ctx, admin, 'PUT', `${STAFF_PATH}/${picked.staffId}`, {
    firstName: v('staff.firstName'),
    lastName: v('staff.lastName'),
    identityNumber: v('staff.identityNumber'),
    contactPhone: v('staff.phone'),
    contactEmail: v('staff.email'),
  });
  step('staff-profile', stf, [
    'staff.firstName',
    'staff.lastName',
    'staff.identityNumber',
    'staff.phone',
    'staff.email',
  ]);

  const sid = picked.studentId;
  const allergy = await call(ctx, health, 'POST', '/api/v1/health/allergies', {
    studentId: sid,
    allergyType: 'food',
    description: v('health.allergy'),
    severity: 'severe',
    reaction: 'hives',
  });
  if (step('health-allergy', allergy, ['health.allergy']))
    out.healthIds['allergy'] = idOf(allergy) ?? '';
  const cond = await call(ctx, health, 'POST', '/api/v1/health/conditions', {
    studentId: sid,
    conditionName: v('health.condition'),
    conditionType: 'chronic',
    status: 'active',
    medication: v('health.medication'),
  });
  if (step('health-condition', cond, ['health.condition', 'health.medication'])) {
    out.healthIds['condition'] = idOf(cond) ?? '';
  }
  const diag = await call(ctx, health, 'POST', '/api/v1/health/special-needs/diagnoses', {
    studentId: sid,
    diagnosisDate: '2026-06-01',
    diagnosedBy: 'aitest clinician',
    condition: v('health.diagnosis'),
    category: 'learning',
    severity: 'mild',
  });
  if (step('health-diagnosis', diag, ['health.diagnosis']))
    out.healthIds['diagnosis'] = idOf(diag) ?? '';
  const counselling = {
    studentId: sid,
    counsellorId: picked.counsellorId ?? picked.staffId,
    sessionDate: '2026-06-02',
    sessionType: 'individual',
    reason: v('health.counsellingReason'),
    caseNotes: v('health.counsellingNotes'),
    followUpRequired: false,
    status: 'completed',
  };
  let cs = await call(ctx, health, 'POST', '/api/v1/health/counselling/sessions', counselling);
  if (cs.status === 403) {
    cs = await call(
      ctx,
      staffPrincipal(ctx, 'counsellor'),
      'POST',
      '/api/v1/health/counselling/sessions',
      counselling,
    );
  }
  if (step('health-counselling', cs, ['health.counsellingReason', 'health.counsellingNotes'])) {
    out.healthIds['counselling'] = idOf(cs) ?? '';
  }

  // Lifecycle subjects.
  const er = await call(ctx, admin, 'POST', STUDENT_PATH, {
    firstName: v('erase.firstName'),
    lastName: v('erase.lastName'),
    dateOfBirth: '2014-03-15',
    gender: 'female',
    nationalId: v('erase.nationalId'),
    guardians: [
      {
        firstName: 'Aitest',
        lastName: 'Guardian',
        relationship: 'father',
        contactPhone: v('erase.guardianPhone'),
      },
    ],
  });
  if (
    step('erase-student', er, [
      'erase.firstName',
      'erase.lastName',
      'erase.nationalId',
      'erase.guardianPhone',
    ])
  ) {
    const id = idOf(er);
    if (id) {
      out.eraseStudentId = id;
      const a = await call(ctx, health, 'POST', '/api/v1/health/allergies', {
        studentId: id,
        allergyType: 'drug',
        description: v('erase.allergy'),
        severity: 'moderate',
      });
      step('erase-student-allergy', a, ['erase.allergy']);
    }
  }
  const hold = await call(ctx, admin, 'POST', STUDENT_PATH, {
    firstName: v('hold.firstName'),
    lastName: v('hold.lastName'),
    dateOfBirth: '2013-07-21',
    gender: 'male',
  });
  if (step('hold-student', hold, ['hold.firstName', 'hold.lastName'])) {
    const id = idOf(hold);
    if (id) out.holdStudentId = id;
  }
  const es = await call(ctx, admin, 'POST', STAFF_PATH, {
    firstName: v('erasestaff.firstName'),
    lastName: v('erasestaff.lastName'),
    dateOfBirth: '1988-09-09',
    identityNumber: v('erasestaff.identityNumber'),
    contactPhone: v('erasestaff.phone'),
    contactEmail: v('erasestaff.email'),
    position: 'Teacher',
  });
  if (
    step('erase-staff', es, [
      'erasestaff.firstName',
      'erasestaff.lastName',
      'erasestaff.identityNumber',
      'erasestaff.phone',
      'erasestaff.email',
    ])
  ) {
    const id = idOf(es);
    if (id) out.eraseStaffId = id;
  }
  return out;
}

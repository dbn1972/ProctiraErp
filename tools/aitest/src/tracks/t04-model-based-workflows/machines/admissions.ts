/**
 * Admissions → offer → enrolment → promotion → TC/transfer.
 *
 * Sources:
 * - application: APPLICATION_STATUS_TRANSITIONS (packages/backend/registration/src/
 *   registration-service.ts:72); manual "Admissions" (Pending → Under review,
 *   Waitlisted or Rejected; Under review and Waitlisted → Approved or Rejected and
 *   each other; Approved and Rejected are final).
 * - offer: pipeline-service.ts sendOffer (draft only), acceptOffer (sent only,
 *   accepted replays, PRC-M327), declineOffer (not accepted; declined replays).
 * - enrolment: enrollment-service.ts (only ENROLLED may be withdrawn, graduated
 *   or transferred).
 * - promotion: calendar-service.ts rollover (promotes ENROLLED source-period
 *   students one grade up; students already in the target are skipped).
 * - TC: lifecycle-certificate-service.ts (issued → revoked; revoke replays).
 */
import type { ApiResponse } from '../../../foundation/index.js';
import { isoDay, listOf, must, mustId, S, today, uid, type WfEnv } from '../env.js';
import type { Machine } from '../model.js';

// admissions_officer needs an area-scoped role assignment (403 "within the requested area scope");
// the tenant administrator runs the admissions steps.
const ADM = 'admin';
// registrar has no 'read' on 'student' in the gateway registry, so the
// enrolment, TC and promotion steps also run as the tenant administrator.
const REG = 'admin';

interface AppEntity {
  applicationId: string;
  quota: string;
}

async function newApplication(env: WfEnv, tag: string, seats = 1000): Promise<AppEntity> {
  const api = env.client(ADM);
  const quota = `AIT4-${uid()}`;
  const { institutionId, academicPeriodId, gradeId } = env.home;
  must(
    await api.put('/api/v1/admissions/seat-matrix', {
      institutionId,
      academicPeriodId,
      gradeId,
      quota,
      seats,
    }),
    'seat matrix',
  );
  const enquiryId = mustId(
    await api.post('/api/v1/admissions/enquiries', {
      institutionId,
      academicPeriodId,
      gradeId,
      quota,
      firstName: 'Aitest',
      lastName: `T4${tag}${uid()}`,
      dateOfBirth: '2019-06-15',
      gender: 'male',
      guardianName: 'Aitest Guardian',
      guardianPhone: '+910000000000',
      guardianEmail: `aitest-t04-${uid()}@proctira-aitest.test`,
    }),
    'enquiry',
  );
  const conv = must(
    await api.post(`/api/v1/admissions/enquiries/${enquiryId}/convert`, {}),
    'convert enquiry',
  );
  const applicationId = (conv.json as { application?: { id?: string } }).application?.id;
  if (!applicationId) throw new Error(`convert: no application in ${conv.text.slice(0, 200)}`);
  return { applicationId, quota };
}

interface Bundle {
  application?: { status?: string };
  offers?: Array<{ id: string; status: string; enrolledStudentId?: string | null }>;
}

async function bundle(env: WfEnv, applicationId: string): Promise<Bundle> {
  const r = await env.client(ADM).get(`/api/v1/admissions/applications/${applicationId}`);
  if (r.status !== 200) return {};
  return (r.json as Bundle) ?? {};
}

const setStatus =
  (status: string) =>
  (env: WfEnv, e: AppEntity, as: Parameters<WfEnv['api']['as']>[0]): Promise<ApiResponse> =>
    env.api.as(as).post(`/api/v1/registrations/applications/${e.applicationId}/status`, {
      status,
      remarks: `aitest t04 ${status}`,
    });

const APP_SRC = 'code registration-service.ts:72 + manual Admissions (status table)';

export const applicationMachine: Machine<AppEntity, WfEnv> = {
  id: 'admission-application',
  family: 'admissions',
  module: 'registration',
  title: 'Admission application status (staff review)',
  states: ['pending', 'under_review', 'waitlisted', 'approved', 'rejected'],
  initial: 'pending',
  tables: ['admission_applications', 'admission_offers'],
  create: (env) => newApplication(env, 'App'),
  read: async (env, e) => (await bundle(env, e.applicationId)).application?.status ?? 'missing',
  transitions: [
    {
      name: 'review',
      from: ['pending', 'waitlisted'],
      to: 'under_review',
      role: ADM,
      deniedRole: 'student',
      source: APP_SRC,
      fire: setStatus('under_review'),
    },
    {
      name: 'waitlist',
      from: ['pending', 'under_review'],
      to: 'waitlisted',
      role: ADM,
      deniedRole: 'student',
      source: APP_SRC,
      fire: setStatus('waitlisted'),
    },
    {
      name: 'approve',
      from: ['under_review', 'waitlisted'],
      to: 'approved',
      role: ADM,
      deniedRole: 'student',
      source: APP_SRC,
      fire: setStatus('approved'),
    },
    {
      name: 'reject',
      from: ['pending', 'under_review', 'waitlisted'],
      to: 'rejected',
      role: ADM,
      deniedRole: 'student',
      source: APP_SRC,
      fire: setStatus('rejected'),
    },
    {
      // An offer (which on acceptance enrols the child) must not be made on a
      // rejected application: the manual calls Rejected final. Offers on
      // open applications are allowed (the manual's offer task does not
      // require approval first).
      name: 'draft-offer',
      from: ['pending', 'under_review', 'waitlisted', 'approved'],
      to: {
        pending: 'pending',
        under_review: 'under_review',
        waitlisted: 'waitlisted',
        approved: 'approved',
      },
      role: ADM,
      deniedRole: 'student',
      source: 'manual Admissions (Rejected is final; Draft offer task); code createOffer',
      observe: async (env, e) => String((await bundle(env, e.applicationId)).offers?.length ?? 0),
      fire: (env, e, as) =>
        env.api.as(as).post('/api/v1/admissions/offers', {
          applicationId: e.applicationId,
          classId: env.home.classId,
          feeAmount: 0,
        }),
    },
  ],
};

interface OfferEntity extends AppEntity {
  offerId: string;
}

async function newOffer(env: WfEnv, tag: string): Promise<OfferEntity> {
  const app = await newApplication(env, tag);
  const offerId = mustId(
    await env.client(ADM).post('/api/v1/admissions/offers', {
      applicationId: app.applicationId,
      classId: env.home.classId,
      feeAmount: 0,
    }),
    'offer create',
  );
  return { ...app, offerId };
}

async function offerOf(env: WfEnv, e: OfferEntity) {
  return (await bundle(env, e.applicationId)).offers?.find((o) => o.id === e.offerId);
}

const offerAction =
  (action: 'send' | 'accept' | 'decline') =>
  (env: WfEnv, e: OfferEntity, as: Parameters<WfEnv['api']['as']>[0]) =>
    env.api.as(as).post(`/api/v1/admissions/offers/${e.offerId}/${action}`, {});

export const offerMachine: Machine<OfferEntity, WfEnv> = {
  id: 'admission-offer',
  family: 'admissions',
  module: 'registration',
  title: 'Admission offer (draft → sent → accepted/declined; accept enrols)',
  states: ['draft', 'sent', 'accepted', 'declined'],
  initial: 'draft',
  tables: ['admission_offers', 'enrollments', 'students'],
  untested: [
    {
      name: 'expire',
      reason:
        'sent → expired happens on read once expiresAt passes (expireOnRead); expiresAt must be in the future at creation, so it needs a clock and is not fired through the API',
    },
  ],
  create: (env) => newOffer(env, 'Off'),
  read: async (env, e) => (await offerOf(env, e))?.status ?? 'missing',
  transitions: [
    {
      name: 'send',
      from: ['draft'],
      to: 'sent',
      role: ADM,
      deniedRole: 'student',
      source: 'code pipeline-service.ts sendOffer (draft only)',
      fire: offerAction('send'),
    },
    {
      name: 'accept',
      from: ['sent'],
      to: 'accepted',
      noopFrom: ['accepted'],
      role: ADM,
      deniedRole: 'student',
      source: 'code pipeline-service.ts acceptOffer (sent only, PRC-M327; accepted replays)',
      fire: offerAction('accept'),
    },
    {
      name: 'decline',
      from: ['draft', 'sent'],
      to: 'declined',
      noopFrom: ['declined'],
      role: ADM,
      deniedRole: 'student',
      source: 'code pipeline-service.ts declineOffer (never an accepted offer; declined replays)',
      fire: offerAction('decline'),
    },
  ],
};

// ─── Enrolment (created through the admissions path) ─────────────────────────

interface EnrolEntity {
  studentId: string;
  enrollmentId: string;
}

/** Enquiry → application → offer → send → accept: the accepted offer's enrolment. */
export async function admittedStudent(env: WfEnv, tag: string): Promise<EnrolEntity> {
  const offer = await newOffer(env, tag);
  const api = env.client(ADM);
  must(await api.post(`/api/v1/admissions/offers/${offer.offerId}/send`, {}), 'offer send');
  const acc = must(
    await api.post(`/api/v1/admissions/offers/${offer.offerId}/accept`, {}),
    'offer accept',
  );
  const studentId = (acc.json as { enrolledStudentId?: string }).enrolledStudentId;
  if (!studentId) throw new Error(`accept: no enrolledStudentId in ${acc.text.slice(0, 200)}`);
  const list = must(
    await env.client(REG).get('/api/v1/enrollments', { query: { studentId } }),
    'enrollment list',
  );
  const row = listOf<{ id: string; status: string }>(list)[0];
  if (!row) throw new Error(`accepted offer enrolled no row: ${list.text.slice(0, 200)}`);
  return { studentId, enrollmentId: row.id };
}

async function enrollmentStatus(env: WfEnv, id: string): Promise<string> {
  const r = await env.client(REG).get(`/api/v1/enrollments/${id}`);
  if (r.status !== 200) return `http-${r.status}`;
  const j = r.json as { status?: string; data?: { status?: string } };
  return j.status ?? j.data?.status ?? 'missing';
}

const setEnrollment =
  (status: 'WITHDRAWN' | 'GRADUATED') =>
  (env: WfEnv, e: EnrolEntity, as: Parameters<WfEnv['api']['as']>[0]) =>
    env.api.as(as).post(`/api/v1/enrollments/${e.enrollmentId}/status`, {
      status,
      reason: `aitest t04 ${status.toLowerCase()}`,
      effectiveDate: today(),
    });

const transfer = (env: WfEnv, e: EnrolEntity, as: Parameters<WfEnv['api']['as']>[0]) =>
  env.api.as(as).post('/api/v1/enrollments/transfer', {
    studentId: e.studentId,
    sourceEnrollmentId: e.enrollmentId,
    destinationInstitutionId: env.other.institutionId,
    destinationGradeId: env.other.gradeId,
    destinationClassId: env.other.classId,
    academicPeriodId: env.other.academicPeriodId,
    transferDate: today(),
    reason: 'aitest t04 transfer',
  });

const ENR_SRC = 'code enrollment-service.ts (only ENROLLED changes status)';

export const enrolmentMachine: Machine<EnrolEntity, WfEnv> = {
  id: 'enrolment',
  family: 'admissions',
  module: 'student',
  title: 'Enrolment from an accepted offer: withdraw, graduate, transfer',
  states: ['ENROLLED', 'WITHDRAWN', 'GRADUATED', 'TRANSFERRED'],
  initial: 'ENROLLED',
  tables: ['enrollments', 'enrollment_history', 'transfer_records'],
  create: (env) => admittedStudent(env, 'Enr'),
  read: (env, e) => enrollmentStatus(env, e.enrollmentId),
  transitions: [
    {
      name: 'withdraw',
      from: ['ENROLLED'],
      to: 'WITHDRAWN',
      role: REG,
      deniedRole: 'student',
      source: ENR_SRC,
      fire: setEnrollment('WITHDRAWN'),
    },
    {
      name: 'graduate',
      from: ['ENROLLED'],
      to: 'GRADUATED',
      role: REG,
      deniedRole: 'student',
      source: ENR_SRC,
      fire: setEnrollment('GRADUATED'),
    },
    {
      name: 'transfer',
      from: ['ENROLLED'],
      to: 'TRANSFERRED',
      role: REG,
      deniedRole: 'student',
      source: `${ENR_SRC}; transferStudent`,
      fire: transfer,
    },
  ],
};

// ─── Transfer / leaving certificate ──────────────────────────────────────────

interface TcEntity extends EnrolEntity {
  /** Latest transfer certificate issued through the machine. */
  certId?: string;
}

interface Cert {
  id: string;
  type: string;
  status: string;
  issuedAt?: string;
}

async function certificates(env: WfEnv, studentId: string): Promise<Cert[]> {
  const r = await env.client(REG).get(`/api/v1/students/${studentId}/certificates`);
  return r.status === 200 ? listOf<Cert>(r) : [];
}

const TC_SRC =
  'domain rule: a transfer certificate is issued when the student leaves (no code or manual rule); one valid TC at a time';

export const certificateMachine: Machine<TcEntity, WfEnv> = {
  id: 'transfer-certificate',
  family: 'admissions',
  module: 'student',
  title: 'Transfer certificate (TC) after leaving: issue, revoke, reissue',
  states: ['enrolled', 'left', 'tc-issued', 'tc-revoked'],
  initial: 'enrolled',
  tables: ['student_lifecycle_certificates', 'enrollments'],
  create: (env) => env.freshStudent('Tc'),
  read: async (env, e) => {
    const tcs = (await certificates(env, e.studentId)).filter((c) => c.type === 'transfer');
    if (tcs.some((c) => c.status === 'issued')) return 'tc-issued';
    if (tcs.some((c) => c.status === 'revoked')) return 'tc-revoked';
    const st = await enrollmentStatus(env, e.enrollmentId);
    return st === 'ENROLLED' ? 'enrolled' : 'left';
  },
  transitions: [
    {
      name: 'withdraw',
      from: ['enrolled'],
      to: 'left',
      role: REG,
      source: ENR_SRC,
      fire: setEnrollment('WITHDRAWN'),
    },
    {
      name: 'issue-tc',
      from: ['left', 'tc-revoked'],
      to: { left: 'tc-issued', 'tc-revoked': 'tc-issued' },
      role: REG,
      deniedRole: 'student',
      source: TC_SRC,
      fire: async (env, e, as) => {
        const r = await env.api.as(as).post(`/api/v1/students/${e.studentId}/certificates`, {
          type: 'transfer',
          remarks: 'aitest t04',
        });
        const id = (r.json as { id?: string } | undefined)?.id;
        if (r.status === 201 && id) e.certId = id;
        return r;
      },
    },
    {
      name: 'revoke-tc',
      from: ['tc-issued'],
      to: 'tc-revoked',
      noopFrom: ['tc-revoked'],
      // Before any TC exists there is nothing to revoke: 404 is the refusal.
      refusal: [400, 404, 409, 422],
      role: REG,
      deniedRole: 'student',
      source: 'code lifecycle-certificate-service.ts revoke (revoked replays)',
      fire: async (env, e, as) => {
        // Revoke the latest TC (or a non-existent one before any was issued).
        const id =
          e.certId ??
          (await certificates(env, e.studentId)).find((c) => c.type === 'transfer')?.id ??
          '00000000-0000-4000-8000-0000000000f4';
        return env.api.as(as).post(`/api/v1/students/certificates/${id}/revoke`, {
          reason: 'aitest t04 revoke',
        });
      },
    },
  ],
};

// ─── Promotion (year rollover) ───────────────────────────────────────────────

interface PromoEntity {
  sourcePeriodId: string;
  targetPeriodId: string;
  studentId: string;
  enrollmentId: string;
  nextGradeId: string;
}

async function newPeriod(env: WfEnv, year: number, tag: string) {
  return mustId(
    await env.client('admin').post('/api/v1/academic-periods', {
      name: `aitest t04 ${tag} ${year}`,
      code: `AIT4-${tag}-${year}-${uid()}`,
      startDate: `${year}-04-01`,
      endDate: `${year + 1}-03-31`,
      kind: 'year',
    }),
    `academic period ${year}`,
  );
}

async function newSection(env: WfEnv, academicPeriodId: string, gradeId: string, tag: string) {
  return mustId(
    await env.client('admin').post('/api/v1/classes', {
      institutionId: env.home.institutionId,
      gradeId,
      academicPeriodId,
      name: `A ${tag} ${uid()}`,
      capacity: 100,
    }),
    `class ${tag}`,
  );
}

/**
 * A student ENROLLED in section A of the home grade in a new source year. With
 * `targetSection` the next year also has section A of the next grade (what a
 * school sets up, or what rollover clones when the source year has that
 * grade); without it the promoted student has no section to go to.
 */
async function promoEntity(env: WfEnv, targetSection: boolean): Promise<PromoEntity> {
  const grades = await env.q<{ id: string; order: number }>(
    `SELECT id::text, "order" FROM grades WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY "order"`,
    [S],
  );
  const at = grades.findIndex((g) => g.id === env.home.gradeId);
  const next = at >= 0 ? grades.find((g) => g.order === grades[at]!.order + 1) : undefined;
  if (!next) throw new Error(`home grade ${env.home.gradeId} has no successor grade`);
  const year = env.nextYear();
  const sourcePeriodId = await newPeriod(env, year, 'src');
  const targetPeriodId = await newPeriod(env, year + 1, 'dst');
  const sourceClassId = await newSection(env, sourcePeriodId, env.home.gradeId, 'src');
  if (targetSection) await newSection(env, targetPeriodId, next.id, 'dst');
  const admin = env.client('admin');
  const studentId = mustId(
    await admin.post('/api/v1/students', {
      firstName: 'Aitest',
      lastName: `T4Promo${uid()}`,
      dateOfBirth: '2012-03-01',
      gender: 'male',
    }),
    'student create',
  );
  const enrollmentId = mustId(
    await admin.post('/api/v1/enrollments', {
      studentId,
      institutionId: env.home.institutionId,
      gradeId: env.home.gradeId,
      classId: sourceClassId,
      academicPeriodId: sourcePeriodId,
      enrolledAt: `${year}-04-01`,
    }),
    'source enrollment',
  );
  return { sourcePeriodId, targetPeriodId, studentId, enrollmentId, nextGradeId: next.id };
}

const rollover =
  (dryRun: boolean) => (env: WfEnv, e: PromoEntity, as: Parameters<WfEnv['api']['as']>[0]) =>
    env.api.as(as).post(`/api/v1/academic-periods/${e.sourcePeriodId}/rollover`, {
      targetPeriodId: e.targetPeriodId,
      institutionId: env.home.institutionId,
      promoteEnrollments: true,
      dryRun,
      idempotencyKey: `aitest-t04-${uid()}`,
    });

async function promoState(env: WfEnv, e: PromoEntity): Promise<string> {
  const r = await env.client(REG).get('/api/v1/enrollments', {
    query: { studentId: e.studentId, pageSize: '50' },
  });
  const rows = listOf<{ academicPeriodId: string; status: string; gradeId: string }>(r);
  const target = rows.find((x) => x.academicPeriodId === e.targetPeriodId);
  if (target)
    return target.gradeId === e.nextGradeId && target.status === 'ENROLLED'
      ? 'promoted'
      : `target-${target.status}-${target.gradeId}`;
  const src = rows.find((x) => x.academicPeriodId === e.sourcePeriodId);
  if (!src) return 'missing';
  if (src.status === 'ENROLLED') return 'enrolled';
  return src.status === 'WITHDRAWN' ? 'withdrawn' : `source-${src.status}`;
}

const PROMO_SRC =
  'code calendar-service.ts rollover (only ENROLLED source rows promote, one grade up; students already in the target are skipped; ladder problems refuse the whole run, PRC-M280); manual Academic periods (Execute rollover)';

const previewTransition = {
  name: 'preview',
  role: 'admin',
  deniedRole: 'teacher',
  source: 'code calendar-service.ts rollover (dryRun writes nothing)',
  fire: rollover(true),
};

const withdrawBeforeRollover = (
  env: WfEnv,
  e: PromoEntity,
  as: Parameters<WfEnv['api']['as']>[0],
) =>
  env.api.as(as).post(`/api/v1/enrollments/${e.enrollmentId}/status`, {
    status: 'WITHDRAWN',
    reason: 'aitest t04 withdraw before rollover',
    effectiveDate: isoDay(0),
  });

export const promotionMachine: Machine<PromoEntity, WfEnv> = {
  id: 'promotion',
  family: 'admissions',
  module: 'institution',
  title:
    'Year-end promotion of one student by rollover (next year has a section of the next grade)',
  states: ['enrolled', 'withdrawn', 'promoted'],
  initial: 'enrolled',
  tables: ['enrollments'],
  create: (env) => promoEntity(env, true),
  read: promoState,
  transitions: [
    {
      ...previewTransition,
      from: ['enrolled', 'withdrawn', 'promoted'],
      to: { enrolled: 'enrolled', withdrawn: 'withdrawn', promoted: 'promoted' },
    },
    {
      name: 'promote',
      from: ['enrolled'],
      to: 'promoted',
      noopFrom: ['promoted'],
      batch: true,
      role: 'admin',
      deniedRole: 'teacher',
      source: PROMO_SRC,
      fire: rollover(false),
    },
    {
      // After promotion the source-period row stays ENROLLED (rollover only
      // adds the target row), so withdrawing it once is allowed and the
      // student stays promoted; a replay is refused. The model treats it as
      // a no-op on the promotion state.
      name: 'withdraw',
      from: ['enrolled'],
      to: 'withdrawn',
      noopFrom: ['promoted'],
      role: REG,
      source: ENR_SRC,
      fire: withdrawBeforeRollover,
    },
  ],
};

/**
 * The same student with no section of the next grade in the next year. The
 * target enrolment cannot be written (enrollments_enrolled_requires_class), so
 * the run must be refused as a whole with a business error, or the student
 * skipped, and nothing written. Never a 500.
 */
export const promotionNoSectionMachine: Machine<PromoEntity, WfEnv> = {
  id: 'promotion-no-section',
  family: 'admissions',
  module: 'institution',
  title: 'Year-end promotion when the next year has no section of the next grade',
  states: ['enrolled', 'withdrawn'],
  initial: 'enrolled',
  // Not classes: rollover clones the source sections into the target year.
  tables: ['enrollments'],
  create: (env) => promoEntity(env, false),
  read: promoState,
  transitions: [
    {
      ...previewTransition,
      from: ['enrolled', 'withdrawn'],
      to: { enrolled: 'enrolled', withdrawn: 'withdrawn' },
    },
    {
      name: 'promote',
      from: [],
      to: 'enrolled',
      refusal: [200, 201, 400, 409, 422],
      role: 'admin',
      source: `${PROMO_SRC}; enrollments_enrolled_requires_class (an ENROLLED row needs a class)`,
      fire: rollover(false),
    },
    {
      name: 'withdraw',
      from: ['enrolled'],
      to: 'withdrawn',
      role: REG,
      source: ENR_SRC,
      fire: withdrawBeforeRollover,
    },
  ],
};

export const admissionsMachines = [
  applicationMachine,
  offerMachine,
  enrolmentMachine,
  certificateMachine,
  promotionMachine,
  promotionNoSectionMachine,
];

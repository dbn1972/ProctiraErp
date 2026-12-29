/**
 * PRT-T10-5: a student promoted by an earlier year rollover keeps the source-year
 * enrolment ENROLLED (rollover only creates the target row). When the student later
 * graduates, the transfer certificate must look at the latest enrolment, not at any
 * ENROLLED row (AIT-T04-008 still refuses while the latest enrolment is active).
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { InMemoryEnrollmentRepository } from '../enrollment/in-memory-enrollment-repository.js';
import { InMemoryStudentRepository } from '../in-memory-repository.js';
import { studentPlugin } from '../student-plugin.js';
import { InMemoryLifecycleCertificateRepository } from './in-memory-repository.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const STUDENT = '22222222-2222-4222-8222-222222222222';
const INSTITUTION = '33333333-3333-4333-8333-333333333333';
const AY1 = '44444444-4444-4444-8444-444444444401';
const AY2 = '44444444-4444-4444-8444-444444444402';

type Row = {
  period: string;
  status: 'ENROLLED' | 'GRADUATED' | 'WITHDRAWN' | 'TRANSFERRED';
  enrolledAt: string;
};

async function buildApp(rows: Row[]): Promise<FastifyInstance> {
  const enrollments = new InMemoryEnrollmentRepository();
  for (const [i, row] of rows.entries()) {
    await enrollments.createEnrollment({
      id: `55555555-5555-4555-8555-00000000000${i}`,
      tenantId: TENANT,
      studentId: STUDENT,
      institutionId: INSTITUTION,
      gradeId: `66666666-6666-4666-8666-00000000000${i}`,
      classId: null,
      academicPeriodId: row.period,
      status: row.status,
      enrolledAt: new Date(row.enrolledAt),
      exitedAt: row.status === 'ENROLLED' ? null : new Date('2029-03-31'),
    });
  }
  const app = Fastify({ logger: false });
  app.addHook('onRequest', async (request) => {
    (request as { user?: unknown }).user = {
      sub: 'registrar-1',
      tenantId: TENANT,
      roles: ['school_admin'],
    };
  });
  await app.register(studentPlugin, {
    repository: new InMemoryStudentRepository(),
    enrollmentRepository: enrollments,
    lifecycleCertificateRepository: new InMemoryLifecycleCertificateRepository(),
    registerEnrollmentAndImport: false,
  });
  await app.ready();
  return app;
}

describe('PRT-T10-5 transfer certificate after a rollover', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('issues a transfer certificate when the latest enrolment is GRADUATED and an older rollover source row is still ENROLLED', async () => {
    app = await buildApp([
      // Source row of the first rollover: left ENROLLED by calendar-service.
      { period: AY1, status: 'ENROLLED', enrolledAt: '2027-04-01' },
      // Target row of the first rollover, graduated by the second rollover.
      { period: AY2, status: 'GRADUATED', enrolledAt: '2028-04-01' },
    ]);
    const res = await app.inject({
      method: 'POST',
      url: `/students/${STUDENT}/certificates`,
      payload: { type: 'transfer' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ type: 'transfer', status: 'issued' });
  });

  it('still refuses (AIT-T04-008) while the latest enrolment is ENROLLED', async () => {
    app = await buildApp([
      { period: AY1, status: 'GRADUATED', enrolledAt: '2027-04-01' },
      { period: AY2, status: 'ENROLLED', enrolledAt: '2028-04-01' },
    ]);
    const res = await app.inject({
      method: 'POST',
      url: `/students/${STUDENT}/certificates`,
      payload: { type: 'transfer' },
    });
    expect(res.statusCode).toBe(422);
  });
});

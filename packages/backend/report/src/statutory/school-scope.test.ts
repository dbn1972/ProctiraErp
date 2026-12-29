/**
 * PR-A review S-1: statutory reports honour the PRC-H004 school (institution)
 * scope. A school-bound principal or accountant (token `institutions: [A]`,
 * no board/tenant admin role) gets 404, and no run row is written, for school
 * B's institutionId, classId or studentId; it cannot list or open B's
 * statutory runs and artifacts on the statutory or catalogue routes. A board or
 * tenant admin, or a principal without an institution list, still reaches both.
 *
 * Data access is a fake tenant client; the live suite covers the SQL.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryReportBlobStore } from '../blob-store.js';
import { reportCataloguePlugin } from '../catalogue-plugin.js';
import { InMemoryReportStore } from '../report-store.js';
import { fakePg } from './fake-pg.test-helper.js';

const TENANT = '00000000-0000-4000-8000-00000000a0a1';
const INST_A = '00000000-0000-4000-8000-0000000000a1';
const INST_B = '00000000-0000-4000-8000-0000000000b1';
const CLASS_A = '00000000-0000-4000-8000-0000000000a2';
const CLASS_B = '00000000-0000-4000-8000-0000000000b2';
const STUDENT_A = '00000000-0000-4000-8000-0000000000a3';
const STUDENT_B = '00000000-0000-4000-8000-0000000000b3';
const AP = '00000000-0000-4000-8000-0000000000d1';

const institutionOf: Record<string, string> = {
  [CLASS_A]: INST_A,
  [CLASS_B]: INST_B,
  [STUDENT_A]: INST_A,
  [STUDENT_B]: INST_B,
};

function institutionRow(id: string) {
  return {
    id,
    name: id === INST_A ? 'School A' : 'School B',
    code: id === INST_A ? 'UA' : 'UB',
    type: 'SCHOOL',
    sector: 'PRIVATE',
    ownership: 'PRIVATE',
    custom_data: { pmPoshanEligibleGradeCodes: ['G8'] },
    board_code: 'CBSE',
    board_name: 'CBSE',
  };
}

vi.mock('./fetch.js', () => ({
  withStatutoryClient: async (
    _tenantId: string,
    _key: string,
    fn: (c: ReturnType<typeof fakePg>) => Promise<unknown>,
  ) =>
    fn(
      fakePg([
        {
          match: /FROM institutions i/,
          rows: (values) => {
            const ids = Array.isArray(values[1]) ? (values[1] as string[]) : [values[1] as string];
            return ids.filter((id) => id === INST_A || id === INST_B).map(institutionRow);
          },
        },
        {
          match: /FROM academic_periods/,
          rows: () => [{ name: 'AY', start: '2026-04-01', end: '2027-03-31' }],
        },
        {
          // Any single-class lookup by id (register class, tuition class scope).
          match: /FROM classes c[\s\S]*c\.id = \$2::uuid/,
          rows: (values) => {
            const id = values[1] as string;
            const inst = institutionOf[id];
            return inst ? [{ id, name: '8-A', institution_id: inst, grade_name: 'Grade 8' }] : [];
          },
        },
        {
          // The tuition student-scope lookup: the student's enrollment schools.
          match: /FROM enrollments e\s+WHERE e\.tenant_id = \$1 AND e\.student_id = \$2::uuid/,
          rows: (values) => {
            const inst = institutionOf[values[1] as string];
            return inst ? [{ institution_id: inst }] : [];
          },
        },
      ]),
    ),
}));

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

interface Caller {
  sub: string;
  roles: string[];
  institutions?: unknown;
}

async function setup() {
  const store = new InMemoryReportStore();
  const caller: { current: Caller } = { current: { sub: 'admin-1', roles: ['admin'] } };
  const app = Fastify();
  apps.push(app);
  app.decorateRequest('user', undefined);
  app.addHook('onRequest', async (request) => {
    const c = caller.current;
    (request as typeof request & { user: unknown }).user = {
      sub: c.sub,
      tenantId: TENANT,
      roles: c.roles.map((roleId) => ({ roleId, roleName: roleId })),
      ...(c.institutions !== undefined ? { institutions: c.institutions } : {}),
    };
  });
  await app.register(reportCataloguePlugin, {
    store,
    blobStore: new InMemoryReportBlobStore(),
    disableScheduler: true,
  });
  await app.ready();
  const as = (c: Caller) => {
    caller.current = c;
  };
  const generate = (payload: unknown) =>
    app.inject({ method: 'POST', url: '/reports/statutory/generate', payload });
  return { app, store, as, generate };
}

const PRINCIPAL_A: Caller = { sub: 'principal-a', roles: ['principal'], institutions: [INST_A] };
const ACCOUNTANT_A: Caller = { sub: 'acct-a', roles: ['accountant'], institutions: [INST_A] };
const PRINCIPAL_B: Caller = { sub: 'principal-b', roles: ['principal'], institutions: [INST_B] };

/** Every school-B request on the four reports (ids only differ by school). */
function requestsFor(school: 'A' | 'B') {
  const inst = school === 'A' ? INST_A : INST_B;
  const cls = school === 'A' ? CLASS_A : CLASS_B;
  const student = school === 'A' ? STUDENT_A : STUDENT_B;
  const fy = { financialYear: '2026-27' };
  return {
    attendance: [
      {
        reportKey: 'attendance_register_monthly',
        format: 'CSV',
        filters: { classId: cls, month: '2026-11' },
      },
    ],
    udise: [
      {
        reportKey: 'udise_plus_dcf',
        format: 'XLSX',
        filters: { institutionId: inst, academicPeriodId: AP },
      },
    ],
    poshan: [
      {
        reportKey: 'pm_poshan_meal_counts',
        format: 'CSV',
        filters: { institutionId: inst, month: '2026-11' },
      },
    ],
    tuition: [
      {
        reportKey: 'tuition_fee_certificate',
        format: 'CSV',
        filters: { ...fy, institutionId: inst },
      },
      { reportKey: 'tuition_fee_certificate', format: 'CSV', filters: { ...fy, classId: cls } },
      {
        reportKey: 'tuition_fee_certificate',
        format: 'CSV',
        filters: { ...fy, studentId: student },
      },
    ],
  };
}

function all(school: 'A' | 'B') {
  const r = requestsFor(school);
  return [...r.attendance, ...r.udise, ...r.poshan, ...r.tuition];
}

describe('statutory reports: school scope (PR-A review S-1)', () => {
  it("a school-bound principal gets 404 and no run row for school B's ids on all four reports", async () => {
    const { store, as, generate } = await setup();
    as(PRINCIPAL_A);
    for (const body of all('B')) {
      const res = await generate(body);
      expect(res.statusCode, `${body.reportKey} ${JSON.stringify(body.filters)}`).toBe(404);
      expect(JSON.stringify(res.json())).not.toContain('School B');
    }
    expect(await store.listRuns(TENANT)).toEqual([]);
    // Own school still works.
    for (const body of all('A')) {
      const res = await generate(body);
      expect(res.statusCode, `${body.reportKey} ${JSON.stringify(body.filters)}`).toBe(201);
    }
  });

  it("a school-bound accountant gets 404 and no run row for school B's tuition certificate", async () => {
    const { store, as, generate } = await setup();
    as(ACCOUNTANT_A);
    for (const body of requestsFor('B').tuition) {
      const res = await generate(body);
      expect(res.statusCode, JSON.stringify(body.filters)).toBe(404);
    }
    expect(await store.listRuns(TENANT)).toEqual([]);
    for (const body of requestsFor('A').tuition) {
      expect((await generate(body)).statusCode, JSON.stringify(body.filters)).toBe(201);
    }
  });

  it('a malformed institutions claim binds the caller to no school (fail closed)', async () => {
    const { store, as, generate } = await setup();
    as({ sub: 'principal-x', roles: ['principal'], institutions: 'not-a-list' });
    for (const body of all('A')) {
      expect((await generate(body)).statusCode, body.reportKey).toBe(404);
    }
    expect(await store.listRuns(TENANT)).toEqual([]);
  });

  it('a board or tenant admin, or a principal without an institution list, reaches both schools', async () => {
    const { as, generate } = await setup();
    for (const caller of [
      { sub: 'board-1', roles: ['principal', 'board_admin'], institutions: [INST_A] },
      { sub: 'tenant-1', roles: ['principal', 'tenant_admin'], institutions: [INST_A] },
      { sub: 'admin-1', roles: ['admin'] },
      { sub: 'principal-t', roles: ['principal'] },
    ]) {
      as(caller);
      for (const body of all('B')) {
        expect((await generate(body)).statusCode, `${caller.sub} ${body.reportKey}`).toBe(201);
      }
    }
  });

  it("a school-bound principal cannot list or open school B's statutory runs and artifacts", async () => {
    const { app, as, generate } = await setup();
    as(PRINCIPAL_B);
    const gen = await generate(requestsFor('B').attendance[0]);
    expect(gen.statusCode).toBe(201);
    const run = gen.json() as { artifactId: string; downloadUrl: string };
    const download = run.downloadUrl.replace('/api/v1', '');
    const token = download.split('token=')[1]!;

    as(PRINCIPAL_A);
    const listed = (await app.inject({ method: 'GET', url: '/reports/statutory/runs' })).json() as {
      meta: { totalItems: number };
    };
    expect(listed.meta.totalItems).toBe(0);
    expect(
      (await app.inject({ method: 'GET', url: `/reports/statutory/artifacts/${run.artifactId}` }))
        .statusCode,
    ).toBe(404);
    expect((await app.inject({ method: 'GET', url: download })).statusCode).toBe(404);
    // Catalogue routes do not open the statutory artifact either.
    const catalogueRuns = (await app.inject({ method: 'GET', url: '/reports/runs' })).json() as {
      data: unknown[];
    };
    expect(catalogueRuns.data).toEqual([]);
    expect(
      (await app.inject({ method: 'GET', url: `/reports/artifacts/${run.artifactId}` })).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/reports/artifacts/${run.artifactId}/download?token=${token}`,
        })
      ).statusCode,
    ).toBe(404);

    // The owner keeps access to their own run; a tenant admin sees every school's runs.
    as(PRINCIPAL_B);
    const own = (await app.inject({ method: 'GET', url: '/reports/statutory/runs' })).json() as {
      meta: { totalItems: number };
    };
    expect(own.meta.totalItems).toBe(1);
    expect((await app.inject({ method: 'GET', url: download })).statusCode).toBe(200);
    as({ sub: 'admin-1', roles: ['admin'] });
    const adminRuns = (
      await app.inject({ method: 'GET', url: '/reports/statutory/runs' })
    ).json() as { meta: { totalItems: number } };
    expect(adminRuns.meta.totalItems).toBe(1);
    expect(
      (await app.inject({ method: 'GET', url: `/reports/statutory/artifacts/${run.artifactId}` }))
        .statusCode,
    ).toBe(200);
    expect((await app.inject({ method: 'GET', url: download })).statusCode).toBe(200);
  });
});

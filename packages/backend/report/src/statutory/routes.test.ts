/**
 * Statutory PR-A routes through the real catalogue plugin: role gates per key,
 * signed download bound to tenant + owner, audit events with ids only, the
 * PM POSHAN refusal before a run is written, no scheduling of statutory keys,
 * and catalogue routes that treat statutory runs as not entitled.
 *
 * Data access is replaced by a fake tenant client (statutory/fetch.js); the
 * live suite (statutory-group-a.live.test.ts) covers the SQL under RLS.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { InMemoryReportBlobStore } from '../blob-store.js';
import { reportCataloguePlugin } from '../catalogue-plugin.js';
import { RecordingReportAuditPort } from '../report-audit.js';
import { InMemoryReportStore } from '../report-store.js';

import { fakePg } from './fake-pg.test-helper.js';
import { PM_POSHAN_NOT_CONFIGURED } from './providers/pm-poshan.js';

const TENANT_A = '00000000-0000-4000-8000-00000000a0a1';
const TENANT_B = '00000000-0000-4000-8000-00000000b0b1';
const INST = '00000000-0000-4000-8000-0000000000e1';
const CLASS = '00000000-0000-4000-8000-0000000000c1';
const AP = '00000000-0000-4000-8000-0000000000d1';
const STUDENT = '00000000-0000-4000-8000-000000000001';

const institutionData = { value: {} as Record<string, unknown> };
const clientTenants: string[] = [];

vi.mock('./fetch.js', () => ({
  withStatutoryClient: async (
    tenantId: string,
    _key: string,
    fn: (c: ReturnType<typeof fakePg>) => Promise<unknown>,
  ) => {
    clientTenants.push(tenantId);
    return fn(
      fakePg([
        {
          match: /FROM institutions i/,
          rows: () => [
            {
              id: INST,
              name: 'Sunrise',
              code: 'U1',
              type: 'S',
              sector: 'p',
              ownership: 'p',
              custom_data: institutionData.value,
              board_code: 'CBSE',
              board_name: 'CBSE',
            },
          ],
        },
        {
          match: /FROM academic_periods/,
          rows: () => [{ name: 'AY', start: '2026-04-01', end: '2027-03-31' }],
        },
        {
          match:
            /FROM classes c\s+JOIN grades g ON g\.id = c\.grade_id AND g\.tenant_id = c\.tenant_id\s+WHERE c\.tenant_id = \$1 AND c\.id/,
          rows: () => [{ id: CLASS, name: '8-A', institution_id: INST, grade_name: 'Grade 8' }],
        },
        {
          match: /FROM students s/,
          rows: () => [
            {
              id: STUDENT,
              first_name: 'Secret',
              last_name: 'Childname',
              admission_number: 'A1',
              custom_data: {},
              grade_name: 'Grade 8',
              class_name: '8-A',
            },
          ],
        },
        {
          match: /FROM parent_fee_invoices i/,
          rows: () => [
            {
              id: 'i1',
              student_id: STUDENT,
              title: 'Tuition fee',
              structure_id: null,
              structure_cents: null,
              paid_cents: 120_000,
              receipts: 1,
              refund_cents: 0,
            },
          ],
        },
      ]),
    );
  },
}));

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
  institutionData.value = {};
  clientTenants.length = 0;
});

interface Caller {
  sub: string;
  tenantId: string;
  roles: string[];
}

async function setup() {
  const audit = new RecordingReportAuditPort();
  const store = new InMemoryReportStore();
  const caller: { current: Caller } = {
    current: { sub: 'principal-a', tenantId: TENANT_A, roles: ['principal'] },
  };
  const app = Fastify();
  apps.push(app);
  app.decorateRequest('user', undefined);
  app.addHook('onRequest', async (request) => {
    (request as typeof request & { user: unknown }).user = {
      sub: caller.current.sub,
      tenantId: caller.current.tenantId,
      roles: caller.current.roles.map((roleId) => ({ roleId, roleName: roleId })),
    };
  });
  await app.register(reportCataloguePlugin, {
    store,
    blobStore: new InMemoryReportBlobStore(),
    disableScheduler: true,
    audit,
  });
  await app.ready();
  const as = (c: Partial<Caller>) => {
    caller.current = { sub: 'principal-a', tenantId: TENANT_A, roles: ['principal'], ...c };
  };
  return { app, audit, store, as };
}

const TUITION = {
  reportKey: 'tuition_fee_certificate',
  format: 'CSV',
  filters: { financialYear: '2026-27', classId: CLASS },
};
const UDISE = {
  reportKey: 'udise_plus_dcf',
  format: 'XLSX',
  filters: { institutionId: INST, academicPeriodId: AP },
};

describe('statutory routes', () => {
  it('admits each role only to its reports', async () => {
    const { app, as } = await setup();
    for (const role of ['teacher', 'parent', 'student', 'guardian', 'hr_officer']) {
      as({ sub: `${role}-1`, roles: [role] });
      for (const body of [TUITION, UDISE]) {
        const res = await app.inject({
          method: 'POST',
          url: '/reports/statutory/generate',
          payload: body,
        });
        expect(res.statusCode, `${role} ${body.reportKey}`).toBe(403);
      }
    }
    as({ sub: 'acct-1', roles: ['accountant'] });
    expect(
      (await app.inject({ method: 'POST', url: '/reports/statutory/generate', payload: TUITION }))
        .statusCode,
    ).toBe(201);
    expect(
      (await app.inject({ method: 'POST', url: '/reports/statutory/generate', payload: UDISE }))
        .statusCode,
    ).toBe(403);
    as({});
    expect(
      (await app.inject({ method: 'POST', url: '/reports/statutory/generate', payload: UDISE }))
        .statusCode,
    ).toBe(201);
    expect(clientTenants.every((t) => t === TENANT_A)).toBe(true);
  });

  it('lists only entitled definitions with their format labels', async () => {
    const { app, as } = await setup();
    as({ sub: 'acct-1', roles: ['accountant'] });
    const res = await app.inject({ method: 'GET', url: '/reports/statutory/catalogue' });
    const data = (res.json() as { data: Array<Record<string, unknown>> }).data;
    expect(data.map((d) => d['reportKey'])).toEqual([
      'tuition_fee_certificate',
      'rte_reimbursement_claim',
    ]);
    expect(data[0]).toMatchObject({
      formatLabel: 'no official format prescribed',
      verificationLabel: 'needs CA verification',
    });
    as({});
    const all = (
      await app.inject({ method: 'GET', url: '/reports/statutory/catalogue' })
    ).json() as {
      data: Array<Record<string, unknown>>;
    };
    expect(all.data).toHaveLength(9);
    // PR-C8: the Group C files carry the unverified label; the RTE claim also the CA label.
    expect(all.data.find((d) => d['reportKey'] === 'rte_reimbursement_claim')).toMatchObject({
      formatLabel: 'format unverified against official spec',
      verificationLabel: 'needs CA verification',
    });
    expect(all.data.find((d) => d['reportKey'] === 'apaar_id_template')).toMatchObject({
      formatLabel: 'format unverified against official spec',
      verificationLabel: null,
      format: ['XLSX', 'CSV'],
    });
    expect(all.data.find((d) => d['reportKey'] === 'udise_plus_dcf')).toMatchObject({
      formatLabel: 'format unverified against official spec',
      format: ['XLSX'],
    });
    // PR-CBSE: the class-level options travel to the screen with the filter.
    expect(all.data.find((d) => d['reportKey'] === 'cbse_loc_x_xii')).toMatchObject({
      formatLabel: 'format unverified against official spec',
      verificationLabel: null,
      format: ['XLSX', 'CSV'],
      filters: expect.arrayContaining([
        expect.objectContaining({
          key: 'classLevel',
          options: [
            { value: 'X', label: 'Class X' },
            { value: 'XII', label: 'Class XII' },
          ],
        }),
      ]),
    });
    as({ sub: 'parent-1', roles: ['parent'] });
    expect(
      (await app.inject({ method: 'GET', url: '/reports/statutory/catalogue' })).statusCode,
    ).toBe(403);
  });

  it('rejects a format the report does not offer and unknown keys', async () => {
    const { app } = await setup();
    const pdf = await app.inject({
      method: 'POST',
      url: '/reports/statutory/generate',
      payload: { ...UDISE, format: 'PDF' },
    });
    expect(pdf.statusCode).toBe(400);
    const unknown = await app.inject({
      method: 'POST',
      url: '/reports/statutory/generate',
      payload: { ...UDISE, reportKey: 'students_roster' },
    });
    expect(unknown.statusCode).toBe(400);
  });

  it('refuses PM POSHAN without eligible classes before writing a run', async () => {
    const { app, store } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/reports/statutory/generate',
      payload: {
        reportKey: 'pm_poshan_meal_counts',
        format: 'XLSX',
        filters: { institutionId: INST, month: '2026-11' },
      },
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { message: string }).message).toBe(PM_POSHAN_NOT_CONFIGURED);
    expect(await store.listRuns(TENANT_A)).toEqual([]);
  });

  it('downloads with the signed token, audits ids only, and refuses tenant B and other users', async () => {
    const { app, audit, as } = await setup();
    as({ sub: 'acct-1', roles: ['accountant'] });
    const gen = await app.inject({
      method: 'POST',
      url: '/reports/statutory/generate',
      payload: TUITION,
    });
    expect(gen.statusCode).toBe(201);
    const run = gen.json() as { artifactId: string; downloadUrl: string; templateName: string };
    expect(run.downloadUrl).toMatch(
      /^\/api\/v1\/reports\/statutory\/artifacts\/[0-9a-f-]+\/download\?token=/,
    );
    expect(run.templateName).toBe('Tuition fee certificate (income-tax deduction)');
    const path = run.downloadUrl.replace('/api/v1', '');
    const ok = await app.inject({ method: 'GET', url: path });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain('Secret Childname');
    expect(ok.headers['content-disposition']).toContain('tuition_fee_certificate.csv');

    as({ sub: 'acct-2', roles: ['accountant'] });
    expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(404);
    as({ sub: 'acct-1', tenantId: TENANT_B, roles: ['accountant'] });
    const cross = await app.inject({ method: 'GET', url: path });
    expect(cross.statusCode).toBe(403);
    as({ sub: 'acct-1', roles: ['accountant'] });
    expect(
      (await app.inject({ method: 'GET', url: path.replace(/token=.*/, '') })).statusCode,
    ).toBe(403);

    const actions = audit.events.map((e) => `${e.action}:${e.tenantId}`);
    expect(actions).toContain(`report.generate:${TENANT_A}`);
    expect(actions).toContain(`report.download:${TENANT_A}`);
    expect(actions).toContain(`report.download.denied:${TENANT_B}`);
    const gen0 = audit.events.find((e) => e.action === 'report.generate')!;
    expect(gen0).toMatchObject({
      reportKey: 'tuition_fee_certificate',
      format: 'csv',
      artifactId: run.artifactId,
    });
    expect(JSON.stringify(audit.events)).not.toMatch(/Secret|Childname/);
  });

  it('shows non-managers only their own statutory runs; managers see all', async () => {
    const { app, as } = await setup();
    as({ sub: 'acct-1', roles: ['accountant'] });
    await app.inject({ method: 'POST', url: '/reports/statutory/generate', payload: TUITION });
    as({ sub: 'acct-2', roles: ['bursar'] });
    await app.inject({ method: 'POST', url: '/reports/statutory/generate', payload: TUITION });
    const mine = (await app.inject({ method: 'GET', url: '/reports/statutory/runs' })).json() as {
      data: Array<{ generatedBy: string; downloadUrl: string | null }>;
      meta: { totalItems: number };
    };
    expect(mine.meta.totalItems).toBe(1);
    expect(mine.data[0]!.downloadUrl).toMatch(/^\/api\/v1\/reports\/statutory\/artifacts\//);
    as({});
    const all = (await app.inject({ method: 'GET', url: '/reports/statutory/runs' })).json() as {
      meta: { totalItems: number };
    };
    expect(all.meta.totalItems).toBe(2);
  });

  it('keeps statutory runs and artifacts away from non-managers on the catalogue routes', async () => {
    const { app, as } = await setup();
    as({ sub: 'acct-1', roles: ['accountant'] });
    const gen = (
      await app.inject({ method: 'POST', url: '/reports/statutory/generate', payload: TUITION })
    ).json() as {
      artifactId: string;
    };
    const runs = await app.inject({ method: 'GET', url: '/reports/runs' });
    expect(runs.statusCode).toBe(200);
    expect((runs.json() as { data: unknown[] }).data).toEqual([]);
    expect(
      (await app.inject({ method: 'GET', url: `/reports/artifacts/${gen.artifactId}` })).statusCode,
    ).toBe(404);
    as({});
    const managerRuns = await app.inject({ method: 'GET', url: '/reports/runs' });
    expect(managerRuns.statusCode).toBe(200);
    expect(
      (managerRuns.json() as { data: Array<{ templateId: string }> }).data[0]!.templateId,
    ).toBe('tuition_fee_certificate');
  });

  it('cannot schedule a statutory report', async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/reports/schedules',
      payload: { reportKey: 'udise_plus_dcf', format: 'xlsx', cadence: 'monthly' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('replays an Idempotency-Key retry without a second run', async () => {
    const { app, store, as } = await setup();
    as({ sub: 'acct-1', roles: ['accountant'] });
    const headers = { 'idempotency-key': 'stat-1' };
    const first = await app.inject({
      method: 'POST',
      url: '/reports/statutory/generate',
      payload: TUITION,
      headers,
    });
    const again = await app.inject({
      method: 'POST',
      url: '/reports/statutory/generate',
      payload: TUITION,
      headers,
    });
    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(200);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(await store.listRuns(TENANT_A)).toHaveLength(1);
  });
});

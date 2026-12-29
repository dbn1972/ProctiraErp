/**
 * PR-B7 payroll return routes through the staff plugin: role gate (accountant yes,
 * registrar/teacher no), posted-runs-only (409), missing UAN (422), labels and headers,
 * tenant isolation, school scope, audit without identifiers, and each file's content
 * against the posted run. In-memory stores; the live t13 harness repeats this on Postgres.
 */
import { randomUUID } from 'node:crypto';
import { inspectPdf } from '@proctira/pdf-lite';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryStaffHrStore } from '../../hr-store.js';
import { InMemoryStaffRepository } from '../../in-memory-repository.js';
import type { StaffAuditEntry } from '../../staff-audit.js';
import { staffPlugin } from '../../staff-plugin.js';
import { InMemoryStatutoryStore } from '../in-memory-statutory-store.js';
import { sheetXml } from './test-fixtures.js';

const TENANT_A = randomUUID();
const TENANT_B = randomUUID();
const UAN = '100200300400';
const PAN = 'ABCDE1234F';
const IP = '3100123456';

interface User {
  roles: string[];
  institutions?: string[];
}

let app: FastifyInstance | undefined;
const audit: StaffAuditEntry[] = [];

async function mount() {
  const ctx: { tenantId: string; user: User } = {
    tenantId: TENANT_A,
    user: { roles: ['hr_officer'] },
  };
  app = Fastify();
  app.decorateRequest('tenantId', '');
  app.decorateRequest('user', undefined);
  app.addHook('onRequest', async (request) => {
    const r = request as unknown as { tenantId: string; user: unknown };
    r.tenantId = ctx.tenantId;
    r.user = { sub: 'actor-1', ...ctx.user };
  });
  await app.register(staffPlugin, {
    repository: new InMemoryStaffRepository(),
    hrStore: new InMemoryStaffHrStore(),
    statutoryStore: new InMemoryStatutoryStore(),
    auditSink: async (e) => {
      audit.push(e);
    },
  });
  await app.ready();
  const as = (roles: string[], tenantId = TENANT_A, institutions?: string[]) => {
    ctx.tenantId = tenantId;
    ctx.user = { roles, ...(institutions ? { institutions } : {}) };
    return app!;
  };
  const hire = async (firstName: string, gross: number, basicDa: number, start: string) => {
    const s = await as(['hr_officer']).inject({
      method: 'POST',
      url: '/staff',
      payload: {
        firstName,
        lastName: 'Test',
        dateOfBirth: '1985-06-15',
        identityNumber: `EMP-${randomUUID().slice(0, 6)}`,
        contactPhone: '+15550001111',
        position: 'Teacher',
      },
    });
    expect(s.statusCode).toBe(201);
    const staffId = (s.json() as { id: string }).id;
    const c = await as(['hr_officer']).inject({
      method: 'POST',
      url: '/staff/contracts',
      payload: {
        staffId,
        contractType: 'permanent',
        startDate: start,
        salaryBand: 'B1',
        monthlyGrossCents: gross,
        basicDaCents: basicDa,
        status: 'active',
      },
    });
    expect(c.statusCode).toBe(201);
    return staffId;
  };
  // A: EPF E1-like (Basic + DA 15,000 of 25,000 gross: above the ESI limit), PAN on file.
  const a = await hire('Asha', 2_500_000, 1_500_000, '2016-06-01');
  // B: ESI-covered (gross 18,000), Basic + DA 12,000.
  const b = await hire('Ravi', 1_800_000, 1_200_000, '2025-01-01');
  const put = (id: string, payload: Record<string, unknown>) =>
    as(['hr_officer']).inject({ method: 'PUT', url: `/staff/${id}/statutory-profile`, payload });
  expect((await put(a, { pfEnrolled: true, pan: PAN })).statusCode).toBe(200);
  expect((await put(b, { pfEnrolled: true, esiIpNumber: IP })).statusCode).toBe(200);
  const settings = await as(['hr_officer']).inject({
    method: 'POST',
    url: '/staff/payroll/statutory-settings',
    payload: {
      effectiveFrom: '2026-04-01',
      settings: {
        esi: { applicable: true },
        tds: { tan: 'BLRS12345A', deductorName: 'Sunrise School' },
      },
    },
  });
  expect(settings.statusCode).toBe(201);
  const post = async (month: string) => {
    const r = await as(['hr_officer']).inject({
      method: 'GET',
      url: `/staff/payroll/export?month=${month}`,
    });
    expect(r.statusCode).toBe(200);
    return r.json() as {
      runId: string;
      rows: Array<{ staffId: string; statutory?: Record<string, number> }>;
    };
  };
  return { as, a, b, put, post };
}

afterEach(async () => {
  await app?.close();
  app = undefined;
  audit.length = 0;
});

describe('PR-B7 payroll return routes', () => {
  it('EPF ECR: 409 before posting, 422 without a UAN, then the lines equal the posted run', async () => {
    const { as, a, b, put, post } = await mount();
    const url = '/staff/payroll-returns/epf-ecr?month=2026-10';
    const before = await as(['accountant']).inject({ method: 'GET', url });
    expect(before.statusCode).toBe(409);
    expect(before.json()).toMatchObject({ message: 'Post the payroll for 2026-10 first' });
    const run = await post('2026-10');
    const missing = await as(['accountant']).inject({ method: 'GET', url });
    expect(missing.statusCode).toBe(422);
    expect(missing.body).not.toContain('Asha');
    expect(
      (missing.json() as { errors: Array<{ message: string }> }).errors
        .map((e) => e.message)
        .sort(),
    ).toEqual([a, b].sort());
    const summary = await as(['accountant']).inject({
      method: 'GET',
      url: '/staff/payroll-returns/epf-ecr/summary?month=2026-10',
    });
    expect(summary.statusCode).toBe(200);
    expect(summary.json()).toMatchObject({
      label: 'format unverified against official spec',
      caNotice: 'needs CA verification',
      fileBlocked: expect.stringContaining('UAN missing'),
    });
    expect((summary.json() as { gaps: unknown[] }).gaps).toHaveLength(2);
    await put(a, { uan: UAN });
    await put(b, { uan: '100200300499' });
    audit.length = 0;
    const ok = await as(['accountant']).inject({ method: 'GET', url });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['x-proctira-format-status']).toBe('format unverified against official spec');
    expect(ok.headers['x-proctira-verification']).toBe('needs CA verification');
    expect(ok.headers['content-disposition']).toBe(
      'attachment; filename="epf-ecr_2026-10_format-unverified.txt"',
    );
    const lineA = ok.body.split('\n').find((l) => l.startsWith(UAN));
    const stA = run.rows.find((r) => r.staffId === a)!.statutory!;
    expect(lineA).toBe(
      [
        UAN,
        'Asha Test',
        25000,
        15000,
        15000,
        15000,
        stA['epfEmployeeCents']! / 100,
        stA['epsCents']! / 100,
        stA['epfEmployerCents']! / 100,
        0,
        0,
      ].join('#~#'),
    );
    expect(lineA).toBe(
      `${UAN}#~#Asha Test#~#25000#~#15000#~#15000#~#15000#~#1800#~#1250#~#550#~#0#~#0`,
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'payroll.return.generate',
      entityType: 'staff_payroll_return',
      entityId: 'epf-ecr:2026-10',
      metadata: {
        kind: 'epf-ecr',
        period: '2026-10',
        format: 'txt',
        rows: 2,
        runIds: [run.runId],
      },
    });
    expect(JSON.stringify(audit)).not.toContain(UAN);
  });

  it('roles: accountant, bursar and principal read returns; registrar and teacher do not; the accountant still cannot export payroll', async () => {
    const { as, post } = await mount();
    await post('2026-10');
    const url = '/staff/payroll-returns/esi-contribution?month=2026-10';
    for (const role of ['accountant', 'bursar', 'finance_officer', 'principal', 'hr_officer']) {
      expect((await as([role]).inject({ method: 'GET', url })).statusCode, role).toBe(200);
    }
    for (const role of ['registrar', 'teacher', 'admissions_officer']) {
      expect((await as([role]).inject({ method: 'GET', url })).statusCode, role).toBe(403);
    }
    expect(
      (
        await as(['accountant']).inject({
          method: 'GET',
          url: '/staff/payroll/export?month=2026-10',
        })
      ).statusCode,
    ).toBe(403);
    const school = await as(['hr_officer'], TENANT_A, [randomUUID()]).inject({
      method: 'GET',
      url,
    });
    expect(school.statusCode).toBe(403);
    const head = await as(['accountant']).inject({ method: 'HEAD', url });
    expect(head.statusCode).toBe(404);
  });

  it('tenant B never gets tenant A lines', async () => {
    const { as, post } = await mount();
    await post('2026-10');
    const r = await as(['accountant'], TENANT_B).inject({
      method: 'GET',
      url: '/staff/payroll-returns/esi-contribution?month=2026-10',
    });
    expect(r.statusCode).toBe(409);
    const g = await as(['accountant'], TENANT_B).inject({
      method: 'GET',
      url: '/staff/payroll-returns/gratuity-provision/summary?asOf=2026-12-31',
    });
    expect(g.statusCode).toBe(200);
    expect(g.json()).toMatchObject({ totals: { employees: 0 } });
  });

  it('ESI sheet: the covered person with the IP number and the engine wages as a number cell', async () => {
    const { as, b, post } = await mount();
    const run = await post('2026-10');
    const st = run.rows.find((r) => r.staffId === b)!.statutory!;
    expect(st['esiWagesCents']).toBe(1_800_000);
    const r = await as(['accountant']).inject({
      method: 'GET',
      url: '/staff/payroll-returns/esi-contribution?month=2026-10',
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('spreadsheetml');
    const xml = sheetXml(r.rawPayload);
    expect(xml).toContain('IP Number');
    expect(xml).toContain(`<t>${IP}</t>`);
    expect(xml).toContain('<v>18000</v>');
    const s = await as(['accountant']).inject({
      method: 'GET',
      url: '/staff/payroll-returns/esi-contribution/summary?month=2026-10',
    });
    expect(s.json()).toMatchObject({
      totals: {
        insuredPersons: 1,
        wages: 18000,
        employeeContribution: 135,
        employerContribution: 585,
      },
    });
  });

  it('TDS quarterly: 409 until the quarter is posted; TDS sum equals the posted rows; salary details are Q4 only', async () => {
    const { as, post } = await mount();
    const url = '/staff/payroll-returns/tds-quarterly?taxYear=2026-27&quarter=Q3';
    await post('2026-10');
    expect((await as(['accountant']).inject({ method: 'GET', url })).json()).toMatchObject({
      statusCode: 409,
      message: 'Post the payroll for 2026-11 first',
    });
    const runs = [await post('2026-11'), await post('2026-12')];
    const s = await as(['accountant']).inject({
      method: 'GET',
      url: '/staff/payroll-returns/tds-quarterly/summary?taxYear=2026-27&quarter=Q3',
    });
    expect(s.json()).toMatchObject({
      formName: expect.stringContaining('Form 138'),
      totals: { rows: 6, deductees: 2 },
    });
    const oct = await as(['hr_officer']).inject({
      method: 'GET',
      url: '/staff/payroll/export?month=2026-10',
    });
    const all = [oct.json() as (typeof runs)[number], ...runs];
    const tds = all
      .flatMap((r) => r.rows)
      .reduce((acc, r) => acc + Number(r.statutory?.['tdsCents'] ?? 0), 0);
    expect((s.json() as { totals: { tds: number } }).totals.tds).toBe(Math.round(tds / 100));
    expect((s.json() as { gaps: Array<{ field: string }> }).gaps.map((g) => g.field)).toEqual([
      'pan',
    ]);
    const q3details = await as(['accountant']).inject({
      method: 'GET',
      url: `${url}&part=salary-details`,
    });
    expect(q3details.statusCode).toBe(400);
    const file = await as(['accountant']).inject({ method: 'GET', url });
    expect(file.statusCode).toBe(200);
    expect(sheetXml(file.rawPayload)).toContain(`<t>${PAN}</t>`);
    expect(file.headers['content-disposition']).toContain('_deductees_format-unverified.xlsx');
  });

  it('Form 130 Part B: one PDF page per staff member with the posted totals', async () => {
    const { as, a, post } = await mount();
    await post('2026-10');
    const all = await as(['accountant']).inject({
      method: 'GET',
      url: '/staff/payroll-returns/form-130-part-b?taxYear=2026-27',
    });
    expect(all.statusCode).toBe(200);
    expect(all.headers['content-type']).toBe('application/pdf');
    expect(inspectPdf(all.rawPayload).pageCount).toBe(2);
    const one = await as(['accountant']).inject({
      method: 'GET',
      url: `/staff/payroll-returns/form-130-part-b?taxYear=2026-27&staffId=${a}`,
    });
    const text = inspectPdf(one.rawPayload).literalStrings.join('\n');
    expect(text).toContain('Form 130 Part B (data) - tax year 2026-27');
    expect(text).toContain('Rs 25,000');
    expect(text).toContain(PAN);
    expect(text).toContain('Part A must be downloaded from TRACES');
    const none = await as(['accountant']).inject({
      method: 'GET',
      url: '/staff/payroll-returns/form-130-part-b?taxYear=2025-26',
    });
    expect(none.statusCode).toBe(409);
  });

  it('gratuity provision and the bonus register (not configured -> 422, then rows)', async () => {
    const { as, a, post } = await mount();
    const g = await as(['accountant']).inject({
      method: 'GET',
      url: '/staff/payroll-returns/gratuity-provision/summary?asOf=2026-12-31',
    });
    expect(g.json()).toMatchObject({
      totals: { employees: 2, eligible: 1, accrued: 95192 + 13846, payable: 95192 },
    });
    const file = await as(['accountant']).inject({
      method: 'GET',
      url: '/staff/payroll-returns/gratuity-provision?asOf=2026-12-31',
    });
    const xml = sheetXml(file.rawPayload);
    expect(xml).toContain(
      'format unverified against official spec; needs CA verification; simple liability estimate',
    );
    expect(xml).toContain('<v>95192</v>');
    expect(
      (
        await as(['accountant']).inject({
          method: 'GET',
          url: '/staff/payroll-returns/gratuity-provision?asOf=2026-02-30',
        })
      ).statusCode,
    ).toBe(400);
    // R-F1: dates before the first rule version are 422 STATUTORY_RULES_MISSING, not 500.
    for (const url of [
      '/staff/payroll-returns/gratuity-provision?asOf=2017-03-31',
      '/staff/payroll-returns/gratuity-provision/summary?asOf=2017-03-31',
      '/staff/payroll-returns/bonus-register?financialYear=2012-13',
    ]) {
      const r = await as(['accountant']).inject({ method: 'GET', url });
      expect(r.statusCode, url).toBe(422);
      expect(r.json(), url).toMatchObject({ code: 'STATUTORY_RULES_MISSING' });
    }
    await post('2026-10');
    const off = await as(['accountant']).inject({
      method: 'GET',
      url: '/staff/payroll-returns/bonus-register?financialYear=2026-27',
    });
    expect(off.statusCode).toBe(422);
    expect(off.json()).toMatchObject({ message: expect.stringContaining('Bonus not configured') });
    await as(['hr_officer']).inject({
      method: 'POST',
      url: '/staff/payroll/statutory-settings',
      payload: {
        effectiveFrom: '2026-11-01',
        settings: {
          esi: { applicable: true },
          bonus: { applicable: true, ratePercent: 8.33, calculationCeilingCents: 700_000 },
        },
      },
    });
    const on = await as(['accountant']).inject({
      method: 'GET',
      url: '/staff/payroll-returns/bonus-register/summary?financialYear=2026-27',
    });
    expect(on.statusCode).toBe(200);
    // One posted month: 31 days each, 7,000 capped x 8.33% = 583 per eligible person.
    expect(on.json()).toMatchObject({
      totals: { employees: 2, eligible: 2, monthsPosted: 1, bonus: 1166 },
    });
    expect(a).toBeTruthy();
  });
});

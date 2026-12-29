/**
 * PR-B6 statutory settings / profile / tax-declaration routes through the staff plugin:
 * role gates, PAN/UAN/ESI IP masking, validation, append-only settings, audit without
 * identifiers, school scope and tenant isolation.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { InMemoryStaffHrStore } from '../hr-store.js';
import { InMemoryStaffRepository } from '../in-memory-repository.js';
import type { StaffAuditEntry } from '../staff-audit.js';
import { staffPlugin } from '../staff-plugin.js';
import { InMemoryStatutoryStore } from './in-memory-statutory-store.js';

const TENANT_A = randomUUID();
const TENANT_B = randomUUID();
const PAN = 'ABCDE1234F';
const UAN = '100200300400';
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
  const statutoryStore = new InMemoryStatutoryStore();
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
    statutoryStore,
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
  const staff = await as(['hr_officer']).inject({
    method: 'POST',
    url: '/staff',
    payload: {
      firstName: 'Pat',
      lastName: 'Lee',
      dateOfBirth: '1985-06-15',
      identityNumber: `EMP-${randomUUID().slice(0, 6)}`,
      contactPhone: '+15550001111',
      position: 'Teacher',
    },
  });
  expect(staff.statusCode).toBe(201);
  return { as, statutoryStore, staffId: (staff.json() as { id: string }).id };
}

afterEach(async () => {
  await app?.close();
  app = undefined;
  audit.length = 0;
});

const ZZ = [
  { fromCents: 0, toCents: 999_999, amountCents: 0 },
  { fromCents: 1_000_000, toCents: null, amountCents: 20_000 },
];

describe('PR-B6 statutory profile routes', () => {
  it('registrar cannot write a statutory profile; hr_officer can', async () => {
    const { as, staffId } = await mount();
    const url = `/staff/${staffId}/statutory-profile`;
    const denied = await as(['registrar']).inject({ method: 'PUT', url, payload: { pan: PAN } });
    expect(denied.statusCode).toBe(403);
    const teacher = await as(['teacher']).inject({ method: 'PUT', url, payload: { pan: PAN } });
    expect(teacher.statusCode).toBe(403);
    const ok = await as(['hr_officer']).inject({
      method: 'PUT',
      url,
      payload: { pan: PAN, uan: UAN, esiIpNumber: IP, pfEnrolled: true, ptStateCode: 'ZZ' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ pan: PAN, uan: UAN, pfEnrolled: true, epsEligible: true });
  });

  it('bursar reads masked identifiers; hr_officer reads them in full', async () => {
    const { as, staffId } = await mount();
    const url = `/staff/${staffId}/statutory-profile`;
    await as(['hr_officer']).inject({
      method: 'PUT',
      url,
      payload: { pan: PAN, uan: UAN, esiIpNumber: IP },
    });
    const bursar = await as(['bursar']).inject({ method: 'GET', url });
    expect(bursar.statusCode).toBe(200);
    expect(bursar.json()).toMatchObject({
      pan: '******234F',
      uan: '********0400',
      esiIpNumber: '******3456',
      identifiersMasked: true,
    });
    const hr = await as(['hr_officer']).inject({ method: 'GET', url });
    expect(hr.json()).toMatchObject({
      pan: PAN,
      uan: UAN,
      esiIpNumber: IP,
      identifiersMasked: false,
    });
    const teacher = await as(['teacher']).inject({ method: 'GET', url });
    expect(teacher.statusCode).toBe(403);
  });

  it('an invalid PAN, UAN or state code is a 400', async () => {
    const { as, staffId } = await mount();
    const url = `/staff/${staffId}/statutory-profile`;
    for (const payload of [
      { pan: 'abcde1234f' },
      { uan: '123' },
      { ptStateCode: 'Z1' },
      { x: 1 },
    ]) {
      const res = await as(['hr_officer']).inject({ method: 'PUT', url, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
  });

  it('omitted fields keep their value; null clears', async () => {
    const { as, staffId } = await mount();
    const url = `/staff/${staffId}/statutory-profile`;
    await as(['hr_officer']).inject({ method: 'PUT', url, payload: { pan: PAN, uan: UAN } });
    const kept = await as(['hr_officer']).inject({
      method: 'PUT',
      url,
      payload: { taxRegime: 'old' },
    });
    expect(kept.json()).toMatchObject({ pan: PAN, uan: UAN, taxRegime: 'old' });
    const cleared = await as(['hr_officer']).inject({ method: 'PUT', url, payload: { uan: null } });
    expect(cleared.json()).toMatchObject({ pan: PAN, uan: null });
  });

  it('the audit payload never carries a PAN, UAN or ESI IP number', async () => {
    const { as, staffId } = await mount();
    await as(['hr_officer']).inject({
      method: 'PUT',
      url: `/staff/${staffId}/statutory-profile`,
      payload: { pan: PAN, uan: UAN, esiIpNumber: IP },
    });
    const entry = audit.find((e) => e.action === 'staff.statutory_profile.update');
    expect(entry).toBeDefined();
    const text = JSON.stringify(entry);
    for (const v of [PAN, UAN, IP, '234F', '0400']) expect(text).not.toContain(v);
    expect(entry?.after).toMatchObject({ hasPan: true, hasUan: true, hasEsiIpNumber: true });
    expect(entry?.metadata).toMatchObject({ identityFieldsChanged: ['uan', 'esiIpNumber', 'pan'] });
  });

  it('another tenant cannot read or write the profile (404)', async () => {
    const { as, staffId } = await mount();
    const url = `/staff/${staffId}/statutory-profile`;
    await as(['hr_officer']).inject({ method: 'PUT', url, payload: { pan: PAN } });
    const read = await as(['hr_officer'], TENANT_B).inject({ method: 'GET', url });
    expect(read.statusCode).toBe(404);
    const write = await as(['hr_officer'], TENANT_B).inject({
      method: 'PUT',
      url,
      payload: { pan: PAN },
    });
    expect(write.statusCode).toBe(404);
  });
});

describe('PR-B6 payroll statutory settings routes', () => {
  const url = '/staff/payroll/statutory-settings';

  it('appends versions (append-only); a later version for the same month wins', async () => {
    const { as, statutoryStore } = await mount();
    const empty = await as(['hr_officer']).inject({ method: 'GET', url });
    expect(empty.json()).toEqual({ data: [], statutoryNotice: 'needs CA verification' });
    const v1 = await as(['hr_officer']).inject({
      method: 'POST',
      url,
      payload: {
        effectiveFrom: '2026-10-01',
        settings: { pt: { byState: { ZZ: { slabs: ZZ } } } },
      },
    });
    expect(v1.statusCode).toBe(201);
    expect(v1.json()).toMatchObject({ version: 1, effectiveFrom: '2026-10-01' });
    const v2 = await as(['admin']).inject({
      method: 'POST',
      url,
      payload: { effectiveFrom: '2026-11-01', settings: { esi: { applicable: true } } },
    });
    expect(v2.json()).toMatchObject({ version: 2 });
    // B6-SEM-1: a mistaken version is corrected by a later version for the same month.
    const fix = await as(['hr_officer']).inject({
      method: 'POST',
      url,
      payload: { effectiveFrom: '2026-11-01', settings: {}, note: 'ESI switched on in error' },
    });
    expect(fix.statusCode).toBe(201);
    expect(fix.json()).toMatchObject({ version: 3, effectiveFrom: '2026-11-01' });
    expect((await statutoryStore.settingsFor(TENANT_A, '2026-11-01'))?.version).toBe(3);
    expect((await statutoryStore.settingsFor(TENANT_A, '2026-10-01'))?.version).toBe(1);
    const list = await as(['finance_officer']).inject({ method: 'GET', url });
    expect(
      (list.json() as { data: Array<{ version: number }> }).data.map((d) => d.version),
    ).toEqual([3, 2, 1]);
    // No update or delete route exists.
    expect((await as(['admin']).inject({ method: 'PUT', url, payload: {} })).statusCode).toBe(404);
    expect((await as(['admin']).inject({ method: 'DELETE', url })).statusCode).toBe(404);
  });

  it('teacher and registrar cannot change settings', async () => {
    const { as } = await mount();
    const payload = { effectiveFrom: '2026-10-01', settings: {} };
    for (const roles of [['teacher'], ['registrar'], ['bursar']]) {
      const res = await as(roles).inject({ method: 'POST', url, payload });
      expect(res.statusCode, roles.join()).toBe(403);
    }
  });

  it('overlapping, gapped or negative PT slabs and a mid-month date are 400', async () => {
    const { as } = await mount();
    const bad = [
      {
        effectiveFrom: '2026-10-01',
        settings: { pt: { byState: { ZZ: { slabs: [ZZ[0], { ...ZZ[1], fromCents: 900_000 }] } } } },
      },
      {
        effectiveFrom: '2026-10-01',
        settings: {
          pt: { byState: { ZZ: { slabs: [ZZ[0], { ...ZZ[1], fromCents: 1_000_100 }] } } },
        },
      },
      {
        effectiveFrom: '2026-10-01',
        settings: {
          pt: { byState: { ZZ: { slabs: [{ fromCents: 0, toCents: null, amountCents: -5 }] } } },
        },
      },
      { effectiveFrom: '2026-10-15', settings: {} },
      { effectiveFrom: '2026-10-01', settings: { pt: { byState: { zz: { slabs: ZZ } } } } },
    ];
    for (const payload of bad) {
      const res = await as(['hr_officer']).inject({ method: 'POST', url, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(audit.filter((e) => e.action === 'payroll.statutory_settings.append')).toHaveLength(0);
  });

  it('a school-scoped HR officer is refused (settings are tenant-wide)', async () => {
    const { as } = await mount();
    const res = await as(['hr_officer'], TENANT_A, [randomUUID()]).inject({
      method: 'POST',
      url,
      payload: { effectiveFrom: '2026-10-01', settings: {} },
    });
    expect(res.statusCode).toBe(403);
  });

  it('audits the append with state codes and switches, not slab amounts', async () => {
    const { as } = await mount();
    await as(['hr_officer']).inject({
      method: 'POST',
      url,
      payload: {
        effectiveFrom: '2026-10-01',
        settings: { pt: { byState: { ZZ: { slabs: ZZ } } } },
      },
    });
    const entry = audit.find((e) => e.action === 'payroll.statutory_settings.append');
    expect(entry?.after).toEqual({
      version: 1,
      effectiveFrom: '2026-10-01',
      ptStates: ['ZZ'],
      esiApplicable: false,
      epfRestrictToCeiling: true,
      bonusApplicable: false,
    });
  });
});

describe('PR-B6 tax declaration routes', () => {
  it('round-trips a declaration; bad tax year 400; registrar 403', async () => {
    const { as, staffId } = await mount();
    const url = `/staff/${staffId}/tax-declarations/2026-27`;
    const put = await as(['hr_officer']).inject({
      method: 'PUT',
      url,
      payload: { sec80cCents: 15_000_000, previousEmployerIncomeCents: 100 },
    });
    expect(put.statusCode).toBe(200);
    const got = await as(['finance_officer']).inject({ method: 'GET', url });
    expect(got.json()).toMatchObject({
      taxYear: '2026-27',
      sec80cCents: 15_000_000,
      sec80dCents: 0,
      previousEmployerIncomeCents: 100,
    });
    const bad = await as(['hr_officer']).inject({
      method: 'PUT',
      url: `/staff/${staffId}/tax-declarations/2026-28`,
      payload: {},
    });
    expect(bad.statusCode).toBe(400);
    const reg = await as(['registrar']).inject({ method: 'PUT', url, payload: {} });
    expect(reg.statusCode).toBe(403);
    const entry = audit.find((e) => e.action === 'staff.tax_declaration.update');
    expect(JSON.stringify(entry)).not.toContain('15000000');
    expect(entry?.after).toEqual({
      taxYear: '2026-27',
      fields: ['previousEmployerIncomeCents', 'sec80cCents'],
    });
  });
});

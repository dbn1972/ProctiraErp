/**
 * PRC-L211 — the parent list routes (threads, consents, invoices) accept an
 * optional `?studentId=` so a client asks for one child's rows instead of
 * fetching every child's rows and filtering locally. Omitting the filter keeps
 * the existing response; an id the parent is not linked to returns an empty
 * list (no rows of another family, no existence oracle); a malformed id is 400.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryParentPortalRepository } from './in-memory-repository.js';
import { parentPortalPlugin } from './parent-portal-plugin.js';

const TENANT = '00000000-0000-4000-8000-000000000001';
const PARENT = '00000000-0000-4000-8000-000000000021';
const OTHER_PARENT = '00000000-0000-4000-8000-000000000022';
const CHILD_A = '00000000-0000-4000-8000-0000000000a1';
const CHILD_B = '00000000-0000-4000-8000-0000000000b1';
const STRANGER = '00000000-0000-4000-8000-0000000000c1';

const parentHeaders = {
  'x-test-principal': JSON.stringify({
    sub: PARENT,
    email: 'parent@tenant.test',
    roles: [{ roleId: 'parent', roleName: 'Parent', areaId: null }],
  }),
};

describe('PRC-L211 parent list routes ?studentId= filter', () => {
  let app: FastifyInstance;
  let repository: InMemoryParentPortalRepository;

  beforeEach(async () => {
    repository = new InMemoryParentPortalRepository();
    app = Fastify({ logger: false });
    app.decorateRequest('tenantId', '');
    app.decorateRequest('user', null);
    app.addHook('onRequest', async (request) => {
      (request as unknown as { tenantId: string }).tenantId = TENANT;
      const principal = request.headers['x-test-principal'];
      (request as unknown as { user: unknown }).user =
        typeof principal === 'string' ? JSON.parse(principal) : null;
    });
    await app.register(parentPortalPlugin, { repository });
    await app.ready();

    let n = 0;
    const id = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
    // Guardian access fails closed without a custody household (W1-SEC-03).
    const households = new Map<string, string>();
    for (const parentUserId of [PARENT, OTHER_PARENT]) {
      const householdId = id();
      households.set(parentUserId, householdId);
      await repository.createHousehold({
        id: householdId,
        tenantId: TENANT,
        label: `Household ${parentUserId}`,
        status: 'active',
      });
      await repository.addHouseholdMember({
        id: id(),
        tenantId: TENANT,
        householdId,
        parentUserId,
        role: 'primary',
        status: 'active',
      });
    }
    for (const [parentUserId, studentId] of [
      [PARENT, CHILD_A],
      [PARENT, CHILD_B],
      [OTHER_PARENT, STRANGER],
    ] as const) {
      await repository.assignStudentCustody({
        id: id(),
        tenantId: TENANT,
        studentId,
        householdId: households.get(parentUserId)!,
        custodyType: 'sole',
        status: 'active',
        effectiveFrom: new Date(Date.now() - 86_400_000),
      });
      await repository.createChildLink({
        id: id(),
        tenantId: TENANT,
        parentUserId,
        studentId,
        relationship: 'guardian',
        status: 'active',
        isPrimary: true,
        canConsentMedical: true,
        canViewFees: true,
        householdId: null,
      });
      await repository.createThread({
        id: id(),
        tenantId: TENANT,
        studentId,
        subject: `Thread ${studentId}`,
        createdBy: parentUserId,
        status: 'open',
      });
      await repository.createInvoice({
        id: id(),
        tenantId: TENANT,
        studentId,
        planId: null,
        title: `Invoice ${studentId}`,
        description: '',
        amountCents: 1000,
        currency: 'INR',
        status: 'open',
        dueAt: null,
        createdBy: null,
      });
      const chain = id();
      await repository.createConsent({
        id: chain,
        tenantId: TENANT,
        studentId,
        parentUserId,
        consentType: 'field_trip',
        title: `Consent ${studentId}`,
        description: 'Trip',
        status: 'pending',
        consentVersion: 'v1',
        consentChainId: chain,
        version: 1,
        supersedesId: null,
        validFrom: new Date(),
        createdBy: null,
        withdrawalReason: null,
        decidedVia: null,
      });
    }
  });

  afterEach(async () => {
    await app.close();
  });

  const LISTS = [
    '/parent-portal/messages/threads',
    '/parent-portal/consents',
    '/parent-portal/fees/invoices',
  ];

  async function studentIds(url: string): Promise<string[]> {
    const res = await app.inject({ method: 'GET', url, headers: parentHeaders });
    expect(res.statusCode, url).toBe(200);
    return (res.json().data as Array<{ studentId: string }>).map((row) => row.studentId).sort();
  }

  it('returns only the requested child when ?studentId= is given', async () => {
    for (const path of LISTS) {
      expect(await studentIds(`${path}?studentId=${CHILD_A}`), path).toEqual([CHILD_A]);
      expect(await studentIds(`${path}?studentId=${CHILD_B}`), path).toEqual([CHILD_B]);
    }
  });

  it('keeps every linked child when the filter is omitted', async () => {
    for (const path of LISTS) {
      expect(await studentIds(path), path).toEqual([CHILD_A, CHILD_B].sort());
    }
  });

  it('returns nothing for a child the parent is not linked to', async () => {
    for (const path of LISTS) {
      expect(await studentIds(`${path}?studentId=${STRANGER}`), path).toEqual([]);
    }
  });

  it('rejects a malformed studentId with 400', async () => {
    for (const path of LISTS) {
      const res = await app.inject({
        method: 'GET',
        url: `${path}?studentId=not-a-uuid`,
        headers: parentHeaders,
      });
      expect(res.statusCode, path).toBe(400);
      expect(res.json().code).toBe('VALIDATION_ERROR');
    }
  });
});

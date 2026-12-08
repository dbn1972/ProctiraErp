/**
 * PR A T1.6 — a guardian starts an online (PSP) payment for a linked child's invoice.
 *
 * POST /parent-portal/fees/invoices/:id/online-payment checks the same guardian
 * authority as /pay (linked + canViewFees, 404 for unlinked) and returns the order
 * from the shared fees ledger. It refuses with 409 when no fees ledger or no online
 * order support is wired, and never records a payment itself.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryParentPortalRepository } from './in-memory-repository.js';
import { parentPortalPlugin } from './parent-portal-plugin.js';
import { ParentPortalService, type FeesLedgerPort } from './parent-portal-service.js';

const TENANT = '00000000-0000-4000-8000-000000000001';
const STUDENT = '00000000-0000-4000-8000-000000000099';
const HOUSEHOLD = '00000000-0000-4000-8000-000000000101';
const PARENT = '00000000-0000-4000-8000-000000000021';
const STRANGER = '00000000-0000-4000-8000-000000000022';
const INVOICE = '00000000-0000-4000-8000-0000000000a1';

const ORDER = {
  provider: 'razorpay',
  orderId: 'order_Pp0001',
  keyId: 'rzp_test_pp',
  amountCents: 150_000,
  currency: 'INR',
  invoiceId: INVOICE,
};

async function linkParent(repository: InMemoryParentPortalRepository, parentUserId: string) {
  const service = new ParentPortalService(repository);
  await service.createHousehold(TENANT, { id: HOUSEHOLD, label: 'H1' });
  await service.addHouseholdMember(TENANT, {
    householdId: HOUSEHOLD,
    parentUserId,
    role: 'primary',
  });
  await service.assignStudentCustody(TENANT, {
    studentId: STUDENT,
    householdId: HOUSEHOLD,
    custodyType: 'sole',
  });
  await service.linkChild(
    TENANT,
    parentUserId,
    {
      studentId: STUDENT,
      householdId: HOUSEHOLD,
      isPrimary: true,
      canConsentMedical: true,
      canViewFees: true,
    },
    { isStaff: true },
  );
}

function feesPort(withOnline: boolean) {
  const createOnlinePaymentOrder = vi.fn(async () => ORDER);
  const recordPayment = vi.fn();
  const port = {
    getInvoice: vi.fn(async () => ({ studentId: STUDENT })),
    recordPayment,
    ...(withOnline ? { createOnlinePaymentOrder } : {}),
  } as unknown as FeesLedgerPort;
  return { port, createOnlinePaymentOrder, recordPayment };
}

async function buildApp(
  repository: InMemoryParentPortalRepository,
  feesService?: FeesLedgerPort,
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorateRequest('tenantId', '');
  app.addHook('onRequest', async (request) => {
    const r = request as unknown as { tenantId: string; user: unknown };
    r.tenantId = TENANT;
    const sub = request.headers['x-test-sub'];
    r.user = {
      sub: typeof sub === 'string' ? sub : PARENT,
      roles: [{ roleId: 'parent', roleName: 'Parent', areaId: null }],
    };
  });
  await app.register(parentPortalPlugin, { repository, ...(feesService ? { feesService } : {}) });
  await app.ready();
  return app;
}

describe('PR A T1.6 parent online payment', () => {
  let repository: InMemoryParentPortalRepository;
  let app: FastifyInstance | undefined;

  beforeEach(async () => {
    repository = new InMemoryParentPortalRepository();
    await linkParent(repository, PARENT);
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const start = (sub = PARENT) =>
    app!.inject({
      method: 'POST',
      url: `/parent-portal/fees/invoices/${INVOICE}/online-payment`,
      headers: { 'x-test-sub': sub },
    });

  it('a linked guardian gets the order (201) and no payment is recorded', async () => {
    const fees = feesPort(true);
    app = await buildApp(repository, fees.port);
    const res = await start();
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual(ORDER);
    expect(fees.createOnlinePaymentOrder).toHaveBeenCalledWith(TENANT, PARENT, INVOICE);
    expect(fees.recordPayment).not.toHaveBeenCalled();
  });

  it('an unlinked guardian gets 404 and no order is opened', async () => {
    const fees = feesPort(true);
    app = await buildApp(repository, fees.port);
    const res = await start(STRANGER);
    expect(res.statusCode).toBe(404);
    expect(fees.createOnlinePaymentOrder).not.toHaveBeenCalled();
  });

  it('409 without a fees ledger', async () => {
    app = await buildApp(repository);
    const res = await start();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'ONLINE_PAYMENT_UNAVAILABLE' });
  });

  it('409 when the fees ledger cannot open online orders', async () => {
    const fees = feesPort(false);
    app = await buildApp(repository, fees.port);
    const res = await start();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'ONLINE_PAYMENT_UNAVAILABLE' });
  });

  it('400 for a malformed invoice id', async () => {
    app = await buildApp(repository, feesPort(true).port);
    const res = await app.inject({
      method: 'POST',
      url: '/parent-portal/fees/invoices/not-a-uuid/online-payment',
    });
    expect(res.statusCode).toBe(400);
  });
});

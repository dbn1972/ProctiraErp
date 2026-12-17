/**
 * PRC-M089: staff-recorded partial cash payment with a reference; replaying
 * the same idempotency key yields one payment.
 * D-UFG-01 (E3 item 9 91:198, 92:476): in live fees mode a staff caller's upi/card
 * payment is a counter tender settled offline; self-pay keeps the PSP path.
 */
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryFeesRepository } from './in-memory-repository.js';
import { feesPlugin } from './fees-plugin.js';
import { FeesService } from './fees-service.js';
import { OfflineTenderPaymentAdapter } from './payment-adapter.js';
import type { ChargeInput, ChargeResult, PaymentAdapter } from './payment-adapter.js';

const TENANT = '00000000-0000-4000-8000-000000000001';
const STUDENT = '00000000-0000-4000-8000-000000000091';

describe('staff record payment (PRC-M089)', () => {
  it('records a partial cash payment for that amount only, with its reference', async () => {
    const repository = new InMemoryFeesRepository();
    const service = new FeesService(repository);
    const invoice = await service.createInvoice(TENANT, 'staff', {
      studentId: STUDENT,
      title: 'Tuition',
      amountCents: 100_000,
    } as never);
    const first = await service.recordPayment(TENANT, 'clerk', {
      invoiceId: invoice.id,
      method: 'cash',
      amountCents: 40_000,
      idempotencyKey: 'key-1',
      reference: 'RB-0042',
    });
    expect(first.payment.amountCents).toBe(40_000);
    expect(first.receipt.amountCents).toBe(40_000);
    expect(first.invoice.status).toBe('open');
    const ledger = await repository.listLedgerForInvoice(TENANT, invoice.id);
    expect(ledger.some((e) => e.memo === 'payment received · ref RB-0042')).toBe(true);

    const replay = await service.recordPayment(TENANT, 'clerk', {
      invoiceId: invoice.id,
      method: 'cash',
      amountCents: 40_000,
      idempotencyKey: 'key-1',
      reference: 'RB-0042',
    });
    expect(replay.idempotent).toBe(true);
    expect(replay.payment.id).toBe(first.payment.id);
  });
});

describe('D-UFG-01 live fees: staff counter tenders vs self-pay (routes)', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    if (app) await app.close();
    app = undefined;
  });

  /** Live-mode adapter whose PSP only opens orders (pending), as Razorpay does. */
  function liveAdapter() {
    const pspCalls: ChargeInput[] = [];
    const psp: PaymentAdapter = {
      async charge(charge: ChargeInput): Promise<ChargeResult> {
        pspCalls.push(charge);
        return {
          status: 'pending',
          method: charge.method ?? 'card',
          amountCents: charge.amountCents,
          reference: 'order_pending',
        };
      },
    };
    return { adapter: new OfflineTenderPaymentAdapter(psp), pspCalls };
  }

  async function build(roles: string[], linked: boolean) {
    const repository = new InMemoryFeesRepository();
    const invoice = await new FeesService(repository).createInvoice(TENANT, 'staff', {
      studentId: STUDENT,
      title: 'Term fee',
      amountCents: 10_000,
    } as never);
    const { adapter, pspCalls } = liveAdapter();
    const instance = Fastify();
    instance.decorateRequest('tenantId', '');
    instance.addHook('onRequest', async (request) => {
      const r = request as { tenantId?: string; user?: { sub?: string; roles?: unknown } };
      r.tenantId = TENANT;
      r.user = { sub: 'actor-1', roles };
    });
    await instance.register(feesPlugin, {
      repository,
      paymentAdapter: adapter,
      prefix: '/fees',
      ...(linked
        ? {
            parentBinding: {
              listLinkedStudentIds: async () => [STUDENT],
              isLinked: async (_t: string, _a: string, studentId: string) => studentId === STUDENT,
            },
          }
        : {}),
    });
    await instance.ready();
    app = instance;
    return { app: instance, invoice, pspCalls };
  }

  it('staff POST /fees/invoices/:id/pay with upi settles offline (201 + receipt)', async () => {
    const { app, invoice, pspCalls } = await build(['bursar'], false);
    const response = await app.inject({
      method: 'POST',
      url: `/fees/invoices/${invoice.id}/pay`,
      payload: { method: 'upi', amountCents: 550, reference: 'FE-UPI-0001' },
    });
    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(body.payment).toMatchObject({ method: 'upi', amountCents: 550 });
    expect(body.receipt.receiptNumber).toEqual(expect.any(String));
    expect(pspCalls).toHaveLength(0);
  });

  it('staff POST /fees/payments with card settles offline (201)', async () => {
    const { app, invoice, pspCalls } = await build(['bursar'], false);
    const response = await app.inject({
      method: 'POST',
      url: '/fees/payments',
      payload: { invoiceId: invoice.id, method: 'card', amountCents: 99 },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json().payment).toMatchObject({ method: 'card', amountCents: 99 });
    expect(pspCalls).toHaveLength(0);
  });

  it('staff sandbox tender stays refused in live mode (422)', async () => {
    const { app, invoice } = await build(['bursar'], false);
    const response = await app.inject({
      method: 'POST',
      url: `/fees/invoices/${invoice.id}/pay`,
      payload: { method: 'sandbox' },
    });
    expect(response.statusCode).toBe(422);
  });

  it('guardian self-pay upi keeps the PSP path (422 pending), even with counterTender in the body', async () => {
    const { app, invoice, pspCalls } = await build(['parent'], true);
    for (const payload of [{ method: 'upi' }, { method: 'upi', counterTender: true }]) {
      const response = await app.inject({
        method: 'POST',
        url: `/fees/invoices/${invoice.id}/pay`,
        payload,
      });
      expect(response.statusCode).toBe(422);
      expect(response.json().message).toContain("status 'pending'");
    }
    const viaPayments = await app.inject({
      method: 'POST',
      url: '/fees/payments',
      payload: { invoiceId: invoice.id, method: 'card', counterTender: true },
    });
    expect(viaPayments.statusCode).toBe(422);
    expect(pspCalls.map((c) => c.method)).toEqual(['upi', 'upi', 'card']);
    expect(pspCalls.every((c) => c.counterTender !== true)).toBe(true);
  });
});

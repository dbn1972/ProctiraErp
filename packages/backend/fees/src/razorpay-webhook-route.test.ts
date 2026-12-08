/**
 * PR A T1.5 — the signed Razorpay webhook route mounted by feesPlugin.
 *
 * The signature (hex HMAC-SHA256 of the exact raw body with the webhook secret) is
 * the only credential; the route needs the raw bytes, so it runs in a child context
 * with its own buffer JSON parser while every other fees route keeps parsed JSON.
 *
 * SEC-O1 / SR-A4: the tenant, invoice and payer come from the server-created order
 * (looked up by `order_id`), never from the client-controllable payment notes.
 * SR-A1: a verified capture the ledger cannot apply is acknowledged 200 and recorded
 * (audit row under the order's tenant + error log); signature failures stay 401.
 */
import { createHmac } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { feesPlugin } from './fees-plugin.js';
import { FeesService } from './fees-service.js';
import { InMemoryFeesRepository } from './in-memory-repository.js';
import { SandboxPaymentAdapter, type OnlineOrderBinding } from './payment-adapter.js';

const TENANT = '00000000-0000-4000-8000-000000000001';
const STUDENT = '00000000-0000-4000-8000-000000000099';
const WEBHOOK_SECRET = 'route-test-webhook-secret';
const URL = '/api/v1/fees/webhooks/razorpay';

function sign(raw: string, secret = WEBHOOK_SECRET): string {
  return createHmac('sha256', secret).update(raw).digest('hex');
}

const ORDER = 'order_Route0001';

function captured(
  invoiceId: string,
  amount: number,
  paymentId = 'pay_Route0001',
  orderId: string | null = ORDER,
) {
  return {
    entity: 'event',
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: paymentId,
          ...(orderId ? { order_id: orderId } : {}),
          amount,
          currency: 'INR',
          status: 'captured',
          method: 'upi',
          notes: { tenantId: TENANT, invoiceId, payerUserId: 'parent-1' } as Record<string, string>,
        },
      },
    },
  };
}

/** Same root JSON parser as the api-gateway (string parse, empty body -> {}). */
function gatewayStyleApp(): FastifyInstance {
  const app = Fastify();
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const raw = typeof body === 'string' ? body : '';
    if (raw.length === 0) return done(null, {});
    try {
      done(null, JSON.parse(raw) as unknown);
    } catch (err) {
      (err as Error & { statusCode?: number }).statusCode = 400;
      done(err as Error, undefined);
    }
  });
  app.decorateRequest('tenantId', '');
  return app;
}

describe('PR A T1.5 Razorpay webhook route', () => {
  let repository: InMemoryFeesRepository;
  let invoiceId: string;
  let app: FastifyInstance;
  /** Server-created orders (what Razorpay returns for GET /orders/:id). */
  let orders: Map<string, OnlineOrderBinding>;
  let orderLookupDown: boolean;
  let audits: Array<Record<string, unknown>>;
  let auditDown: boolean;
  const resolveOrder = async (orderId: string) => {
    if (orderLookupDown) throw new Error('provider unreachable');
    return orders.get(orderId) ?? null;
  };

  beforeEach(async () => {
    repository = new InMemoryFeesRepository();
    const invoice = await new FeesService(repository, new SandboxPaymentAdapter()).createInvoice(
      TENANT,
      'staff-1',
      { studentId: STUDENT, title: 'Tuition', amountCents: 10_000 },
    );
    invoiceId = invoice.id;
    orders = new Map([
      [
        ORDER,
        {
          orderId: ORDER,
          tenantId: TENANT,
          invoiceId,
          payerUserId: 'parent-1',
          amountCents: 10_000,
          currency: 'INR',
        },
      ],
    ]);
    orderLookupDown = false;
    audits = [];
    auditDown = false;
    app = gatewayStyleApp();
    app.decorate('auditService', {
      recordAudit: async (input: Record<string, unknown>) => {
        if (auditDown) throw new Error('audit store down');
        audits.push(input);
        return input;
      },
    });
    app.addHook('onRequest', async (request) => {
      // Staff identity only on non-webhook routes (the webhook is anonymous).
      if (!request.url.startsWith(URL)) {
        const r = request as { tenantId?: string; user?: { sub?: string; roles?: unknown } };
        r.tenantId = TENANT;
        r.user = { sub: 'bursar-1', roles: ['bursar'] };
      }
    });
    await app.register(
      async (scope) => {
        await scope.register(feesPlugin, {
          repository,
          prefix: '/fees',
          razorpayWebhook: { webhookSecret: WEBHOOK_SECRET, resolveOrder },
        });
      },
      { prefix: '/api/v1' },
    );
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  const post = (raw: string, signature?: string) =>
    app.inject({
      method: 'POST',
      url: URL,
      headers: {
        'content-type': 'application/json',
        ...(signature ? { 'x-razorpay-signature': signature } : {}),
      },
      payload: raw,
    });

  it('a signed payment.captured settles the invoice and issues a receipt', async () => {
    const raw = JSON.stringify(captured(invoiceId, 10_000));
    const res = await post(raw, sign(raw));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true, settled: true, idempotent: false });
    const service = new FeesService(repository, new SandboxPaymentAdapter());
    expect((await service.getInvoice(TENANT, invoiceId)).status).toBe('paid');
    const payments = await repository.listPaymentsForInvoice(TENANT, invoiceId);
    expect(payments).toHaveLength(1);
    expect(await repository.findReceiptByPaymentId(TENANT, payments[0]!.id)).toBeTruthy();
  });

  it('the same delivery again is 200 idempotent with one payment', async () => {
    const raw = JSON.stringify(captured(invoiceId, 10_000));
    await post(raw, sign(raw));
    const again = await post(raw, sign(raw));
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ settled: true, idempotent: true });
    expect(await repository.listPaymentsForInvoice(TENANT, invoiceId)).toHaveLength(1);
  });

  it('a tampered body, wrong secret or missing signature is 401 and records nothing', async () => {
    const raw = JSON.stringify(captured(invoiceId, 10_000));
    const tampered = raw.replace('10000', '9000');
    for (const res of [
      await post(tampered, sign(raw)),
      await post(raw, sign(raw, 'other-secret')),
      await post(raw),
    ]) {
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ code: 'INVALID_SIGNATURE' });
      expect(res.body).not.toContain(invoiceId);
    }
    expect(await repository.listPaymentsForInvoice(TENANT, invoiceId)).toHaveLength(0);
  });

  it('a signed payment.failed is acknowledged without settling', async () => {
    const raw = JSON.stringify({ entity: 'event', event: 'payment.failed', payload: {} });
    const res = await post(raw, sign(raw));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true, settled: false, idempotent: false });
  });

  it('SR-A1: a signed capture above the remaining balance is acknowledged, audited, not applied', async () => {
    const raw = JSON.stringify(captured(invoiceId, 10_001, 'pay_Route0002'));
    const res = await post(raw, sign(raw));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      received: true,
      settled: false,
      idempotent: false,
      reason: 'unapplied_capture',
    });
    expect(await repository.listPaymentsForInvoice(TENANT, invoiceId)).toHaveLength(0);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      tenantId: TENANT,
      entityType: 'fees',
      entityId: 'pay_Route0002',
      operation: 'CREATE',
      userId: 'psp:razorpay',
      afterValues: {
        outcome: 'unapplied',
        providerPaymentId: 'pay_Route0002',
        orderId: ORDER,
        invoiceId,
        amountCents: 10_001,
        currency: 'INR',
      },
      metadata: {
        regulated: 'fees.payment.psp.unapplied',
        reason: 'ledger_refused',
        errorCode: 'BUSINESS_RULE_ERROR',
      },
    });
  });

  it('SR-A1: a second order captured after the invoice is paid is acknowledged and audited', async () => {
    orders.set('order_Route0002', { ...orders.get(ORDER)!, orderId: 'order_Route0002' });
    const first = JSON.stringify(captured(invoiceId, 10_000));
    expect((await post(first, sign(first))).json()).toMatchObject({ settled: true });
    const second = JSON.stringify(captured(invoiceId, 10_000, 'pay_Route0003', 'order_Route0002'));
    const res = await post(second, sign(second));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ settled: false, reason: 'unapplied_capture' });
    expect(await repository.listPaymentsForInvoice(TENANT, invoiceId)).toHaveLength(1);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      entityId: 'pay_Route0003',
      afterValues: { orderId: 'order_Route0002', invoiceId },
      metadata: { reason: 'ledger_refused' },
    });
  });

  it('SEC-O1: payment notes are ignored; the server-created order decides the invoice', async () => {
    const other = await new FeesService(repository, new SandboxPaymentAdapter()).createInvoice(
      TENANT,
      'staff-1',
      { studentId: STUDENT, title: 'Other', amountCents: 10_000 },
    );
    // The client-set payment notes name another invoice and another payer.
    const event = captured(other.id, 10_000);
    event.payload.payment.entity.notes = {
      tenantId: TENANT,
      invoiceId: other.id,
      payerUserId: 'attacker-1',
    };
    const raw = JSON.stringify(event);
    expect((await post(raw, sign(raw))).json()).toMatchObject({ settled: true });
    const [payment] = await repository.listPaymentsForInvoice(TENANT, invoiceId);
    expect(payment).toMatchObject({ payerUserId: 'parent-1', amountCents: 10_000 });
    expect(await repository.listPaymentsForInvoice(TENANT, other.id)).toHaveLength(0);
  });

  it('SR-A1: a capture without a known order is acknowledged and logged, not applied', async () => {
    for (const [paymentId, orderId] of [
      ['pay_Route0004', null],
      ['pay_Route0005', 'order_Unknown0001'],
    ] as const) {
      const raw = JSON.stringify(captured(invoiceId, 10_000, paymentId, orderId));
      const res = await post(raw, sign(raw));
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ settled: false, reason: 'unapplied_capture' });
    }
    // No trusted tenant: the error log is the record; nothing is written to a tenant.
    expect(audits).toHaveLength(0);
    expect(await repository.listPaymentsForInvoice(TENANT, invoiceId)).toHaveLength(0);
  });

  it('SR-A1: when the unapplied-capture audit cannot be written the PSP is asked to retry (503)', async () => {
    auditDown = true;
    const raw = JSON.stringify(captured(invoiceId, 10_001, 'pay_Route0006'));
    const res = await post(raw, sign(raw));
    expect(res.statusCode).toBe(503);
    expect(await repository.listPaymentsForInvoice(TENANT, invoiceId)).toHaveLength(0);
  });

  it('an order lookup failure is a 5xx (PSP retries) and records nothing', async () => {
    orderLookupDown = true;
    const raw = JSON.stringify(captured(invoiceId, 10_000));
    const res = await post(raw, sign(raw));
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    expect(await repository.listPaymentsForInvoice(TENANT, invoiceId)).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('mounting the webhook without an order lookup fails closed', async () => {
    const bare = gatewayStyleApp();
    const boot = async () => {
      await bare.register(
        async (scope) => {
          await scope.register(feesPlugin, {
            repository,
            prefix: '/fees',
            paymentAdapter: new SandboxPaymentAdapter(),
            razorpayWebhook: { webhookSecret: WEBHOOK_SECRET },
          });
        },
        { prefix: '/api/v1' },
      );
      await bare.ready();
    };
    await expect(boot()).rejects.toThrow(/order lookup/);
    await bare.close().catch(() => undefined);
  });

  it('a signed body that is not JSON is 400', async () => {
    const raw = 'not-json';
    const res = await post(raw, sign(raw));
    expect(res.statusCode).toBe(400);
  });

  it('other fees POST routes still receive parsed JSON', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/fees/plans',
      payload: { name: 'Bus', amountCents: 500 },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ name: 'Bus', amountCents: 500 });
  });

  it('the route is absent when razorpayWebhook is not configured', async () => {
    const bare = gatewayStyleApp();
    await bare.register(
      async (scope) => {
        await scope.register(feesPlugin, { repository, prefix: '/fees' });
      },
      { prefix: '/api/v1' },
    );
    await bare.ready();
    const raw = JSON.stringify(captured(invoiceId, 10_000));
    const res = await bare.inject({
      method: 'POST',
      url: URL,
      headers: { 'content-type': 'application/json', 'x-razorpay-signature': sign(raw) },
      payload: raw,
    });
    await bare.close();
    expect(res.statusCode).toBe(404);
    expect(await repository.listPaymentsForInvoice(TENANT, invoiceId)).toHaveLength(0);
  });
});

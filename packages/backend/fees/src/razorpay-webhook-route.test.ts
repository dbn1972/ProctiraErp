/**
 * PR A T1.5 — the signed Razorpay webhook route mounted by feesPlugin.
 *
 * The signature (hex HMAC-SHA256 of the exact raw body with the webhook secret) is
 * the only credential; the route needs the raw bytes, so it runs in a child context
 * with its own buffer JSON parser while every other fees route keeps parsed JSON.
 */
import { createHmac } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { feesPlugin } from './fees-plugin.js';
import { FeesService } from './fees-service.js';
import { InMemoryFeesRepository } from './in-memory-repository.js';
import { SandboxPaymentAdapter } from './payment-adapter.js';

const TENANT = '00000000-0000-4000-8000-000000000001';
const STUDENT = '00000000-0000-4000-8000-000000000099';
const WEBHOOK_SECRET = 'route-test-webhook-secret';
const URL = '/api/v1/fees/webhooks/razorpay';

function sign(raw: string, secret = WEBHOOK_SECRET): string {
  return createHmac('sha256', secret).update(raw).digest('hex');
}

function captured(invoiceId: string, amount: number, paymentId = 'pay_Route0001') {
  return {
    entity: 'event',
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: paymentId,
          order_id: 'order_Route0001',
          amount,
          currency: 'INR',
          status: 'captured',
          method: 'upi',
          notes: { tenantId: TENANT, invoiceId, payerUserId: 'parent-1' },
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

  beforeEach(async () => {
    repository = new InMemoryFeesRepository();
    const invoice = await new FeesService(repository, new SandboxPaymentAdapter()).createInvoice(
      TENANT,
      'staff-1',
      { studentId: STUDENT, title: 'Tuition', amountCents: 10_000 },
    );
    invoiceId = invoice.id;
    app = gatewayStyleApp();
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
          razorpayWebhook: { webhookSecret: WEBHOOK_SECRET },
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

  it('a signed capture above the remaining balance is refused (4xx), not recorded', async () => {
    const raw = JSON.stringify(captured(invoiceId, 10_001, 'pay_Route0002'));
    const res = await post(raw, sign(raw));
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.statusCode).toBeLessThan(500);
    expect(await repository.listPaymentsForInvoice(TENANT, invoiceId)).toHaveLength(0);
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

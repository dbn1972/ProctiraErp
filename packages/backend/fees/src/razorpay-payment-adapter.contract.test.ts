/**
 * PRC-M512: Razorpay adapter + webhook contract tests against a stubbed provider
 * (a local HTTP server speaking the Orders / Refunds API shapes). No real keys:
 * the live Razorpay test-mode run waits for credentials in the secret manager.
 */
import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FeesService } from './fees-service.js';
import { InMemoryFeesRepository } from './in-memory-repository.js';
import {
  createPaymentAdapterFromEnv,
  OfflineTenderPaymentAdapter,
  UnimplementedLivePaymentAdapter,
} from './payment-adapter.js';
import {
  loadRazorpayConfigFromEnv,
  RAZORPAY_DEFAULT_API_BASE_URL,
  RazorpayPaymentAdapter,
  RazorpayWebhookSignatureError,
  verifyRazorpayWebhookSignature,
} from './razorpay-payment-adapter.js';
import { settleRazorpayWebhook } from './razorpay-webhook.js';

const KEY_ID = 'rzp_test_stubkey';
const KEY_SECRET = 'stub-key-secret';
const WEBHOOK_SECRET = 'stub-webhook-secret';
const TENANT = '00000000-0000-4000-8000-000000000001';
const STUDENT = '00000000-0000-4000-8000-000000000099';

interface StubCall {
  method: string;
  url: string;
  auth: string | undefined;
  idempotency: string | undefined;
  body: Record<string, unknown>;
}

let server: Server;
let baseUrl: string;
const calls: StubCall[] = [];
let refuseNext = false;
/** Invoice id the stubbed order `order_Stub123` was created for. */
let stubOrderInvoiceId = '';

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = await readBody(req);
    calls.push({
      method: req.method ?? '',
      url: req.url ?? '',
      auth: req.headers.authorization,
      idempotency:
        typeof req.headers['x-refund-idempotency'] === 'string'
          ? req.headers['x-refund-idempotency']
          : undefined,
      body,
    });
    const expectedAuth = `Basic ${Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString('base64')}`;
    res.setHeader('Content-Type', 'application/json');
    if (req.headers.authorization !== expectedAuth || refuseNext) {
      refuseNext = false;
      res.statusCode = 401;
      res.end(JSON.stringify({ error: { code: 'BAD_REQUEST_ERROR', description: 'auth' } }));
      return;
    }
    // SR-A2: a provider that accepts the connection and never answers.
    if (req.url === '/v1/payments/pay_Hang001/refund') return;
    // SEC-O1: GET /orders/:id returns the server-set notes (Razorpay Orders API).
    if (req.method === 'GET' && req.url === '/v1/orders/order_Stub123') {
      res.end(
        JSON.stringify({
          id: 'order_Stub123',
          entity: 'order',
          amount: 10_000,
          currency: 'INR',
          status: 'paid',
          notes: { tenantId: TENANT, invoiceId: stubOrderInvoiceId, payerUserId: 'parent-1' },
        }),
      );
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/orders/order_NoNotes1') {
      res.end(JSON.stringify({ id: 'order_NoNotes1', amount: 100, currency: 'INR', notes: [] }));
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/v1/orders/')) {
      res.statusCode = 400;
      res.end(
        JSON.stringify({
          error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' },
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/orders') {
      res.end(
        JSON.stringify({
          id: 'order_Stub123',
          entity: 'order',
          amount: body.amount,
          status: 'created',
        }),
      );
      return;
    }
    const refund = req.url?.match(/^\/v1\/payments\/(pay_[A-Za-z0-9]+)\/refund$/);
    if (req.method === 'POST' && refund) {
      res.end(
        JSON.stringify({
          id: 'rfnd_Stub1',
          payment_id: refund[1],
          amount: body.amount,
          status: 'processed',
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { code: 'NOT_FOUND' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  calls.length = 0;
  refuseNext = false;
});

function adapter(requestTimeoutMs?: number) {
  return new RazorpayPaymentAdapter(
    {
      keyId: KEY_ID,
      keySecret: KEY_SECRET,
      webhookSecret: WEBHOOK_SECRET,
      apiBaseUrl: baseUrl,
    },
    undefined,
    requestTimeoutMs ? { requestTimeoutMs } : {},
  );
}

const resolveOrder = (orderId: string) => adapter().resolveOnlineOrder(orderId);

function signed(event: Record<string, unknown>) {
  const rawBody = JSON.stringify(event);
  return {
    rawBody,
    signature: createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex'),
  };
}

function capturedEvent(invoiceId: string, amount: number, paymentId = 'pay_Stub001') {
  return {
    entity: 'event',
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: paymentId,
          order_id: 'order_Stub123',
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

describe('PRC-M512 Razorpay adapter (stubbed provider)', () => {
  it('charge() opens an order with Basic auth and integer paise, and returns pending', async () => {
    const result = await adapter().charge({
      tenantId: TENANT,
      invoiceId: 'inv-1',
      payerUserId: 'parent-1',
      amountCents: 125_050,
      currency: 'INR',
    });
    expect(result).toMatchObject({
      status: 'pending',
      reference: 'order_Stub123',
      amountCents: 125_050,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/v1/orders' });
    expect(calls[0]!.body).toMatchObject({
      amount: 125_050,
      currency: 'INR',
      notes: { tenantId: TENANT, invoiceId: 'inv-1', payerUserId: 'parent-1' },
    });
  });

  it('charge() fails closed when the provider refuses; recordPayment never marks the invoice paid', async () => {
    refuseNext = true;
    const refused = await adapter().charge({
      tenantId: TENANT,
      invoiceId: 'inv-1',
      payerUserId: 'p',
      amountCents: 100,
      currency: 'INR',
    });
    expect(refused.status).toBe('failed');

    const repository = new InMemoryFeesRepository();
    const service = new FeesService(repository, adapter());
    const invoice = await service.createInvoice(TENANT, 'staff-1', {
      studentId: STUDENT,
      title: 'Tuition',
      amountCents: 10_000,
    });
    await expect(
      service.recordPayment(TENANT, 'parent-1', { invoiceId: invoice.id }),
    ).rejects.toThrow(/pending/);
    expect((await service.getInvoice(TENANT, invoice.id)).status).toBe('open');
    expect(await repository.listPaymentsForInvoice(TENANT, invoice.id)).toHaveLength(0);
  });

  it('refund() calls the Refunds API for a captured payment id', async () => {
    const refund = await adapter().refund('pay_Stub001', 2_500, { invoiceId: 'inv-1' });
    expect(refund).toEqual({ refundId: 'rfnd_Stub1', status: 'processed', amountCents: 2_500 });
    expect(calls[0]).toMatchObject({
      url: '/v1/payments/pay_Stub001/refund',
      body: { amount: 2_500 },
    });
    await expect(adapter().refund('../orders', 1)).rejects.toThrow(/Razorpay payment id/);
  });

  it('SR-A3: refund() sends X-Refund-Idempotency when a key is given', async () => {
    await adapter().refund(
      'pay_Stub001',
      2_500,
      { invoiceId: 'inv-1' },
      'fees-refund-abc123def456',
    );
    expect(calls[0]).toMatchObject({
      url: '/v1/payments/pay_Stub001/refund',
      idempotency: 'fees-refund-abc123def456',
    });
    await expect(adapter().refund('pay_Stub001', 2_500, {}, 'short')).rejects.toThrow(
      /idempotency key/,
    );
  });

  it('SR-A2: a provider that never answers is aborted after the request timeout', async () => {
    const started = Date.now();
    await expect(adapter(100).refund('pay_Hang001', 2_500, {})).rejects.toMatchObject({
      name: 'RazorpayApiError',
      code: 'PROVIDER_TIMEOUT',
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  }, 3_000);

  it('SEC-O1: resolveOnlineOrder reads tenant, invoice and payer from the order notes', async () => {
    stubOrderInvoiceId = '00000000-0000-4000-8000-0000000000aa';
    expect(await adapter().resolveOnlineOrder('order_Stub123')).toEqual({
      orderId: 'order_Stub123',
      tenantId: TENANT,
      invoiceId: stubOrderInvoiceId,
      payerUserId: 'parent-1',
      amountCents: 10_000,
      currency: 'INR',
    });
    expect(calls.at(-1)).toMatchObject({ method: 'GET', url: '/v1/orders/order_Stub123' });
    // Unknown order (Razorpay 400) and an order without our notes are not bound.
    expect(await adapter().resolveOnlineOrder('order_Missing01')).toBeNull();
    expect(await adapter().resolveOnlineOrder('order_NoNotes1')).toBeNull();
    // Not an order id: no request at all.
    const before = calls.length;
    expect(await adapter().resolveOnlineOrder('../payments')).toBeNull();
    expect(calls.length).toBe(before);
  });

  it('createPaymentAdapterFromEnv picks Razorpay only in live mode with all three secrets', () => {
    const live = {
      PROVIDER_MODE: 'live',
      RAZORPAY_KEY_ID: KEY_ID,
      RAZORPAY_KEY_SECRET: KEY_SECRET,
      RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    };
    // PR A T1.3: Razorpay is wrapped so staff cash tenders stay offline.
    const picked = createPaymentAdapterFromEnv(live);
    expect(picked).toBeInstanceOf(OfflineTenderPaymentAdapter);
    expect(picked.onlineCheckout).toEqual({ provider: 'razorpay', keyId: KEY_ID });
    expect(createPaymentAdapterFromEnv({ ...live, RAZORPAY_WEBHOOK_SECRET: '' })).toBeInstanceOf(
      UnimplementedLivePaymentAdapter,
    );
  });
});

describe('PRC-M512 Razorpay webhook settlement', () => {
  let repository: InMemoryFeesRepository;
  let invoiceId: string;
  beforeEach(async () => {
    repository = new InMemoryFeesRepository();
    const staff = new FeesService(repository);
    const invoice = await staff.createInvoice(TENANT, 'staff-1', {
      studentId: STUDENT,
      title: 'Tuition',
      amountCents: 10_000,
    });
    invoiceId = invoice.id;
    stubOrderInvoiceId = invoice.id;
  });

  it('verifies the signature in constant time and rejects a tampered body', () => {
    const { rawBody, signature } = signed(capturedEvent(invoiceId, 10_000));
    expect(verifyRazorpayWebhookSignature(rawBody, signature, WEBHOOK_SECRET)).toBe(true);
    expect(
      verifyRazorpayWebhookSignature(rawBody.replace('10000', '1'), signature, WEBHOOK_SECRET),
    ).toBe(false);
    expect(verifyRazorpayWebhookSignature(rawBody, undefined, WEBHOOK_SECRET)).toBe(false);
    expect(verifyRazorpayWebhookSignature(rawBody, 'zz', WEBHOOK_SECRET)).toBe(false);
  });

  it('a verified payment.captured settles the invoice once; a redelivery replays', async () => {
    const { rawBody, signature } = signed(capturedEvent(invoiceId, 10_000));
    const first = await settleRazorpayWebhook({
      repository,
      rawBody,
      signature,
      webhookSecret: WEBHOOK_SECRET,
      resolveOrder,
    });
    expect(first).toMatchObject({ settled: true, idempotent: false, invoiceStatus: 'paid' });
    const again = await settleRazorpayWebhook({
      repository,
      rawBody,
      signature,
      webhookSecret: WEBHOOK_SECRET,
      resolveOrder,
    });
    expect(again).toMatchObject({ settled: true, idempotent: true });
    const payments = await repository.listPaymentsForInvoice(TENANT, invoiceId);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      amountCents: 10_000,
      method: 'upi',
      payerUserId: 'parent-1',
      idempotencyKey: 'razorpay:pay_Stub001',
    });
  });

  it('a bad signature writes nothing; other events are ignored', async () => {
    const { rawBody } = signed(capturedEvent(invoiceId, 10_000));
    await expect(
      settleRazorpayWebhook({
        repository,
        rawBody,
        signature: 'a'.repeat(64),
        webhookSecret: WEBHOOK_SECRET,
        resolveOrder,
      }),
    ).rejects.toBeInstanceOf(RazorpayWebhookSignatureError);
    const failedEvent = signed({ event: 'payment.failed', payload: {} });
    expect(
      await settleRazorpayWebhook({
        repository,
        ...failedEvent,
        webhookSecret: WEBHOOK_SECRET,
        resolveOrder,
      }),
    ).toEqual({ settled: false, reason: 'ignored_event' });
    expect(await repository.listPaymentsForInvoice(TENANT, invoiceId)).toHaveLength(0);
  });

  it('SR-A1: a captured amount above the remaining balance is returned as unapplied, not recorded', async () => {
    const { rawBody, signature } = signed(capturedEvent(invoiceId, 10_001, 'pay_Stub002'));
    const outcome = await settleRazorpayWebhook({
      repository,
      rawBody,
      signature,
      webhookSecret: WEBHOOK_SECRET,
      resolveOrder,
    });
    expect(outcome).toEqual({
      settled: false,
      reason: 'unapplied_capture',
      unapplied: {
        reason: 'ledger_refused',
        errorCode: 'BUSINESS_RULE_ERROR',
        providerPaymentId: 'pay_Stub002',
        orderId: 'order_Stub123',
        amountCents: 10_001,
        currency: 'INR',
        tenantId: TENANT,
        invoiceId,
      },
    });
    expect(await repository.listPaymentsForInvoice(TENANT, invoiceId)).toHaveLength(0);
  });

  it('SR-A1: a verified capture without amount fields is returned as unapplied (malformed)', async () => {
    const event = capturedEvent(invoiceId, 10_000, 'pay_Stub003');
    delete (event.payload.payment.entity as { amount?: number }).amount;
    const { rawBody, signature } = signed(event);
    expect(
      await settleRazorpayWebhook({
        repository,
        rawBody,
        signature,
        webhookSecret: WEBHOOK_SECRET,
        resolveOrder,
      }),
    ).toMatchObject({
      settled: false,
      reason: 'unapplied_capture',
      unapplied: { reason: 'malformed_event', providerPaymentId: 'pay_Stub003', tenantId: null },
    });
  });
});

describe('PR A T1.2 RAZORPAY_API_BASE_URL guard', () => {
  const secrets = {
    RAZORPAY_KEY_ID: KEY_ID,
    RAZORPAY_KEY_SECRET: KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
  };
  it('unset keeps the real Razorpay endpoint', () => {
    const config = loadRazorpayConfigFromEnv({ ...secrets, NODE_ENV: 'production' });
    expect(config?.apiBaseUrl).toBeUndefined();
    expect(RAZORPAY_DEFAULT_API_BASE_URL).toBe('https://api.razorpay.com/v1');
  });
  it('production + override without ALLOW_PROVIDER_EMULATORS throws', () => {
    expect(() =>
      loadRazorpayConfigFromEnv({
        ...secrets,
        NODE_ENV: 'production',
        RAZORPAY_API_BASE_URL: 'http://razorpay-emulator:4000/v1',
      }),
    ).toThrow(/RAZORPAY_API_BASE_URL.*ALLOW_PROVIDER_EMULATORS/);
  });
  it('production + override + ALLOW_PROVIDER_EMULATORS=1 uses the override', () => {
    const config = loadRazorpayConfigFromEnv({
      ...secrets,
      NODE_ENV: 'production',
      ALLOW_PROVIDER_EMULATORS: '1',
      RAZORPAY_API_BASE_URL: 'http://razorpay-emulator:4000/v1/',
    });
    expect(config?.apiBaseUrl).toBe('http://razorpay-emulator:4000/v1');
  });
});

describe('PR A T1.9 against the UAT Razorpay emulator (interop with the real app code)', () => {
  // The emulator is the committed UAT container code (infrastructure/uat-ec2/emulators).
  const EMU_KEY_ID = 'rzp_test_Interop000001';
  const EMU_KEY_SECRET = 'interop-key-secret';
  const EMU_WEBHOOK_SECRET = 'interop-webhook-secret';
  const CAPTURE = 'interop-capture-token';
  const hooks: Array<{ raw: string; signature: string | undefined }> = [];
  let receiver: Server;
  let emulator: Server;
  let emuBase: string;

  beforeAll(async () => {
    const { createEmulatorServer } =
      await import('../../../../infrastructure/uat-ec2/emulators/provider-emulator.mjs');
    receiver = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const sig = req.headers['x-razorpay-signature'];
      hooks.push({
        raw: Buffer.concat(chunks).toString('utf8'),
        signature: typeof sig === 'string' ? sig : undefined,
      });
      res.end('{}');
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    const hookUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
    emulator = createEmulatorServer('razorpay', {
      RAZORPAY_KEY_ID: EMU_KEY_ID,
      RAZORPAY_KEY_SECRET: EMU_KEY_SECRET,
      RAZORPAY_WEBHOOK_SECRET: EMU_WEBHOOK_SECRET,
      RAZORPAY_EMULATOR_WEBHOOK_URL: hookUrl,
      EMULATOR_CAPTURE_TOKEN: CAPTURE,
    });
    await new Promise<void>((resolve) => emulator.listen(0, '127.0.0.1', resolve));
    emuBase = `http://127.0.0.1:${(emulator.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => emulator.close(() => resolve()));
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
  });

  it('order -> emulator checkout -> signed webhook settles -> provider refund', async () => {
    const live = loadRazorpayConfigFromEnv({
      NODE_ENV: 'test',
      RAZORPAY_KEY_ID: EMU_KEY_ID,
      RAZORPAY_KEY_SECRET: EMU_KEY_SECRET,
      RAZORPAY_WEBHOOK_SECRET: EMU_WEBHOOK_SECRET,
      RAZORPAY_API_BASE_URL: `${emuBase}/v1`,
    })!;
    const razorpay = new OfflineTenderPaymentAdapter(new RazorpayPaymentAdapter(live));
    const repository = new InMemoryFeesRepository();
    const service = new FeesService(repository, razorpay);
    const invoice = await service.createInvoice(TENANT, 'bursar-1', {
      studentId: STUDENT,
      title: 'Interop',
      amountCents: 150_000,
    });
    const order = await service.createOnlinePaymentOrder(TENANT, 'parent-1', invoice.id);
    expect(order.orderId).toMatch(/^order_[A-Za-z0-9]{14}$/);

    const pay = await fetch(`${emuBase}/_emulator/checkout/${order.orderId}/pay`, {
      method: 'POST',
      headers: { authorization: `Bearer ${CAPTURE}`, 'content-type': 'application/json' },
      body: '{"method":"upi"}',
    });
    expect(pay.status).toBe(200);
    expect(hooks).toHaveLength(1);
    // SR-A4: like the real checkout, the emulator does not copy order notes into the
    // payment; settlement resolves the invoice from the server-created order.
    const hookEntity = (
      JSON.parse(hooks[0]!.raw) as {
        payload: { payment: { entity: { notes: unknown; order_id: string } } };
      }
    ).payload.payment.entity;
    expect(hookEntity.notes).toEqual({});
    expect(hookEntity.order_id).toBe(order.orderId);
    const settled = await settleRazorpayWebhook({
      repository,
      rawBody: hooks[0]!.raw,
      signature: hooks[0]!.signature,
      webhookSecret: EMU_WEBHOOK_SECRET,
      resolveOrder: (orderId) => razorpay.resolveOnlineOrder!(orderId),
    });
    expect(settled).toMatchObject({ settled: true, invoiceStatus: 'paid' });
    // Signed with the configured secret only: another secret does not verify.
    expect(verifyRazorpayWebhookSignature(hooks[0]!.raw, hooks[0]!.signature, 'other-secret')).toBe(
      false,
    );

    const [payment] = await repository.listPaymentsForInvoice(TENANT, invoice.id);
    const refund = await service.recordRefund(TENANT, 'bursar-1', {
      invoiceId: invoice.id,
      paymentId: payment!.id,
      amountCents: 50_000,
      reason: 'interop refund',
    });
    expect(refund.status).toBe('posted');
    const state = (await (
      await fetch(`${emuBase}/_emulator/state`, { headers: { authorization: `Bearer ${CAPTURE}` } })
    ).json()) as { refunds: Array<{ payment_id: string; amount: number; notes: unknown }> };
    expect(state.refunds).toHaveLength(1);
    expect(state.refunds[0]).toMatchObject({
      payment_id: payment!.idempotencyKey!.slice('razorpay:'.length),
      amount: 50_000,
      notes: { invoiceId: invoice.id, refundRowId: refund.id },
    });

    // SR-A3: the same idempotent refund request again returns the first refund and
    // refunds nothing more at the provider.
    const providerPaymentId = payment!.idempotencyKey!.slice('razorpay:'.length);
    const firstRefund = state.refunds[0] as unknown as { id: string };
    const key = 'fees-refund-interop0000000001';
    const r1 = await new RazorpayPaymentAdapter(live).refund(providerPaymentId, 10_000, {}, key);
    const r2 = await new RazorpayPaymentAdapter(live).refund(providerPaymentId, 10_000, {}, key);
    expect(r2.refundId).toBe(r1.refundId);
    expect(r1.refundId).not.toBe(firstRefund.id);
    const after = (await (
      await fetch(`${emuBase}/_emulator/state`, { headers: { authorization: `Bearer ${CAPTURE}` } })
    ).json()) as { refunds: unknown[]; payments: Array<{ amount_refunded: number }> };
    expect(after.refunds).toHaveLength(2);
    expect(after.payments[0]!.amount_refunded).toBe(60_000);
  });
});

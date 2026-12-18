/**
 * W2-INT-03: live PSP mode must not silently succeed via sandbox stub.
 * W1-ARCH-08: production refuses silent sandbox defaults.
 */
import { describe, expect, it } from 'vitest';

import {
  createPaymentAdapterFromEnv,
  OfflineTenderPaymentAdapter,
  UnimplementedLivePaymentAdapter,
} from './payment-adapter.js';
import type { ChargeInput, ChargeResult, PaymentAdapter } from './payment-adapter.js';
import { resolveRazorpayWebhookConfig } from './razorpay-payment-adapter.js';

describe('W2-INT-03 fees payment adapter honesty', () => {
  it('fails closed when PROVIDER_MODE=live (PSP adapter not implemented)', async () => {
    const adapter = createPaymentAdapterFromEnv({
      PROVIDER_MODE: 'live',
      PSP_API_KEY: 'pk_live_stub',
    });
    const result = await adapter.charge({
      tenantId: 't1',
      invoiceId: 'inv-1',
      payerUserId: 'u1',
      amountCents: 1000,
      currency: 'INR',
    });
    expect(result.status).toBe('failed');
    expect(result.reference).toMatch(/live-psp-unimplemented|refused/);
  });

  it('sandbox still succeeds with sandbox reference', async () => {
    const adapter = createPaymentAdapterFromEnv({});
    const result = await adapter.charge({
      tenantId: 't1',
      invoiceId: 'inv-2',
      payerUserId: 'u1',
      amountCents: 500,
      currency: 'INR',
    });
    expect(result.status).toBe('succeeded');
    expect(result.reference).toMatch(/^sandbox-/);
  });

  it('W1-ARCH-08: throws when production would silently use sandbox PSP', () => {
    expect(() => createPaymentAdapterFromEnv({ NODE_ENV: 'production' })).toThrow(/W1-ARCH-08/);
  });

  it('W1-ARCH-08: allows sandbox PSP in production with explicit opt-in', async () => {
    const adapter = createPaymentAdapterFromEnv({
      NODE_ENV: 'production',
      ALLOW_SANDBOX_PROVIDERS: '1',
    });
    const result = await adapter.charge({
      tenantId: 't1',
      invoiceId: 'inv-3',
      payerUserId: 'u1',
      amountCents: 250,
      currency: 'INR',
    });
    expect(result.status).toBe('succeeded');
    expect(result.reference).toMatch(/^sandbox-/);
  });
});

describe('PR A T1.3 live Razorpay adapter contract and offline tenders', () => {
  const live = {
    NODE_ENV: 'test',
    PROVIDER_MODE_FEES: 'live',
    RAZORPAY_KEY_ID: 'rzp_test_contract',
    RAZORPAY_KEY_SECRET: 'contract-key-secret',
    RAZORPAY_WEBHOOK_SECRET: 'contract-webhook-secret',
    // Unroutable: any provider call fails fast instead of reaching the network.
    RAZORPAY_API_BASE_URL: 'http://127.0.0.1:9/v1',
  };
  const input = {
    tenantId: 't1',
    invoiceId: 'inv-cash-1',
    payerUserId: 'staff-1',
    amountCents: 1000,
    currency: 'INR',
  };

  it('a cash tender succeeds without any provider call', async () => {
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      calls.push(String(url));
      throw new Error('no network in this test');
    }) as typeof fetch;
    try {
      const adapter = createPaymentAdapterFromEnv(live);
      expect(adapter).toBeInstanceOf(OfflineTenderPaymentAdapter);
      const result = await adapter.charge({ ...input, method: 'cash' });
      expect(result).toMatchObject({ status: 'succeeded', method: 'cash', amountCents: 1000 });
      expect(result.reference).toBe('cash-inv-cash');
      expect(calls).toHaveLength(0);
      // A card charge is delegated to Razorpay (here unreachable -> fail closed).
      const card = await adapter.charge({ ...input, method: 'card' });
      expect(card.status).toBe('failed');
      expect(calls).toHaveLength(1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('exposes the public checkout key id and a provider refund hook', () => {
    const adapter = createPaymentAdapterFromEnv(live);
    expect(adapter.onlineCheckout).toEqual({ provider: 'razorpay', keyId: 'rzp_test_contract' });
    expect(typeof adapter.refundProviderPayment).toBe('function');
  });

  it('live without Razorpay stays UnimplementedLivePaymentAdapter (no checkout, no refund)', () => {
    const adapter = createPaymentAdapterFromEnv({ PROVIDER_MODE_FEES: 'live' });
    expect(adapter).toBeInstanceOf(UnimplementedLivePaymentAdapter);
    expect(adapter.onlineCheckout).toBeUndefined();
    expect(adapter.refundProviderPayment).toBeUndefined();
  });

  it('D-UFG-01: a staff counter tender (upi, card) succeeds without any provider call', async () => {
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      calls.push(String(url));
      throw new Error('no network in this test');
    }) as typeof fetch;
    try {
      const adapter = createPaymentAdapterFromEnv(live);
      for (const method of ['upi', 'card'] as const) {
        const result = await adapter.charge({ ...input, method, counterTender: true });
        expect(result).toMatchObject({ status: 'succeeded', method, amountCents: 1000 });
        expect(result.reference).toBe(`${method}-inv-cash`);
      }
      expect(calls).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('resolveRazorpayWebhookConfig is null in sandbox or with partial config', () => {
    expect(resolveRazorpayWebhookConfig(live)).toEqual({
      webhookSecret: 'contract-webhook-secret',
    });
    expect(resolveRazorpayWebhookConfig({ ...live, PROVIDER_MODE_FEES: 'sandbox' })).toBeNull();
    expect(resolveRazorpayWebhookConfig({ ...live, RAZORPAY_WEBHOOK_SECRET: '' })).toBeNull();
    expect(resolveRazorpayWebhookConfig({})).toBeNull();
  });
});

describe('D-UFG-01 OfflineTenderPaymentAdapter counter-tender boundary', () => {
  const input = {
    tenantId: 't1',
    invoiceId: 'inv-ctr-1',
    payerUserId: 'staff-1',
    amountCents: 550,
    currency: 'INR',
  };
  function pendingInner() {
    const seen: ChargeInput[] = [];
    const inner: PaymentAdapter = {
      async charge(charge: ChargeInput): Promise<ChargeResult> {
        seen.push(charge);
        return {
          status: 'pending',
          method: charge.method ?? 'card',
          amountCents: charge.amountCents,
          reference: 'order_pending',
        };
      },
    };
    return { adapter: new OfflineTenderPaymentAdapter(inner), seen };
  }

  it('settles upi and card offline only when the route marked a counter tender', async () => {
    const { adapter, seen } = pendingInner();
    const upi = await adapter.charge({ ...input, method: 'upi', counterTender: true });
    expect(upi).toEqual({
      status: 'succeeded',
      method: 'upi',
      amountCents: 550,
      reference: 'upi-inv-ctr-',
    });
    const card = await adapter.charge({ ...input, method: 'card', counterTender: true });
    expect(card).toMatchObject({ status: 'succeeded', method: 'card', reference: 'card-inv-ctr-' });
    expect(seen).toHaveLength(0);
  });

  it('delegates upi and card to the PSP when not a counter tender (self-pay)', async () => {
    const { adapter, seen } = pendingInner();
    expect((await adapter.charge({ ...input, method: 'upi' })).status).toBe('pending');
    expect((await adapter.charge({ ...input, method: 'card', counterTender: false })).status).toBe(
      'pending',
    );
    expect(seen.map((c) => c.method)).toEqual(['upi', 'card']);
  });

  it('never settles the sandbox tender (or a missing method) offline in live mode', async () => {
    const { adapter, seen } = pendingInner();
    expect(
      (await adapter.charge({ ...input, method: 'sandbox', counterTender: true })).status,
    ).toBe('pending');
    expect((await adapter.charge({ ...input, counterTender: true })).status).toBe('pending');
    expect(seen).toHaveLength(2);
  });

  it('cash stays offline with or without the counter-tender flag', async () => {
    const { adapter, seen } = pendingInner();
    expect((await adapter.charge({ ...input, method: 'cash' })).status).toBe('succeeded');
    expect((await adapter.charge({ ...input, method: 'cash', counterTender: true })).status).toBe(
      'succeeded',
    );
    expect(seen).toHaveLength(0);
  });
});

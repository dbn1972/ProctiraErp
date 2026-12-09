/**
 * PR A T1.4 — online payment orders and provider refunds in FeesService.
 *
 * - createOnlinePaymentOrder opens a PSP order for the remaining balance and returns
 *   only public checkout data; it is refused for paid invoices and for adapters
 *   without an online checkout (sandbox / unimplemented live).
 * - recordRefund refunds a Razorpay-settled payment at the provider (inside the
 *   invoice lock, before the ledger row); a provider refusal writes nothing, and a
 *   Razorpay payment is never refunded ledger-only.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '@proctira/common';
import { FeesService } from './fees-service.js';
import { InMemoryFeesRepository } from './in-memory-repository.js';
import {
  SandboxPaymentAdapter,
  type ChargeInput,
  type ChargeResult,
  type PaymentAdapter,
} from './payment-adapter.js';

const TENANT = '00000000-0000-4000-8000-000000000001';
const STUDENT = '00000000-0000-4000-8000-000000000099';

interface RefundCall {
  providerPaymentId: string;
  amountCents: number;
  notes: Record<string, string>;
  idempotencyKey?: string;
}

/** Online PSP stub: orders are pending; staff/webhook settlement is modelled with succeeded. */
class StubOnlineAdapter implements PaymentAdapter {
  readonly onlineCheckout = { provider: 'razorpay' as const, keyId: 'rzp_test_stub' };
  readonly charges: ChargeInput[] = [];
  readonly refunds: RefundCall[] = [];
  settleNext = false;
  refuseRefund = false;
  orderReference = 'order_Stub0001';

  async charge(input: ChargeInput): Promise<ChargeResult> {
    this.charges.push(input);
    if (this.settleNext) {
      this.settleNext = false;
      return {
        status: 'succeeded',
        method: 'upi',
        amountCents: input.amountCents,
        reference: 'pay_Stub0001',
      };
    }
    return {
      status: 'pending',
      method: input.method ?? 'card',
      amountCents: input.amountCents,
      reference: this.orderReference,
    };
  }

  async refundProviderPayment(
    providerPaymentId: string,
    amountCents: number,
    notes: Record<string, string>,
    idempotencyKey?: string,
  ) {
    if (this.refuseRefund) throw new Error('provider refused');
    this.refunds.push({
      providerPaymentId,
      amountCents,
      notes,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
    return { refundId: 'rfnd_Stub0001', status: 'processed', amountCents };
  }
}

describe('PR A T1.4 FeesService.createOnlinePaymentOrder', () => {
  let repository: InMemoryFeesRepository;
  let adapter: StubOnlineAdapter;
  let service: FeesService;
  let invoiceId: string;

  beforeEach(async () => {
    repository = new InMemoryFeesRepository();
    adapter = new StubOnlineAdapter();
    service = new FeesService(repository, adapter);
    const invoice = await service.createInvoice(TENANT, 'staff-1', {
      studentId: STUDENT,
      title: 'Tuition',
      amountCents: 10_000,
    });
    invoiceId = invoice.id;
  });

  it('opens an order for the remaining balance with public checkout data only', async () => {
    adapter.settleNext = true;
    await service.recordPayment(TENANT, 'staff-1', { invoiceId, amountCents: 4_000 });
    const order = await service.createOnlinePaymentOrder(TENANT, 'parent-1', invoiceId);
    expect(order).toEqual({
      provider: 'razorpay',
      orderId: 'order_Stub0001',
      keyId: 'rzp_test_stub',
      amountCents: 6_000,
      currency: 'INR',
      invoiceId,
    });
    const last = adapter.charges.at(-1)!;
    expect(last).toMatchObject({ tenantId: TENANT, invoiceId, payerUserId: 'parent-1' });
    expect(last.amountCents).toBe(6_000);
    expect(await repository.listPaymentsForInvoice(TENANT, invoiceId)).toHaveLength(1);
  });

  it('refuses a paid invoice', async () => {
    adapter.settleNext = true;
    await service.recordPayment(TENANT, 'staff-1', { invoiceId });
    await expect(service.createOnlinePaymentOrder(TENANT, 'parent-1', invoiceId)).rejects.toThrow(
      /paid/,
    );
  });

  it('returns 409 ONLINE_PAYMENT_UNAVAILABLE for an adapter without online checkout', async () => {
    const sandbox = new FeesService(repository, new SandboxPaymentAdapter());
    const error = await sandbox
      .createOnlinePaymentOrder(TENANT, 'parent-1', invoiceId)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ statusCode: 409, code: 'ONLINE_PAYMENT_UNAVAILABLE' });
  });

  it('a provider that does not return a pending order is refused', async () => {
    adapter.orderReference = 'razorpay-order-refused';
    await expect(
      service.createOnlinePaymentOrder(TENANT, 'parent-1', invoiceId),
    ).rejects.toMatchObject({ statusCode: 422 });
  });
});

describe('PR A T1.4 provider refunds for Razorpay-settled payments', () => {
  let repository: InMemoryFeesRepository;
  let adapter: StubOnlineAdapter;
  let service: FeesService;
  let invoiceId: string;
  let paymentId: string;

  beforeEach(async () => {
    repository = new InMemoryFeesRepository();
    adapter = new StubOnlineAdapter();
    service = new FeesService(repository, adapter);
    const invoice = await service.createInvoice(TENANT, 'staff-1', {
      studentId: STUDENT,
      title: 'Tuition',
      amountCents: 10_000,
    });
    invoiceId = invoice.id;
    adapter.settleNext = true;
    const settled = await service.recordPayment(TENANT, 'psp:razorpay', {
      invoiceId,
      payerUserId: 'parent-1',
      idempotencyKey: 'razorpay:pay_Stub0001',
    });
    paymentId = settled.payment.id;
  });

  it('calls the provider once with the pay_ id, then posts the ledger refund', async () => {
    const refund = await service.recordRefund(TENANT, 'bursar-1', {
      invoiceId,
      paymentId,
      amountCents: 2_500,
      reason: 'X1 refund',
    });
    expect(adapter.refunds).toEqual([
      {
        providerPaymentId: 'pay_Stub0001',
        amountCents: 2_500,
        notes: { invoiceId, refundRowId: refund.id },
        idempotencyKey: expect.stringMatching(/^fees-refund-[0-9a-f]{40}$/),
      },
    ]);
    expect(refund).toMatchObject({ paymentId, amountCents: 2_500, status: 'posted' });
    const ledger = await repository.listLedgerForInvoice(TENANT, invoiceId);
    expect(ledger.some((entry) => entry.account === 'fee_revenue' && entry.side === 'debit')).toBe(
      true,
    );
  });

  it('a provider refusal writes no refund row and no journal', async () => {
    adapter.refuseRefund = true;
    const ledgerBefore = (await repository.listLedgerForInvoice(TENANT, invoiceId)).length;
    await expect(
      service.recordRefund(TENANT, 'bursar-1', {
        invoiceId,
        paymentId,
        amountCents: 2_500,
        reason: 'X1 refund',
      }),
    ).rejects.toThrow();
    expect(await repository.listRefundsForInvoice(TENANT, invoiceId)).toHaveLength(0);
    expect((await repository.listLedgerForInvoice(TENANT, invoiceId)).length).toBe(ledgerBefore);
  });

  it('refuses (409) a Razorpay payment when the adapter cannot refund at the provider', async () => {
    const ledgerOnly = new FeesService(repository, new SandboxPaymentAdapter());
    await expect(
      ledgerOnly.recordRefund(TENANT, 'bursar-1', {
        invoiceId,
        paymentId,
        amountCents: 1_000,
        reason: 'ledger only',
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await repository.listRefundsForInvoice(TENANT, invoiceId)).toHaveLength(0);
  });

  it('a non-Razorpay payment refund stays ledger-only (no provider call)', async () => {
    const other = await new FeesService(repository, new SandboxPaymentAdapter()).createInvoice(
      TENANT,
      'staff-1',
      { studentId: STUDENT, title: 'Bus', amountCents: 3_000 },
    );
    const sandbox = new FeesService(repository, new SandboxPaymentAdapter());
    const paid = await sandbox.recordPayment(TENANT, 'staff-1', { invoiceId: other.id });
    await service.recordRefund(TENANT, 'bursar-1', {
      invoiceId: other.id,
      paymentId: paid.payment.id,
      amountCents: 1_000,
      reason: 'overcharge',
    });
    expect(adapter.refunds).toHaveLength(0);
  });

  it('SR-A3: a retry after a lost ledger commit reuses the provider idempotency key and notes', async () => {
    const input = { invoiceId, paymentId, amountCents: 2_500, reason: 'X1 refund' };
    // The provider accepts, then the ledger write fails (lost commit).
    vi.spyOn(repository, 'createRefund').mockRejectedValueOnce(new Error('commit lost'));
    await expect(service.recordRefund(TENANT, 'bursar-1', input)).rejects.toThrow(/commit lost/);
    expect(await repository.listRefundsForInvoice(TENANT, invoiceId)).toHaveLength(0);
    const retried = await service.recordRefund(TENANT, 'bursar-1', input);
    expect(adapter.refunds).toHaveLength(2);
    const [first, second] = adapter.refunds;
    expect(first!.idempotencyKey).toMatch(/^fees-refund-[0-9a-f]{40}$/);
    // Same key and identical body: the provider returns the first refund, not a second one.
    expect(second).toEqual(first);
    expect(second!.notes).toEqual({ invoiceId, refundRowId: retried.id });
  });

  it('SR-A3: a later, separate refund on the same payment gets a new idempotency key', async () => {
    const input = { invoiceId, paymentId, amountCents: 2_500, reason: 'partial' };
    await service.recordRefund(TENANT, 'bursar-1', input);
    await service.recordRefund(TENANT, 'bursar-1', input);
    expect(adapter.refunds).toHaveLength(2);
    expect(adapter.refunds[0]!.idempotencyKey).not.toBe(adapter.refunds[1]!.idempotencyKey);
    expect(await repository.listRefundsForInvoice(TENANT, invoiceId)).toHaveLength(2);
  });
});

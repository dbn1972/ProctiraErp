/**
 * PRC-M512: settle a verified Razorpay `payment.captured` webhook into the fee ledger.
 *
 * The signature is checked before anything is parsed or written. The captured payment
 * is recorded through FeesService.recordPayment (invoice lock, remaining-balance cap,
 * receipt, journal) with a charge adapter bound to exactly that captured payment, and
 * the Razorpay payment id as idempotency key, so a redelivered webhook replays.
 *
 * SEC-O1 / SR-A4: the tenant, invoice and payer come from the server-created order
 * (`resolveOrder(order_id)`), never from the payment notes, which the client controls
 * at checkout.
 *
 * SR-A1: a verified capture that cannot be applied (malformed event, no order or an
 * order without a binding, or a ledger refusal such as an over-balance second order or
 * a paid/void invoice) is returned as `unapplied_capture` so the route can acknowledge
 * it and record it. Only deterministic refusals (AppError 4xx) are "unapplied"; a
 * transient failure (provider or database down) propagates so the PSP retries.
 */
import { AppError } from '@proctira/common';
import type { PgQueryable } from '@proctira/database';

import type {
  FeeInvoiceEntity,
  FeePaymentEntity,
  FeeReceiptEntity,
  FeesRepository,
} from './fees-repository.js';
import { FeesService } from './fees-service.js';
import type { OnlineOrderBinding } from './payment-adapter.js';
import {
  parseRazorpayWebhook,
  RazorpayMalformedCaptureError,
  VerifiedCapturedPaymentAdapter,
  type RazorpayCapturedEvent,
  type RazorpayCapturedPayment,
} from './razorpay-payment-adapter.js';

export const RAZORPAY_PSP_ACTOR = 'psp:razorpay';

const PAYMENT_KEY_PREFIX = 'razorpay:';

/** Why a verified capture was not applied to the ledger. */
export type RazorpayUnappliedReason =
  'malformed_event' | 'no_order' | 'order_not_bound' | 'ledger_refused';

/** SR-A1: what is known about a verified capture the ledger did not apply (no PII). */
export interface RazorpayUnappliedCapture {
  reason: RazorpayUnappliedReason;
  /** Stable error code of the ledger refusal (`ledger_refused` only). */
  errorCode: string | null;
  providerPaymentId: string | null;
  orderId: string | null;
  amountCents: number | null;
  currency: string | null;
  /** From the server-created order; null when no order binding was found. */
  tenantId: string | null;
  invoiceId: string | null;
}

export type RazorpayOrderResolver = (orderId: string) => Promise<OnlineOrderBinding | null>;

export type RazorpayWebhookOutcome =
  | { settled: false; reason: 'ignored_event' }
  | { settled: false; reason: 'unapplied_capture'; unapplied: RazorpayUnappliedCapture }
  | {
      settled: true;
      idempotent: boolean;
      captured: RazorpayCapturedPayment;
      paymentId: string;
      invoiceStatus: string;
    };

function unapplied(
  reason: RazorpayUnappliedReason,
  event: Partial<RazorpayCapturedEvent>,
  binding: OnlineOrderBinding | null,
  errorCode: string | null = null,
): RazorpayWebhookOutcome {
  return {
    settled: false,
    reason: 'unapplied_capture',
    unapplied: {
      reason,
      errorCode,
      providerPaymentId: event.providerPaymentId ?? null,
      orderId: event.orderId ?? null,
      amountCents: event.amountCents ?? null,
      currency: event.currency ?? null,
      tenantId: binding?.tenantId ?? null,
      invoiceId: binding?.invoiceId ?? null,
    },
  };
}

export async function settleRazorpayWebhook(input: {
  repository: FeesRepository;
  rawBody: string | Buffer;
  signature: string | undefined;
  webhookSecret: string;
  /** SEC-O1: looks up the server-created order by `order_id` (provider Orders API). */
  resolveOrder: RazorpayOrderResolver;
  /** PR A T1.5: same-transaction audit for the settlement (Postgres repository only). */
  appendAuditInTxn?: (
    client: PgQueryable,
    settlement: { invoice: FeeInvoiceEntity; payment: FeePaymentEntity; receipt: FeeReceiptEntity },
  ) => Promise<void>;
}): Promise<RazorpayWebhookOutcome> {
  let event: RazorpayCapturedEvent | null;
  try {
    event = parseRazorpayWebhook(input.rawBody, input.signature, input.webhookSecret);
  } catch (error) {
    if (error instanceof RazorpayMalformedCaptureError) {
      return unapplied(
        'malformed_event',
        { providerPaymentId: error.providerPaymentId ?? undefined, orderId: error.orderId },
        null,
      );
    }
    throw error;
  }
  if (!event) return { settled: false, reason: 'ignored_event' };
  if (!event.orderId) return unapplied('no_order', event, null);
  // A thrown lookup (provider unreachable) propagates: the PSP retries the delivery.
  const binding = await input.resolveOrder(event.orderId);
  if (!binding || binding.orderId !== event.orderId) {
    return unapplied('order_not_bound', event, null);
  }
  const captured: RazorpayCapturedPayment = {
    ...event,
    tenantId: binding.tenantId,
    invoiceId: binding.invoiceId,
    payerUserId: binding.payerUserId ?? RAZORPAY_PSP_ACTOR,
  };
  const idempotencyKey = `${PAYMENT_KEY_PREFIX}${captured.providerPaymentId}`;
  const service = new FeesService(input.repository, new VerifiedCapturedPaymentAdapter(captured));
  try {
    const result = await service.recordPayment(
      captured.tenantId,
      RAZORPAY_PSP_ACTOR,
      {
        invoiceId: captured.invoiceId,
        payerUserId: captured.payerUserId,
        method: captured.method,
        amountCents: captured.amountCents,
        idempotencyKey,
        reference: captured.providerPaymentId,
      },
      input.appendAuditInTxn ? { appendAuditInTxn: input.appendAuditInTxn } : undefined,
    );
    return {
      settled: true,
      idempotent: result.idempotent,
      captured,
      paymentId: result.payment.id,
      invoiceStatus: result.invoice.status,
    };
  } catch (error) {
    if (!(error instanceof AppError) || error.statusCode < 400 || error.statusCode >= 500) {
      throw error;
    }
    // A concurrent delivery of the same payment may have settled it meanwhile.
    const existing = await input.repository.findPaymentByIdempotencyKey(
      captured.tenantId,
      idempotencyKey,
    );
    if (existing && existing.invoiceId === captured.invoiceId) {
      const invoice = await service.getInvoice(captured.tenantId, existing.invoiceId);
      return {
        settled: true,
        idempotent: true,
        captured,
        paymentId: existing.id,
        invoiceStatus: invoice.status,
      };
    }
    return unapplied('ledger_refused', event, binding, error.code);
  }
}

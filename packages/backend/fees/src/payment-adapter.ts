/**
 * Payment adapter interface + sandbox stub (G-202 waived for live PSP).
 * W2-INT-03: PROVIDER_MODE=live must not silently succeed via the sandbox stub.
 * W1-ARCH-08: production refuses silent sandbox default (explicit opt-in only).
 */
import { resolveProviderDeliveryMode } from '@proctira/common';

import type { PaymentMethod } from './fees-repository.js';
import { loadRazorpayConfigFromEnv, RazorpayPaymentAdapter } from './razorpay-payment-adapter.js';

export interface ChargeInput {
  tenantId: string;
  invoiceId: string;
  payerUserId: string;
  amountCents: number;
  currency: string;
  method?: PaymentMethod;
  /**
   * D-UFG-01: true only when a fees route recorded the payment for a staff
   * (non-self-pay) caller. Set from the caller's role, never from a request body.
   */
  counterTender?: boolean;
}

export interface ChargeResult {
  status: 'succeeded' | 'failed' | 'pending';
  method: PaymentMethod;
  amountCents: number;
  reference: string;
}

/** Public checkout details for an online PSP (PR A T1.3). Never holds a secret. */
export interface OnlineCheckoutInfo {
  provider: 'razorpay';
  /** Public checkout key id (Razorpay `key` for checkout.js); not a secret. */
  keyId: string;
}

export interface ProviderRefundResult {
  refundId: string;
  status: string;
  amountCents: number;
}

/**
 * SEC-O1: the fee invoice a server-created PSP order was opened for. Read back from the
 * provider by order id, so the webhook never trusts client-set payment notes.
 */
export interface OnlineOrderBinding {
  orderId: string;
  tenantId: string;
  invoiceId: string;
  /** Payer recorded when the order was opened; null when absent. */
  payerUserId: string | null;
  amountCents: number;
  currency: string;
}

export interface PaymentAdapter {
  charge(input: ChargeInput): Promise<ChargeResult>;
  /** Present only when the adapter can open an online checkout (live PSP). */
  readonly onlineCheckout?: OnlineCheckoutInfo;
  /**
   * Refund a captured provider payment (live PSP only). Throws when the provider refuses.
   * SR-A3: `idempotencyKey` makes a retried request return the first refund.
   */
  refundProviderPayment?(
    providerPaymentId: string,
    amountCents: number,
    notes: Record<string, string>,
    idempotencyKey?: string,
  ): Promise<ProviderRefundResult>;
  /**
   * SEC-O1: the invoice binding of a server-created order (live PSP only). Null when the
   * provider does not know the order or it carries no binding; throws when the provider
   * cannot be asked (the caller retries later).
   */
  resolveOnlineOrder?(orderId: string): Promise<OnlineOrderBinding | null>;
}

/**
 * Always succeeds — honest sandbox until live PSP keys + adapter exist (G-202).
 */
export class SandboxPaymentAdapter implements PaymentAdapter {
  async charge(input: ChargeInput): Promise<ChargeResult> {
    return {
      status: 'succeeded',
      method: input.method ?? 'sandbox',
      amountCents: input.amountCents,
      reference: `sandbox-${input.invoiceId.slice(0, 8)}`,
    };
  }
}

/**
 * Fail-closed stub when operators set PROVIDER_MODE=live but no live PSP client exists.
 */
export class UnimplementedLivePaymentAdapter implements PaymentAdapter {
  async charge(input: ChargeInput): Promise<ChargeResult> {
    return {
      status: 'failed',
      method: input.method ?? 'card',
      amountCents: input.amountCents,
      reference: `live-psp-unimplemented-refused-${input.invoiceId.slice(0, 8)}`,
    };
  }
}

/**
 * PR A T1.3 (D3), D-UFG-01: in live fees mode a staff counter tender is recorded
 * offline. It never goes to the PSP (which would only open an order and leave the
 * payment pending). Counter tenders are `cash` (self-pay paths already refuse it,
 * PRC-M511) and `upi` or `card` when the route marked the payment `counterTender`
 * for a staff caller (UPI to the school's own VPA/QR, card on the school's POS).
 * Self-pay upi/card, `sandbox` and a missing method are delegated, as are the
 * online checkout details and provider refunds.
 */
export class OfflineTenderPaymentAdapter implements PaymentAdapter {
  readonly onlineCheckout?: OnlineCheckoutInfo;
  readonly refundProviderPayment?: PaymentAdapter['refundProviderPayment'];
  readonly resolveOnlineOrder?: PaymentAdapter['resolveOnlineOrder'];

  constructor(private readonly inner: PaymentAdapter) {
    if (inner.onlineCheckout) this.onlineCheckout = inner.onlineCheckout;
    if (inner.refundProviderPayment) {
      this.refundProviderPayment = inner.refundProviderPayment.bind(inner);
    }
    if (inner.resolveOnlineOrder) {
      this.resolveOnlineOrder = inner.resolveOnlineOrder.bind(inner);
    }
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    const method = input.method;
    if (
      method === 'cash' ||
      (input.counterTender === true && (method === 'upi' || method === 'card'))
    ) {
      return {
        status: 'succeeded',
        method,
        amountCents: input.amountCents,
        reference: `${method}-${input.invoiceId.slice(0, 8)}`,
      };
    }
    return this.inner.charge(input);
  }
}

/** Env-driven payment adapter — refuse silent live success (W2-INT-03) and silent prod sandbox (W1-ARCH-08). */
export function createPaymentAdapterFromEnv(
  env: Record<string, string | undefined> = process.env,
): PaymentAdapter {
  if (resolveProviderDeliveryMode('fees', env) === 'live') {
    // PRC-M512 (DR36): Razorpay when its key id, key secret and webhook secret are all
    // configured. Its charge() only opens an order (pending); money settles from a
    // signature-verified payment.captured webhook. Missing credentials stay fail-closed.
    // PR A T1.3, D-UFG-01: staff counter tenders (cash, and upi/card marked by the
    // route) are recorded offline (OfflineTenderPaymentAdapter).
    const razorpay = loadRazorpayConfigFromEnv(env);
    return razorpay
      ? new OfflineTenderPaymentAdapter(new RazorpayPaymentAdapter(razorpay))
      : new UnimplementedLivePaymentAdapter();
  }
  return new SandboxPaymentAdapter();
}

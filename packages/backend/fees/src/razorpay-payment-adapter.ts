/**
 * PRC-M512: Razorpay payment adapter + webhook verification (owner decision DR36:
 * Razorpay, test mode first; credentials only from the secret manager).
 *
 * No SDK dependency: the Orders and Refunds REST endpoints are called with `fetch`
 * and HTTP Basic auth (key id + key secret). Money is integer minor units (paise).
 *
 * Settlement model (fail closed):
 *   - `charge()` creates a Razorpay order and returns `pending` with the order id.
 *     A server-side order moves no money, so FeesService never marks an invoice
 *     paid from `charge()` alone.
 *   - Money is recorded only from a `payment.captured` webhook whose
 *     `X-Razorpay-Signature` (HMAC-SHA256 of the raw body with the webhook secret)
 *     verifies. The captured payment is settled through FeesService.recordPayment
 *     with the Razorpay payment id as idempotency key, so a redelivered webhook
 *     replays instead of double-recording.
 *   - SEC-O1: the tenant, invoice and payer come from the server-created order
 *     (`GET /orders/:id` notes), never from the payment notes, which the client
 *     sets at checkout.
 *   - SR-A2: every provider call has a bounded timeout; SR-A3: refunds carry
 *     `X-Refund-Idempotency` so a retried refund returns the first one.
 *
 * Env var names (values live in the secret manager): RAZORPAY_KEY_ID,
 * RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET, optional RAZORPAY_API_BASE_URL
 * (UAT emulator only: refused on a production-like NODE_ENV unless
 * ALLOW_PROVIDER_EMULATORS=1, see `resolveProviderApiBaseUrl`).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import {
  BusinessRuleError,
  resolveProviderApiBaseUrl,
  resolveProviderDeliveryMode,
} from '@proctira/common';

import type { PaymentMethod } from './fees-repository.js';
import type {
  ChargeInput,
  ChargeResult,
  OnlineCheckoutInfo,
  OnlineOrderBinding,
  PaymentAdapter,
  ProviderRefundResult,
} from './payment-adapter.js';

export const RAZORPAY_DEFAULT_API_BASE_URL = 'https://api.razorpay.com/v1';

/** SR-A2: upper bound for one Razorpay API call (refunds run inside the invoice lock). */
export const RAZORPAY_REQUEST_TIMEOUT_MS = 10_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Razorpay: at least 10 characters of letters, digits, hyphens and underscores. */
const REFUND_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{10,64}$/;

export interface RazorpayConfig {
  keyId: string;
  keySecret: string;
  webhookSecret: string;
  apiBaseUrl?: string;
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/**
 * Razorpay credentials from env; null unless all three secrets are set. A set
 * RAZORPAY_API_BASE_URL goes through the fail-closed override guard (throws in
 * production without ALLOW_PROVIDER_EMULATORS); unset keeps the real endpoint.
 */
export function loadRazorpayConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): RazorpayConfig | null {
  const keyId = env.RAZORPAY_KEY_ID?.trim();
  const keySecret = env.RAZORPAY_KEY_SECRET?.trim();
  const webhookSecret = env.RAZORPAY_WEBHOOK_SECRET?.trim();
  if (!keyId || !keySecret || !webhookSecret) return null;
  const apiBaseUrl = env.RAZORPAY_API_BASE_URL?.trim()
    ? resolveProviderApiBaseUrl(env, 'RAZORPAY_API_BASE_URL', RAZORPAY_DEFAULT_API_BASE_URL)
    : undefined;
  return { keyId, keySecret, webhookSecret, ...(apiBaseUrl ? { apiBaseUrl } : {}) };
}

/**
 * PR A T1.3/T1.5: the webhook secret when the signed Razorpay webhook should be
 * mounted, i.e. fees run live (PROVIDER_MODE_FEES or PROVIDER_MODE) and all three
 * Razorpay secrets are set. Null otherwise (sandbox, partial config).
 */
export function resolveRazorpayWebhookConfig(
  env: Record<string, string | undefined> = process.env,
): { webhookSecret: string } | null {
  let mode: 'sandbox' | 'live';
  try {
    mode = resolveProviderDeliveryMode('fees', env);
  } catch {
    return null;
  }
  if (mode !== 'live') return null;
  const config = loadRazorpayConfigFromEnv(env);
  return config ? { webhookSecret: config.webhookSecret } : null;
}

export class RazorpayApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`Razorpay request failed (${status} ${code})`);
    this.name = 'RazorpayApiError';
  }
}

export class RazorpayPaymentAdapter implements PaymentAdapter {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly requestTimeoutMs: number;
  /** Public checkout key (key id only; the key secret never leaves the server). */
  readonly onlineCheckout: OnlineCheckoutInfo;

  constructor(
    private readonly config: RazorpayConfig,
    fetchImpl?: FetchLike,
    options: { requestTimeoutMs?: number } = {},
  ) {
    this.baseUrl = (config.apiBaseUrl ?? RAZORPAY_DEFAULT_API_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
    this.requestTimeoutMs = options.requestTimeoutMs ?? RAZORPAY_REQUEST_TIMEOUT_MS;
    this.onlineCheckout = { provider: 'razorpay', keyId: config.keyId };
  }

  /** PaymentAdapter refund hook (PR A T1.3): wraps {@link refund}. */
  async refundProviderPayment(
    providerPaymentId: string,
    amountCents: number,
    notes: Record<string, string>,
    idempotencyKey?: string,
  ): Promise<ProviderRefundResult> {
    return this.refund(providerPaymentId, amountCents, notes, idempotencyKey);
  }

  /**
   * SEC-O1: the invoice binding stored on a server-created order (Orders API
   * `GET /orders/:id`, notes set by {@link charge}). Null for an unknown order or one
   * without a tenant/invoice binding; throws when Razorpay cannot be asked.
   */
  async resolveOnlineOrder(orderId: string): Promise<OnlineOrderBinding | null> {
    if (!/^order_[A-Za-z0-9]+$/.test(orderId)) return null;
    let order: { id?: unknown; amount?: unknown; currency?: unknown; notes?: unknown };
    try {
      order = await this.request('GET', `/orders/${encodeURIComponent(orderId)}`);
    } catch (error) {
      // Razorpay answers an unknown id with 400 BAD_REQUEST_ERROR.
      if (error instanceof RazorpayApiError && (error.status === 400 || error.status === 404)) {
        return null;
      }
      throw error;
    }
    const notes =
      order?.notes && typeof order.notes === 'object' && !Array.isArray(order.notes)
        ? (order.notes as Record<string, unknown>)
        : {};
    const { tenantId, invoiceId, payerUserId } = notes;
    if (
      order?.id !== orderId ||
      typeof tenantId !== 'string' ||
      !UUID_RE.test(tenantId) ||
      typeof invoiceId !== 'string' ||
      !UUID_RE.test(invoiceId) ||
      typeof order.amount !== 'number' ||
      !Number.isSafeInteger(order.amount) ||
      typeof order.currency !== 'string'
    ) {
      return null;
    }
    return {
      orderId,
      tenantId,
      invoiceId,
      payerUserId: typeof payerUserId === 'string' && payerUserId ? payerUserId : null,
      amountCents: order.amount,
      currency: order.currency,
    };
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    extraHeaders: Record<string, string> = {},
  ): Promise<T> {
    const auth = Buffer.from(`${this.config.keyId}:${this.config.keySecret}`).toString('base64');
    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Basic ${auth}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...extraHeaders,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        // SR-A2: a hung provider must not hold the invoice lock and a pg connection.
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      text = await response.text();
    } catch (error) {
      const name = (error as { name?: unknown } | null)?.name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new RazorpayApiError(504, 'PROVIDER_TIMEOUT');
      }
      throw error;
    }
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const code =
        (parsed as { error?: { code?: unknown } } | null)?.error?.code ?? 'UNKNOWN_ERROR';
      // Never echo the provider body: it can carry payer details.
      throw new RazorpayApiError(response.status, String(code));
    }
    return parsed as T;
  }

  /**
   * Creates an order for the payer's checkout and returns `pending` with the order id.
   * Fails closed (status `failed`) when the provider refuses or is unreachable.
   */
  async charge(input: ChargeInput): Promise<ChargeResult> {
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) {
      throw new BusinessRuleError('Razorpay order amount must be a positive integer (paise)');
    }
    try {
      const order = await this.request<{ id?: unknown; amount?: unknown; status?: unknown }>(
        'POST',
        '/orders',
        {
          amount: input.amountCents,
          currency: input.currency,
          receipt: input.invoiceId.slice(0, 40),
          notes: {
            tenantId: input.tenantId,
            invoiceId: input.invoiceId,
            payerUserId: input.payerUserId,
          },
        },
      );
      if (typeof order?.id !== 'string' || order.amount !== input.amountCents) {
        return this.failed(input, 'razorpay-order-invalid');
      }
      return {
        status: 'pending',
        method: input.method ?? 'card',
        amountCents: input.amountCents,
        reference: order.id,
      };
    } catch {
      return this.failed(input, 'razorpay-order-refused');
    }
  }

  /**
   * Refunds part or all of a captured Razorpay payment (Refunds API). SR-A3: with an
   * `idempotencyKey` the request carries `X-Refund-Idempotency`, so Razorpay returns
   * the first refund for a retried request instead of refunding again.
   */
  async refund(
    providerPaymentId: string,
    amountCents: number,
    notes: Record<string, string> = {},
    idempotencyKey?: string,
  ): Promise<{ refundId: string; status: string; amountCents: number }> {
    if (!/^pay_[A-Za-z0-9]+$/.test(providerPaymentId)) {
      throw new BusinessRuleError('Not a Razorpay payment id');
    }
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
      throw new BusinessRuleError('Razorpay refund amount must be a positive integer (paise)');
    }
    if (idempotencyKey !== undefined && !REFUND_IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
      throw new BusinessRuleError('Razorpay refund idempotency key is malformed');
    }
    const refund = await this.request<{ id?: unknown; status?: unknown; amount?: unknown }>(
      'POST',
      `/payments/${encodeURIComponent(providerPaymentId)}/refund`,
      { amount: amountCents, notes },
      idempotencyKey ? { 'X-Refund-Idempotency': idempotencyKey } : {},
    );
    if (typeof refund?.id !== 'string' || refund.amount !== amountCents) {
      throw new RazorpayApiError(502, 'INVALID_REFUND_RESPONSE');
    }
    return { refundId: refund.id, status: String(refund.status ?? 'pending'), amountCents };
  }

  private failed(input: ChargeInput, reference: string): ChargeResult {
    return {
      status: 'failed',
      method: input.method ?? 'card',
      amountCents: input.amountCents,
      reference,
    };
  }
}

/** Constant-time check of `X-Razorpay-Signature` (hex HMAC-SHA256 of the raw body). */
export function verifyRazorpayWebhookSignature(
  rawBody: string | Buffer,
  signature: string | undefined,
  webhookSecret: string,
): boolean {
  if (!signature || !webhookSecret || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', webhookSecret).update(rawBody).digest();
  const given = Buffer.from(signature, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * A verified, captured Razorpay payment bound to a fee invoice. SEC-O1: tenant,
 * invoice and payer come from the server-created order, not from the payment notes.
 */
export interface RazorpayCapturedPayment {
  providerPaymentId: string;
  orderId: string | null;
  tenantId: string;
  invoiceId: string;
  /** Payer recorded on the order notes; `psp:razorpay` when absent. */
  payerUserId: string;
  amountCents: number;
  currency: string;
  method: PaymentMethod;
}

/** The provider facts of a verified `payment.captured` event (no invoice binding yet). */
export interface RazorpayCapturedEvent {
  providerPaymentId: string;
  orderId: string | null;
  amountCents: number;
  currency: string;
  method: PaymentMethod;
}

function mapRazorpayMethod(method: unknown): PaymentMethod {
  return method === 'upi' ? 'upi' : 'card';
}

/**
 * SR-A1: a signature-verified `payment.captured` whose payment fields are unusable.
 * Carries the ids that could be read so the capture can still be recorded.
 */
export class RazorpayMalformedCaptureError extends Error {
  constructor(
    readonly providerPaymentId: string | null,
    readonly orderId: string | null,
  ) {
    super('Razorpay payment.captured event is missing payment fields');
    this.name = 'RazorpayMalformedCaptureError';
  }
}

/**
 * Verifies the signature, then returns the captured payment's provider facts, or null
 * for an event that settles nothing (any event other than `payment.captured`). Throws
 * {@link RazorpayWebhookSignatureError} on a bad signature and
 * {@link RazorpayMalformedCaptureError} for a verified capture without id, amount or
 * currency. Payment notes are deliberately not read (SEC-O1).
 */
export function parseRazorpayWebhook(
  rawBody: string | Buffer,
  signature: string | undefined,
  webhookSecret: string,
): RazorpayCapturedEvent | null {
  if (!verifyRazorpayWebhookSignature(rawBody, signature, webhookSecret)) {
    throw new RazorpayWebhookSignatureError();
  }
  const event = JSON.parse(typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8')) as {
    event?: unknown;
    payload?: { payment?: { entity?: Record<string, unknown> } };
  };
  if (event.event !== 'payment.captured') return null;
  const entity = event.payload?.payment?.entity ?? {};
  const id = typeof entity.id === 'string' && entity.id ? entity.id.slice(0, 64) : null;
  const orderId =
    typeof entity.order_id === 'string' && entity.order_id ? entity.order_id.slice(0, 64) : null;
  const amount = entity.amount;
  if (
    !id ||
    typeof amount !== 'number' ||
    !Number.isSafeInteger(amount) ||
    amount <= 0 ||
    typeof entity.currency !== 'string'
  ) {
    throw new RazorpayMalformedCaptureError(id, orderId);
  }
  return {
    providerPaymentId: id,
    orderId,
    amountCents: amount,
    currency: entity.currency,
    method: mapRazorpayMethod(entity.method),
  };
}

export class RazorpayWebhookSignatureError extends Error {
  readonly statusCode = 401;
  constructor() {
    super('Razorpay webhook signature does not verify');
    this.name = 'RazorpayWebhookSignatureError';
  }
}

/**
 * Charge adapter bound to ONE verified captured payment: it succeeds only for the
 * same tenant, invoice, amount and currency, so the webhook settles exactly what
 * Razorpay captured and nothing else.
 */
export class VerifiedCapturedPaymentAdapter implements PaymentAdapter {
  constructor(private readonly captured: RazorpayCapturedPayment) {}

  async charge(input: ChargeInput): Promise<ChargeResult> {
    const matches =
      input.tenantId === this.captured.tenantId &&
      input.invoiceId === this.captured.invoiceId &&
      input.amountCents === this.captured.amountCents &&
      input.currency === this.captured.currency;
    return {
      status: matches ? 'succeeded' : 'failed',
      method: this.captured.method,
      amountCents: input.amountCents,
      reference: this.captured.providerPaymentId,
    };
  }
}

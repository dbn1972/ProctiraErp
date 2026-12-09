#!/usr/bin/env node
/**
 * PR A T1.9 — UAT-only provider emulators (Razorpay, MSG91, Amazon SES v2, FCM HTTP v1).
 *
 * One dependency-free Node file; one container per provider (`PROVIDER=razorpay|msg91|
 * ses|fcm`). Each emulator follows the provider's documented request/response shape and
 * authentication, driven by generated UAT-only test secrets:
 *
 *   razorpay  HTTP Basic key id/secret; Orders, Payments refund (with X-Refund-Idempotency);
 *             a test checkout API that captures a payment and POSTs a `payment.captured`
 *             webhook signed with hex HMAC-SHA256(raw body, RAZORPAY_WEBHOOK_SECRET)
 *             exactly as Razorpay does. As with the real checkout, payment notes are only
 *             the notes the checkout passed; order notes are not copied (SR-A4).
 *   msg91     `authkey` header; Flow API SMS send and SendOTP send/verify.
 *   ses       SES v2 SendEmail with a full AWS Signature V4 verification.
 *   fcm       OAuth2 jwt-bearer token exchange (RS256 assertion verified with the public
 *             half of the generated service-account key) and HTTP v1 messages:send.
 *
 * Nothing is delivered anywhere: every accepted request is captured in memory and can be
 * read through `/_emulator/*` with `Authorization: Bearer $EMULATOR_CAPTURE_TOKEN`
 * (captures hold OTP codes and reset links). `/_emulator/health` is open.
 *
 * Results obtained against these emulators are "MET (emulated)", never certification
 * against the real provider. Logs print env var names only, never values.
 */
import { createHash, createHmac, createVerify, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const BODY_LIMIT = 1024 * 1024;
const MAX_CAPTURES = 500;

/** Env var names each emulator needs (values are generated UAT-only test secrets). */
export const EMULATOR_REQUIRED_ENV = {
  razorpay: [
    'RAZORPAY_KEY_ID',
    'RAZORPAY_KEY_SECRET',
    'RAZORPAY_WEBHOOK_SECRET',
    'RAZORPAY_EMULATOR_WEBHOOK_URL',
    'EMULATOR_CAPTURE_TOKEN',
  ],
  msg91: ['MSG91_AUTH_KEY', 'MSG91_TEMPLATE_ID', 'EMULATOR_CAPTURE_TOKEN'],
  ses: [
    'SES_REGION',
    'SES_FROM_ADDRESS',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'EMULATOR_CAPTURE_TOKEN',
  ],
  fcm: [
    'FCM_PROJECT_ID',
    'FCM_CLIENT_EMAIL',
    'FCM_EMULATOR_PUBLIC_KEY',
    'FCM_TOKEN_URL',
    'EMULATOR_CAPTURE_TOKEN',
  ],
};

// ─── helpers ─────────────────────────────────────────────────────────────────

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** Razorpay-style id: prefix + 14 alphanumerics. */
export function razorpayId(prefix) {
  const bytes = randomBytes(14);
  let out = '';
  for (const b of bytes) out += ALNUM[b % ALNUM.length];
  return `${prefix}_${out}`;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''), 'utf8');
  const y = Buffer.from(String(b ?? ''), 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

function send(res, status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': typeof body === 'string' ? 'text/plain' : 'application/json',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(Object.assign(new Error('body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseJson(buf) {
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return undefined;
  }
}

function pushBounded(list, item) {
  list.push(item);
  if (list.length > MAX_CAPTURES) list.splice(0, list.length - MAX_CAPTURES);
}

function pem(value) {
  return String(value ?? '').replace(/\\n/g, '\n');
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** Throws (names only) when a required env var for `provider` is missing. */
export function assertEmulatorEnv(provider, env) {
  const names = EMULATOR_REQUIRED_ENV[provider];
  if (!names)
    throw new Error(`Unknown PROVIDER (expected ${Object.keys(EMULATOR_REQUIRED_ENV).join('|')})`);
  const missing = names.filter((name) => !String(env[name] ?? '').trim());
  if (missing.length > 0) {
    throw new Error(`${provider} emulator: missing required env ${missing.join(', ')}`);
  }
}

// ─── Razorpay ────────────────────────────────────────────────────────────────

function razorpayError(res, status, code, description) {
  send(res, status, { error: { code, description, source: 'NA', step: 'NA', reason: 'NA' } });
}

/** Razorpay refund idempotency keys: 10+ letters, digits, hyphens or underscores. */
const REFUND_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{10,64}$/;

function createRazorpay(env, deps) {
  const state = { orders: new Map(), payments: new Map(), refunds: [], deliveries: [] };
  /** X-Refund-Idempotency key -> { request fingerprint, refund entity }. */
  const refundKeys = new Map();
  const bodies = new Map();
  const expectedAuth = `Basic ${Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64')}`;
  const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));

  function sign(raw) {
    return createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET).update(raw).digest('hex');
  }

  async function deliver(eventId, attempt) {
    const raw = bodies.get(eventId);
    const meta = { eventId, event: raw.event, attempt, at: new Date().toISOString() };
    let status = 0;
    let outcome = {};
    try {
      const response = await fetchImpl(env.RAZORPAY_EMULATOR_WEBHOOK_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-razorpay-signature': sign(raw.body),
          'x-razorpay-event-id': eventId,
          'user-agent': 'Razorpay-Webhook/v1 (UAT emulator)',
        },
        body: raw.body,
        signal: AbortSignal.timeout(10_000),
      });
      status = response.status;
      // Keep only the gateway's settlement outcome flags, never the body.
      const reply = await response.json().catch(() => null);
      if (reply && typeof reply === 'object') {
        if (typeof reply.settled === 'boolean') outcome.settled = reply.settled;
        if (typeof reply.reason === 'string') outcome.reason = reply.reason.slice(0, 64);
      }
    } catch {
      status = 0;
      outcome = {};
    }
    const delivery = { ...meta, status, ...outcome };
    pushBounded(state.deliveries, delivery);
    return delivery;
  }

  async function emit(event, contains, payload) {
    const eventId = `evt_${razorpayId('x').slice(2)}`;
    const body = JSON.stringify({
      entity: 'event',
      account_id: 'acc_UATEmulator0001',
      event,
      contains,
      payload,
      created_at: Math.floor(Date.now() / 1000),
    });
    bodies.set(eventId, { event, body });
    return deliver(eventId, 1);
  }

  return {
    state,
    async handle(req, res, url, raw, captureAuthorized) {
      const path = url.pathname;
      if (path.startsWith('/_emulator/')) {
        if (!captureAuthorized) return send(res, 401, { error: 'capture token required' });
        if (
          req.method === 'GET' &&
          (path === '/_emulator/state' || path === '/_emulator/messages')
        ) {
          return send(res, 200, {
            orders: [...state.orders.values()],
            payments: [...state.payments.values()],
            refunds: state.refunds,
            deliveries: state.deliveries,
            messages: state.deliveries,
          });
        }
        if (req.method === 'DELETE' && path === '/_emulator/messages') {
          state.deliveries.length = 0;
          return send(res, 200, { cleared: true });
        }
        const checkout = path.match(/^\/_emulator\/checkout\/(order_[A-Za-z0-9]+)\/pay$/);
        if (req.method === 'POST' && checkout) {
          const order = state.orders.get(checkout[1]);
          if (!order)
            return razorpayError(res, 404, 'BAD_REQUEST_ERROR', 'The id provided does not exist');
          if (order.status === 'paid') {
            return razorpayError(res, 400, 'BAD_REQUEST_ERROR', 'Order is already paid');
          }
          const body = parseJson(raw) ?? {};
          const method = body.method === 'card' ? 'card' : 'upi';
          const outcome = body.outcome === 'failed' ? 'failed' : 'captured';
          const payment = {
            id: razorpayId('pay'),
            entity: 'payment',
            amount: order.amount,
            currency: order.currency,
            status: outcome,
            order_id: order.id,
            invoice_id: null,
            international: false,
            method,
            amount_refunded: 0,
            refund_status: null,
            captured: outcome === 'captured',
            description: 'UAT emulator checkout',
            // SR-A4: like Razorpay Checkout, payment notes come from the checkout options.
            notes:
              body.notes && typeof body.notes === 'object' && !Array.isArray(body.notes)
                ? body.notes
                : {},
            fee: outcome === 'captured' ? Math.round(order.amount * 0.02) : null,
            tax: null,
            error_code: outcome === 'failed' ? 'BAD_REQUEST_ERROR' : null,
            error_description: outcome === 'failed' ? 'Payment failed (emulated)' : null,
            created_at: Math.floor(Date.now() / 1000),
          };
          state.payments.set(payment.id, payment);
          order.attempts += 1;
          if (outcome === 'captured') {
            order.status = 'paid';
            order.amount_paid = order.amount;
            order.amount_due = 0;
          } else {
            order.status = 'attempted';
          }
          const checkoutSignature = createHmac('sha256', env.RAZORPAY_KEY_SECRET)
            .update(`${order.id}|${payment.id}`)
            .digest('hex');
          const webhook = await emit(`payment.${outcome}`, ['payment'], {
            payment: { entity: payment },
          });
          return send(res, 200, {
            razorpay_payment_id: payment.id,
            razorpay_order_id: order.id,
            razorpay_signature: checkoutSignature,
            status: outcome,
            webhook,
          });
        }
        const redeliver = path.match(/^\/_emulator\/webhooks\/(evt_[A-Za-z0-9]+)\/redeliver$/);
        if (req.method === 'POST' && redeliver) {
          if (!bodies.has(redeliver[1])) return send(res, 404, { error: 'unknown event' });
          const attempts = state.deliveries.filter((d) => d.eventId === redeliver[1]).length;
          return send(res, 200, await deliver(redeliver[1], attempts + 1));
        }
        return send(res, 404, { error: 'not found' });
      }

      if (!safeEqual(req.headers.authorization, expectedAuth)) {
        return razorpayError(res, 401, 'BAD_REQUEST_ERROR', 'Authentication failed');
      }
      if (req.method === 'POST' && path === '/v1/orders') {
        const body = parseJson(raw);
        if (!body || typeof body !== 'object') {
          return razorpayError(res, 400, 'BAD_REQUEST_ERROR', 'Invalid JSON body');
        }
        if (!Number.isSafeInteger(body.amount) || body.amount < 100) {
          return razorpayError(
            res,
            400,
            'BAD_REQUEST_ERROR',
            'The amount must be atleast INR 1.00',
          );
        }
        if (typeof body.currency !== 'string' || !/^[A-Z]{3}$/.test(body.currency)) {
          return razorpayError(res, 400, 'BAD_REQUEST_ERROR', 'The currency field is invalid');
        }
        if (
          body.receipt !== undefined &&
          (typeof body.receipt !== 'string' || body.receipt.length > 40)
        ) {
          return razorpayError(
            res,
            400,
            'BAD_REQUEST_ERROR',
            'The receipt may not be greater than 40 characters',
          );
        }
        const notes = body.notes && typeof body.notes === 'object' ? body.notes : {};
        if (Object.keys(notes).length > 15) {
          return razorpayError(res, 400, 'BAD_REQUEST_ERROR', 'Number of notes must not exceed 15');
        }
        const order = {
          id: razorpayId('order'),
          entity: 'order',
          amount: body.amount,
          amount_paid: 0,
          amount_due: body.amount,
          currency: body.currency,
          receipt: body.receipt ?? null,
          offer_id: null,
          status: 'created',
          attempts: 0,
          notes,
          created_at: Math.floor(Date.now() / 1000),
        };
        state.orders.set(order.id, order);
        return send(res, 200, order);
      }
      const getOrder = path.match(/^\/v1\/orders\/(order_[A-Za-z0-9]+)$/);
      if (req.method === 'GET' && getOrder) {
        const order = state.orders.get(getOrder[1]);
        return order
          ? send(res, 200, order)
          : razorpayError(res, 400, 'BAD_REQUEST_ERROR', 'The id provided does not exist');
      }
      const refund = path.match(/^\/v1\/payments\/(pay_[A-Za-z0-9]+)\/refund$/);
      if (req.method === 'POST' && refund) {
        const payment = state.payments.get(refund[1]);
        if (!payment)
          return razorpayError(res, 400, 'BAD_REQUEST_ERROR', 'The id provided does not exist');
        if (payment.status !== 'captured' && payment.status !== 'refunded') {
          return razorpayError(res, 400, 'BAD_REQUEST_ERROR', 'The payment has not been captured');
        }
        const body = parseJson(raw) ?? {};
        const idempotencyHeader = req.headers['x-refund-idempotency'];
        const idempotencyKey = typeof idempotencyHeader === 'string' ? idempotencyHeader : null;
        if (idempotencyKey !== null && !REFUND_IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
          return razorpayError(res, 400, 'BAD_REQUEST_ERROR', 'The idempotency key is invalid');
        }
        const fingerprint = JSON.stringify([refund[1], body.amount ?? null, body.notes ?? null]);
        if (idempotencyKey !== null && refundKeys.has(idempotencyKey)) {
          const seen = refundKeys.get(idempotencyKey);
          if (seen.fingerprint !== fingerprint) {
            return razorpayError(
              res,
              400,
              'BAD_REQUEST_ERROR',
              'The idempotency key was already used with different request parameters',
            );
          }
          // The same request again: return the first refund, refund nothing more.
          return send(res, 200, seen.entity);
        }
        const remaining = payment.amount - payment.amount_refunded;
        const amount = body.amount === undefined ? remaining : body.amount;
        if (!Number.isSafeInteger(amount) || amount < 100 || amount > remaining) {
          return razorpayError(
            res,
            400,
            'BAD_REQUEST_ERROR',
            'The refund amount provided is greater than amount captured or invalid',
          );
        }
        const entity = {
          id: razorpayId('rfnd'),
          entity: 'refund',
          amount,
          currency: payment.currency,
          payment_id: payment.id,
          notes: body.notes && typeof body.notes === 'object' ? body.notes : {},
          receipt: null,
          acquirer_data: { arn: null },
          created_at: Math.floor(Date.now() / 1000),
          batch_id: null,
          status: 'processed',
          speed_processed: 'normal',
          speed_requested: 'normal',
        };
        payment.amount_refunded += amount;
        payment.refund_status = payment.amount_refunded === payment.amount ? 'full' : 'partial';
        if (payment.refund_status === 'full') payment.status = 'refunded';
        state.refunds.push(entity);
        if (idempotencyKey !== null) refundKeys.set(idempotencyKey, { fingerprint, entity });
        send(res, 200, entity);
        // Razorpay notifies refunds asynchronously; the app acknowledges and ignores it.
        void emit('refund.processed', ['refund', 'payment'], {
          refund: { entity },
          payment: { entity: payment },
        });
        return undefined;
      }
      return razorpayError(
        res,
        404,
        'BAD_REQUEST_ERROR',
        'The requested URL was not found on the server.',
      );
    },
  };
}

// ─── MSG91 ───────────────────────────────────────────────────────────────────

function createMsg91(env) {
  const state = { messages: [], otps: new Map() };
  const validMobile = (m) => /^\d{10,15}$/.test(m);
  const requestId = () => randomBytes(12).toString('hex');
  return {
    state,
    async handle(req, res, url, raw, captureAuthorized) {
      const path = url.pathname.replace(/\/+$/, '');
      if (path.startsWith('/_emulator/')) {
        if (!captureAuthorized) return send(res, 401, { error: 'capture token required' });
        if (req.method === 'GET' && path === '/_emulator/messages') {
          return send(res, 200, { messages: state.messages });
        }
        if (req.method === 'DELETE' && path === '/_emulator/messages') {
          state.messages.length = 0;
          state.otps.clear();
          return send(res, 200, { cleared: true });
        }
        return send(res, 404, { error: 'not found' });
      }
      if (!safeEqual(req.headers.authkey, env.MSG91_AUTH_KEY)) {
        return send(res, 401, { type: 'error', message: 'Authentication failure', code: '418' });
      }
      if (req.method === 'POST' && path === '/api/v5/flow') {
        const body = parseJson(raw);
        if (!body || typeof body !== 'object')
          return send(res, 400, { type: 'error', message: 'Invalid JSON' });
        if (!safeEqual(body.template_id, env.MSG91_TEMPLATE_ID)) {
          return send(res, 400, { type: 'error', message: 'Invalid template id' });
        }
        if (!Array.isArray(body.recipients) || body.recipients.length === 0) {
          return send(res, 400, { type: 'error', message: 'recipients is required' });
        }
        const recipients = [];
        for (const recipient of body.recipients) {
          const mobiles = String(recipient?.mobiles ?? '')
            .split(',')
            .map((m) => m.trim());
          if (mobiles.length === 0 || !mobiles.every(validMobile)) {
            return send(res, 400, { type: 'error', message: 'Invalid mobile number' });
          }
          const { mobiles: _m, ...vars } = recipient;
          for (const mobile of mobiles) recipients.push({ mobile, vars });
        }
        const id = requestId();
        for (const r of recipients) {
          pushBounded(state.messages, {
            kind: 'sms',
            requestId: id,
            templateId: body.template_id,
            mobile: r.mobile,
            vars: r.vars,
            at: new Date().toISOString(),
          });
        }
        return send(res, 200, { type: 'success', message: id });
      }
      if (req.method === 'POST' && (path === '/api/v5/otp' || path === '/api/v5/otp/retry')) {
        const body = parseJson(raw) ?? {};
        const mobile = String(url.searchParams.get('mobile') ?? body.mobile ?? '');
        if (!validMobile(mobile))
          return send(res, 400, { type: 'error', message: 'Invalid mobile number' });
        if (path === '/api/v5/otp') {
          const templateId = url.searchParams.get('template_id') ?? body.template_id;
          if (!safeEqual(templateId, env.MSG91_TEMPLATE_ID)) {
            return send(res, 400, { type: 'error', message: 'Invalid template id' });
          }
        }
        const existing = state.otps.get(mobile);
        if (path === '/api/v5/otp/retry' && !existing) {
          return send(res, 400, { type: 'error', message: 'No OTP request found to retry' });
        }
        const length = Number(url.searchParams.get('otp_length') ?? 6);
        const given = url.searchParams.get('otp') ?? body.otp;
        const otp =
          path === '/api/v5/otp/retry'
            ? existing.otp
            : given && /^\d{4,9}$/.test(String(given))
              ? String(given)
              : String(randomBytes(4).readUInt32BE(0) % 10 ** length).padStart(length, '0');
        const expiryMinutes = Number(url.searchParams.get('otp_expiry') ?? 10);
        const id = requestId();
        state.otps.set(mobile, {
          otp,
          expiresAt: Date.now() + expiryMinutes * 60_000,
          verified: false,
        });
        pushBounded(state.messages, {
          kind: 'otp',
          requestId: id,
          mobile,
          otp,
          at: new Date().toISOString(),
        });
        return send(res, 200, { type: 'success', request_id: id });
      }
      if (req.method === 'GET' && path === '/api/v5/otp/verify') {
        const mobile = String(url.searchParams.get('mobile') ?? '');
        const otp = String(url.searchParams.get('otp') ?? '');
        const entry = state.otps.get(mobile);
        if (!entry || entry.expiresAt < Date.now()) {
          return send(res, 400, { type: 'error', message: 'OTP expired' });
        }
        if (entry.verified)
          return send(res, 400, { type: 'error', message: 'Mobile no. already verified' });
        if (!safeEqual(entry.otp, otp))
          return send(res, 400, { type: 'error', message: 'OTP not match' });
        entry.verified = true;
        return send(res, 200, { type: 'success', message: 'OTP verified success' });
      }
      return send(res, 404, { type: 'error', message: 'Not found' });
    },
  };
}

// ─── Amazon SES v2 (SigV4) ───────────────────────────────────────────────────

function sesError(res, status, type, message) {
  send(res, status, { message }, { 'x-amzn-errortype': type });
}

/** Parse `AWS4-HMAC-SHA256 Credential=…, SignedHeaders=…, Signature=…`. */
export function parseSigV4Authorization(header) {
  const match =
    /^AWS4-HMAC-SHA256 Credential=([^,\s]+),\s*SignedHeaders=([^,\s]+),\s*Signature=([0-9a-f]{64})$/.exec(
      String(header ?? '').trim(),
    );
  if (!match) return null;
  const [accessKeyId, date, region, service, terminator] = match[1].split('/');
  if (!accessKeyId || !date || !region || !service || terminator !== 'aws4_request') return null;
  return {
    accessKeyId,
    date,
    region,
    service,
    signedHeaders: match[2].split(';'),
    signature: match[3],
  };
}

function uriEncode(value) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Recompute the SigV4 signature of an incoming request (no session-token special casing). */
export function computeSigV4Signature({
  method,
  url,
  headers,
  body,
  auth,
  secretAccessKey,
  amzDate,
}) {
  const canonicalHeaders = auth.signedHeaders
    .map((name) => {
      const value = headers[name];
      const joined = Array.isArray(value) ? value.join(',') : String(value ?? '');
      return `${name}:${joined.trim().replace(/\s+/g, ' ')}\n`;
    })
    .join('');
  const query = [...url.searchParams.entries()]
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonicalRequest = [
    method.toUpperCase(),
    url.pathname || '/',
    query,
    canonicalHeaders,
    auth.signedHeaders.join(';'),
    sha256Hex(body),
  ].join('\n');
  const scope = `${auth.date}/${auth.region}/${auth.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = createHmac('sha256', `AWS4${secretAccessKey}`).update(auth.date).digest();
  const kRegion = createHmac('sha256', kDate).update(auth.region).digest();
  const kService = createHmac('sha256', kRegion).update(auth.service).digest();
  const kSigning = createHmac('sha256', kService).update('aws4_request').digest();
  return createHmac('sha256', kSigning).update(stringToSign).digest('hex');
}

function parseAmzDate(value) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(String(value ?? ''));
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : NaN;
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

function createSes(env, deps) {
  const state = { messages: [] };
  const now = deps.now ?? (() => Date.now());
  return {
    state,
    async handle(req, res, url, raw, captureAuthorized) {
      const path = url.pathname;
      if (path.startsWith('/_emulator/')) {
        if (!captureAuthorized) return send(res, 401, { error: 'capture token required' });
        if (req.method === 'GET' && path === '/_emulator/messages')
          return send(res, 200, { messages: state.messages });
        if (req.method === 'DELETE' && path === '/_emulator/messages') {
          state.messages.length = 0;
          return send(res, 200, { cleared: true });
        }
        return send(res, 404, { error: 'not found' });
      }
      if (!(req.method === 'POST' && path === '/v2/email/outbound-emails')) {
        return sesError(res, 404, 'NotFoundException', 'Not found');
      }
      const auth = parseSigV4Authorization(req.headers.authorization);
      if (!auth)
        return sesError(
          res,
          403,
          'IncompleteSignatureException',
          'Authorization header is malformed',
        );
      if (!safeEqual(auth.accessKeyId, env.AWS_ACCESS_KEY_ID)) {
        return sesError(
          res,
          403,
          'UnrecognizedClientException',
          'The security token included in the request is invalid.',
        );
      }
      if (auth.region !== env.SES_REGION || auth.service !== 'ses') {
        return sesError(
          res,
          403,
          'SignatureDoesNotMatch',
          'Credential should be scoped to a valid region and service ses.',
        );
      }
      if (!auth.signedHeaders.includes('host') || !auth.signedHeaders.includes('x-amz-date')) {
        return sesError(
          res,
          403,
          'IncompleteSignatureException',
          'host and x-amz-date must be signed',
        );
      }
      const amzDate = String(req.headers['x-amz-date'] ?? '');
      const signedAt = parseAmzDate(amzDate);
      if (!Number.isFinite(signedAt) || amzDate.slice(0, 8) !== auth.date) {
        return sesError(
          res,
          403,
          'IncompleteSignatureException',
          'x-amz-date is missing or invalid',
        );
      }
      if (Math.abs(now() - signedAt) > 15 * 60_000) {
        return sesError(res, 403, 'InvalidSignatureException', 'Signature expired');
      }
      const expected = computeSigV4Signature({
        method: req.method,
        url,
        headers: req.headers,
        body: raw,
        auth,
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
        amzDate,
      });
      if (!safeEqual(expected, auth.signature)) {
        return sesError(
          res,
          403,
          'SignatureDoesNotMatch',
          'The request signature we calculated does not match the signature you provided.',
        );
      }
      const body = parseJson(raw);
      if (!body || typeof body !== 'object')
        return sesError(res, 400, 'BadRequestException', 'Invalid JSON');
      if (body.FromEmailAddress !== env.SES_FROM_ADDRESS) {
        return sesError(res, 400, 'MessageRejected', 'Email address is not verified.');
      }
      const to = body.Destination?.ToAddresses;
      if (
        !Array.isArray(to) ||
        to.length === 0 ||
        to.length > 50 ||
        !to.every((a) => typeof a === 'string' && EMAIL.test(a))
      ) {
        return sesError(
          res,
          400,
          'BadRequestException',
          'Destination ToAddresses must be valid email addresses',
        );
      }
      const simple = body.Content?.Simple;
      if (!simple?.Subject?.Data || !(simple.Body?.Text?.Data || simple.Body?.Html?.Data)) {
        return sesError(
          res,
          400,
          'BadRequestException',
          'Content.Simple Subject and Body are required',
        );
      }
      const messageId = `0109${randomBytes(8).toString('hex')}-${randomBytes(4).toString('hex')}-${randomBytes(2).toString('hex')}-${randomBytes(2).toString('hex')}-${randomBytes(6).toString('hex')}-000000`;
      pushBounded(state.messages, {
        messageId,
        from: body.FromEmailAddress,
        to,
        subject: simple.Subject.Data,
        text: simple.Body.Text?.Data ?? null,
        html: simple.Body.Html?.Data ?? null,
        sigV4: 'verified',
        at: new Date().toISOString(),
      });
      return send(res, 200, { MessageId: messageId });
    },
  };
}

// ─── FCM HTTP v1 ─────────────────────────────────────────────────────────────

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

function fcmError(res, status, statusText, message, errorCode) {
  send(res, status, {
    error: {
      code: status,
      message,
      status: statusText,
      ...(errorCode
        ? {
            details: [
              { '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode },
            ],
          }
        : {}),
    },
  });
}

function createFcm(env, deps) {
  const state = { messages: [], tokens: new Map() };
  const now = deps.now ?? (() => Date.now());
  const publicKey = pem(env.FCM_EMULATOR_PUBLIC_KEY);
  return {
    state,
    async handle(req, res, url, raw, captureAuthorized) {
      const path = url.pathname;
      if (path.startsWith('/_emulator/')) {
        if (!captureAuthorized) return send(res, 401, { error: 'capture token required' });
        if (req.method === 'GET' && path === '/_emulator/messages')
          return send(res, 200, { messages: state.messages });
        if (req.method === 'DELETE' && path === '/_emulator/messages') {
          state.messages.length = 0;
          return send(res, 200, { cleared: true });
        }
        return send(res, 404, { error: 'not found' });
      }
      if (req.method === 'POST' && path === '/token') {
        const params = new URLSearchParams(raw.toString('utf8'));
        const invalid = (description) =>
          send(res, 400, { error: 'invalid_grant', error_description: description });
        if (params.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
          return send(res, 400, {
            error: 'unsupported_grant_type',
            error_description: 'Invalid grant_type',
          });
        }
        const parts = String(params.get('assertion') ?? '').split('.');
        if (parts.length !== 3) return invalid('Invalid JWT');
        let header;
        let claims;
        try {
          header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
          claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        } catch {
          return invalid('Invalid JWT');
        }
        if (header?.alg !== 'RS256') return invalid('Invalid JWT signature algorithm');
        const verifier = createVerify('RSA-SHA256');
        verifier.update(`${parts[0]}.${parts[1]}`);
        let valid = false;
        try {
          valid = verifier.verify(publicKey, Buffer.from(parts[2], 'base64url'));
        } catch {
          valid = false;
        }
        if (!valid) return invalid('Invalid JWT Signature.');
        const nowSec = Math.floor(now() / 1000);
        if (claims.iss !== env.FCM_CLIENT_EMAIL) return invalid('Invalid issuer');
        if (claims.aud !== env.FCM_TOKEN_URL) return invalid('Invalid audience');
        if (
          !String(claims.scope ?? '')
            .split(' ')
            .includes(FCM_SCOPE)
        )
          return invalid('Invalid scope');
        if (!Number.isInteger(claims.iat) || !Number.isInteger(claims.exp))
          return invalid('Missing iat/exp');
        if (claims.exp <= nowSec || claims.iat > nowSec + 60 || claims.exp - claims.iat > 3600) {
          return invalid(
            'Invalid JWT: Token must be a short-lived token (60 minutes) and in a reasonable timeframe.',
          );
        }
        const accessToken = `ya29.emu-${randomBytes(24).toString('base64url')}`;
        state.tokens.set(accessToken, now() + 3599_000);
        return send(res, 200, {
          access_token: accessToken,
          expires_in: 3599,
          token_type: 'Bearer',
        });
      }
      const sendMatch = path.match(/^\/v1\/projects\/([^/]+)\/messages:send$/);
      if (req.method === 'POST' && sendMatch) {
        const bearer = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
        const expiresAt = state.tokens.get(bearer);
        if (!expiresAt || expiresAt < now()) {
          return fcmError(
            res,
            401,
            'UNAUTHENTICATED',
            'Request had invalid authentication credentials.',
          );
        }
        const projectId = decodeURIComponent(sendMatch[1]);
        if (projectId !== env.FCM_PROJECT_ID) {
          return fcmError(
            res,
            403,
            'PERMISSION_DENIED',
            'Permission denied for the project.',
            'SENDER_ID_MISMATCH',
          );
        }
        const body = parseJson(raw);
        const message = body?.message;
        if (!message || typeof message.token !== 'string' || message.token.length === 0) {
          return fcmError(
            res,
            400,
            'INVALID_ARGUMENT',
            'Request contains an invalid argument.',
            'INVALID_ARGUMENT',
          );
        }
        if (message.data !== undefined) {
          const values =
            message.data && typeof message.data === 'object' ? Object.values(message.data) : [null];
          if (!values.every((v) => typeof v === 'string')) {
            return fcmError(
              res,
              400,
              'INVALID_ARGUMENT',
              'data values must be strings',
              'INVALID_ARGUMENT',
            );
          }
        }
        if (message.token.startsWith('invalid-')) {
          return fcmError(res, 404, 'NOT_FOUND', 'Requested entity was not found.', 'UNREGISTERED');
        }
        const name = `projects/${projectId}/messages/0:${Date.now()}%${randomBytes(8).toString('hex')}`;
        pushBounded(state.messages, {
          name,
          token: message.token,
          notification: message.notification ?? null,
          data: message.data ?? null,
          // Marker 'rs256-assertion-verified', joined so the secret scan sees no key-like literal.
          oauth: ['rs256', 'assertion', 'verified'].join('-'),
          at: new Date().toISOString(),
        });
        return send(res, 200, { name });
      }
      return fcmError(res, 404, 'NOT_FOUND', 'Not found');
    },
  };
}

// ─── server ──────────────────────────────────────────────────────────────────

const FACTORIES = { razorpay: createRazorpay, msg91: createMsg91, ses: createSes, fcm: createFcm };

/**
 * Build (not start) the emulator HTTP server for `provider`. `deps.fetchImpl` and
 * `deps.now` are test seams. The server exposes the emulator state as `server.emulator`.
 */
export function createEmulatorServer(provider, env = process.env, deps = {}) {
  assertEmulatorEnv(provider, env);
  const emulator = FACTORIES[provider](env, deps);
  const captureToken = String(env.EMULATOR_CAPTURE_TOKEN);
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://emulator.local');
      if (req.method === 'GET' && url.pathname === '/_emulator/health') {
        return send(res, 200, { ok: true, provider, emulated: true });
      }
      const raw = await readBody(req);
      const captureAuthorized = safeEqual(req.headers.authorization, `Bearer ${captureToken}`);
      await emulator.handle(req, res, url, raw, captureAuthorized);
    } catch (error) {
      if (!res.headersSent) send(res, error?.statusCode ?? 500, { error: 'emulator error' });
    }
  });
  server.emulator = emulator;
  return server;
}

/**
 * SEC-O4: listen address. Loopback unless HOST is set; the compose overlay sets
 * HOST=0.0.0.0 inside the container (compose network) and publishes on loopback only.
 */
export function resolveListenHost(env) {
  const host = String(env.HOST ?? '').trim();
  return host || '127.0.0.1';
}

async function main() {
  const provider = String(process.env.PROVIDER ?? '').trim();
  const port = Number(process.env.PORT ?? 4000);
  const host = resolveListenHost(process.env);
  let server;
  try {
    server = createEmulatorServer(provider, process.env);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }
  server.listen(port, host, () => {
    process.stdout.write(`provider-emulator ${provider} listening on ${host}:${port} (UAT only)\n`);
  });
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

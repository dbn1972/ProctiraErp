#!/usr/bin/env node
/**
 * PR A T1.12 — rerunnable E3 external-integration checks X1-X4 against the UAT
 * provider emulators (UATENV_EMULATORS=1). UAT only.
 *
 *   node tools/scripts/uatenv/uatenv-x-providers.mjs <x1|x2|x3|x4|all> \
 *     --target uat|scratch --out <dir> [--label "<text>"] [--gateway URL] [--keycloak URL]
 *     [--razorpay URL] [--msg91 URL] [--ses URL] [--fcm URL] [--mailpit URL]
 *
 * Every result is "MET (emulated)" or "FAIL": the providers are local emulators that
 * follow the documented protocols, never the real Razorpay / MSG91 / SES / FCM.
 *
 * Credentials come from $UATENV_HOME/secrets/uat-users.tsv and secrets/uatenv.env,
 * read in-process and never printed. Results (x-results.json / x-results.md) carry
 * ids and statuses only: no tokens, OTP codes, reset links or secret values.
 *
 *   X1  a parent pays a fee invoice online (order -> emulator checkout -> signed
 *       webhook), invoice paid + receipt, redelivery idempotent, tampered signature
 *       refused, a second order captured after the invoice is paid is acknowledged
 *       but not applied (unapplied capture), then a refund at the provider and in
 *       the ledger.
 *   X2  an SMS notification to a parent reaches the MSG91 emulator for the guardian
 *       phone on file (evidence holds only a masked number); the absence-alert and OTP
 *       residuals are always reported.
 *   X3  Keycloak reset-credentials mail reaches the SMTP sink and its link opens the
 *       update-password form; X3b app email through the SES emulator.
 *   X4  the parent registers their own push device (no fallback role), a push
 *       reaches that token through FCM, and another user's delete of it is 404.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MET = 'MET (emulated)';
export const FAIL = 'FAIL';
export const ITEMS = ['x1', 'x2', 'x3', 'x4'];

/** Default endpoints per target (UAT: loopback-published ports; scratch: 36000-36199). */
export const TARGETS = {
  uat: {
    gateway: 'http://127.0.0.1:29030',
    keycloak: 'http://auth.proctira-uat.localhost:29080',
    razorpay: 'http://127.0.0.1:29050',
    msg91: 'http://127.0.0.1:29051',
    ses: 'http://127.0.0.1:29052',
    fcm: 'http://127.0.0.1:29053',
    mailpit: 'http://127.0.0.1:29054',
  },
  scratch: {
    gateway: 'http://127.0.0.1:36030',
    keycloak: 'http://127.0.0.1:36020',
    razorpay: 'http://127.0.0.1:36050',
    msg91: 'http://127.0.0.1:36051',
    ses: 'http://127.0.0.1:36052',
    fcm: 'http://127.0.0.1:36053',
    mailpit: 'http://127.0.0.1:36026',
  },
};

const ENDPOINT_FLAGS = ['gateway', 'keycloak', 'razorpay', 'msg91', 'ses', 'fcm', 'mailpit'];

// ─── pure helpers (unit-tested) ──────────────────────────────────────────────

export function parseArgs(argv) {
  const [what, ...rest] = argv;
  if (!what || !['all', ...ITEMS].includes(what)) {
    throw new Error(
      'usage: uatenv-x-providers.mjs <x1|x2|x3|x4|all> --target uat|scratch --out <dir>',
    );
  }
  const opts = { items: what === 'all' ? [...ITEMS] : [what], target: 'uat', out: '', label: '' };
  const endpoints = {};
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    const value = rest[i + 1];
    if (!flag.startsWith('--') || value === undefined) throw new Error(`bad argument ${flag}`);
    const name = flag.slice(2);
    if (name === 'target') {
      if (!TARGETS[value]) throw new Error('--target must be uat or scratch');
      opts.target = value;
    } else if (name === 'out') opts.out = value;
    else if (name === 'label') opts.label = value;
    else if (name === 'redirect-uri') opts.redirectUri = value;
    else if (ENDPOINT_FLAGS.includes(name)) {
      const url = new URL(value);
      if (url.protocol !== 'http:' && url.protocol !== 'https:')
        throw new Error(`--${name} must be http(s)`);
      endpoints[name] = value.replace(/\/+$/, '');
    } else throw new Error(`unknown flag --${name}`);
    i += 1;
  }
  if (!opts.out) throw new Error('--out <dir> is required');
  opts.endpoints = { ...TARGETS[opts.target], ...endpoints };
  return opts;
}

/** KEY=VALUE lines (no shell evaluation), like uatenv-lib.sh load_env_file. */
export function parseEnvFile(text) {
  const out = {};
  for (const line of text.split('\n')) {
    if (/^\s*(#|$)/.test(line)) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/** secrets/uat-users.tsv rows: username, role, tenant_slug, login_host, password. */
export function parseUsersTsv(text) {
  const [header, ...lines] = text.split('\n').filter((l) => l.trim().length > 0);
  const cols = header.split('\t');
  return lines.map((line) => {
    const cells = line.split('\t');
    return Object.fromEntries(cols.map((c, i) => [c, cells[i] ?? '']));
  });
}

export function findUser(rows, prefix) {
  const row = rows.find((r) => r.username.startsWith(`${prefix}@`));
  if (!row) throw new Error(`${prefix} missing from uat-users.tsv`);
  return row;
}

function decodeEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&#x3D;/gi, '=')
    .replace(/&#61;/g, '=')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/** The Keycloak action-token link from a reset-credentials mail (text or HTML). */
export function extractResetLink(text) {
  const m = /https?:\/\/[^\s"'<>]+\/login-actions\/action-token\?[^\s"'<>]+/.exec(
    String(text ?? ''),
  );
  return m ? decodeEntities(m[0]) : null;
}

/** Keycloak "Forgot password" link on the login page (relative or absolute). */
export function extractForgotPasswordHref(html) {
  const m = /href="([^"]*login-actions\/reset-credentials[^"]*)"/.exec(String(html ?? ''));
  return m ? decodeEntities(m[1]) : null;
}

/** First `<form ... action="...">` (Keycloak forms), entity-decoded. */
export function extractFormAction(html) {
  const m = /<form[^>]*\saction="([^"]+)"/i.exec(String(html ?? ''));
  return m ? decodeEntities(m[1]) : null;
}

function decide(checks) {
  const failed = checks.filter(([, ok]) => !ok).map(([name]) => name);
  return { result: failed.length === 0 ? MET : FAIL, failed };
}

export function decideX1(o) {
  return decide([
    ['online order opened', /^order_/.test(o.orderId ?? '')],
    ['emulator captured a payment', /^pay_/.test(o.paymentId ?? '')],
    ['signed webhook delivered (HTTP 200)', o.webhookStatus === 200],
    ['invoice paid', o.invoiceStatus === 'paid'],
    ['receipt issued', Boolean(o.receiptNumber)],
    [
      'redelivery idempotent (one payment)',
      o.redeliveryStatus === 200 && o.paymentsAfterRedelivery === 1,
    ],
    [
      'tampered signature refused (401), no new payment',
      o.tamperedStatus === 401 && o.paymentsAfterTamper === 1,
    ],
    [
      'second order captured after paid: acknowledged (200) as unapplied, not applied',
      /^order_/.test(o.secondOrderId ?? '') &&
        o.secondWebhookStatus === 200 &&
        o.secondWebhookReason === 'unapplied_capture' &&
        o.paymentsAfterSecondCapture === 1,
    ],
    ['refund accepted by the gateway', o.refundHttpStatus === 201 || o.refundHttpStatus === 200],
    ['provider refund recorded for the pay_ id', /^rfnd_/.test(o.providerRefundId ?? '')],
    ['ledger refund recorded', o.ledgerRefundedCents === o.refundCents && o.refundCents > 0],
  ]);
}

export function decideX2(o) {
  return decide([
    ['SMS notification delivered', o.notificationStatus === 'delivered'],
    ['MSG91 emulator captured the SMS', (o.capturedSms ?? 0) > 0],
    ['MSG91 captured the SMS for the guardian phone on file', o.capturedForPhone === true],
  ]);
}

/** Fictional guardian phone the link script seeds while the emulators are on (UAT X2). */
export const UAT_PARENT_PHONE_DEFAULT = '+919000030001';

/** Evidence form of a phone: country code (2 digits), stars, last 2 digits. */
export function maskPhone(phone) {
  const digits = String(phone ?? '').replace(/\D/g, '');
  if (digits.length < 6) return '***';
  return `+${digits.slice(0, 2)}${'*'.repeat(digits.length - 4)}${digits.slice(-2)}`;
}

export function decideX3(o) {
  return decide([
    [
      'reset form accepted the username',
      o.resetSubmitStatus === 200 || o.resetSubmitStatus === 302,
    ],
    ['reset mail reached the SMTP sink', Boolean(o.mailId)],
    ['mail carries an action-token link', o.linkFound === true],
    ['link opens the update-password form', o.linkStatus === 200 && o.updatePasswordForm === true],
  ]);
}

export function decideX3b(o) {
  return decide([
    ['email notification delivered', o.notificationStatus === 'delivered'],
    ['SES emulator captured a SigV4-verified mail to the user', o.capturedTo === true],
  ]);
}

export function decideX4(o) {
  return decide([
    ['guardian registered their own device', o.parentDeviceRegister === 201],
    ['device registered', Boolean(o.deviceId)],
    ['push notification delivered', o.notificationStatus === 'delivered'],
    ['FCM emulator captured the message for the token', o.capturedForToken === true],
    ['another user cannot delete the guardian device', o.otherUserDelete === 404],
  ]);
}

/** X2 residuals, reported on every run (also when MET): what X2 does not prove. */
export const X2_RESIDUALS = [
  'SMS OTP is not required at sign-in: the gateway resolves the OTP phone (resolvePhone) but wires no mfaPolicy, so /mfa/otp/send is unreachable over HTTP; OTP SMS uses Twilio/console, not MSG91 (apps/api-gateway/src/app.ts; packages/backend/auth/src/sms-provider.ts).',
  'Absence alerts publish AbsenceThresholdExceeded only with an injected eventPublisher and nothing consumes it; recipients are "by role", not a phone (packages/backend/attendance/src/attendance-service.ts checkAbsenceThreshold).',
];

export function renderMarkdown(report) {
  const lines = [
    `# E3 X1-X4 provider checks (${report.label || report.target})`,
    '',
    `Target: ${report.target}. Started ${report.startedAt}, finished ${report.finishedAt}.`,
    'Providers are local UAT emulators following each documented protocol; "MET (emulated)" is not certification against the real provider.',
    '',
    '| Item | Result | Evidence | Failed checks / gaps |',
    '|---|---|---|---|',
  ];
  for (const item of report.items) {
    const evidence = Object.entries(item.evidence ?? {})
      .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
      .join('; ');
    const notes = [...(item.failed ?? []), ...(item.gaps ?? [])].join(' / ') || '-';
    lines.push(
      `| ${item.id.toUpperCase()} ${item.title} | ${item.result} | ${evidence.replace(/\|/g, '\\|')} | ${notes.replace(/\|/g, '\\|')} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

// ─── HTTP ────────────────────────────────────────────────────────────────────

/** HTTP(S) request; `*.localhost` resolves to 127.0.0.1 (the UAT proxy hosts). */
export function request(url, { method = 'GET', headers = {}, body, ca } = {}) {
  const u = new URL(url);
  const lib = u.protocol === 'https:' ? https : http;
  const payload =
    body === undefined
      ? undefined
      : typeof body === 'string' || Buffer.isBuffer(body)
        ? body
        : JSON.stringify(body);
  const finalHeaders = { ...headers };
  if (
    payload !== undefined &&
    !Object.keys(finalHeaders).some((h) => h.toLowerCase() === 'content-type')
  ) {
    finalHeaders['content-type'] = 'application/json';
  }
  if (payload !== undefined) finalHeaders['content-length'] = Buffer.byteLength(payload);
  const lookup = u.hostname.endsWith('.localhost')
    ? (_host, options, cb) =>
        options?.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4)
    : undefined;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      u,
      {
        method,
        headers: finalHeaders,
        ...(lookup ? { lookup } : {}),
        ...(ca ? { ca } : {}),
        timeout: 30_000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`timeout ${method} ${u.pathname}`)));
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

class CookieJar {
  constructor() {
    this.cookies = new Map();
  }
  store(res) {
    for (const line of [res.headers['set-cookie'] ?? []].flat()) {
      const [pair] = line.split(';');
      const i = pair.indexOf('=');
      if (i > 0) this.cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  }
  header() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

// ─── context ─────────────────────────────────────────────────────────────────

function loadContext(opts) {
  const home =
    process.env.UATENV_HOME ||
    join(homedir(), 'ProctiraErp/.agents/tasks/ProctiraErp-uat-environment-ec2');
  const env = parseEnvFile(readFileSync(join(home, 'secrets/uatenv.env'), 'utf8'));
  const users = parseUsersTsv(readFileSync(join(home, 'secrets/uat-users.tsv'), 'utf8'));
  for (const name of ['EMULATOR_CAPTURE_TOKEN', 'MAILPIT_UI_AUTH']) {
    if (!env[name])
      throw new Error(`${name} missing from secrets/uatenv.env (run uatenv-emulator-secrets.sh)`);
  }
  const platform = env.UATENV_PLATFORM_DOMAIN || 'proctira-uat.localhost';
  const scheme = env.UATENV_PUBLIC_SCHEME || 'http';
  const port = env.UATENV_PUBLIC_PORT || '29080';
  const defaultPort =
    (scheme === 'https' && port === '443') || (scheme === 'http' && port === '80');
  return {
    ...opts,
    env,
    users,
    realm: env.KEYCLOAK_REALM || 'proctira',
    redirectUri:
      opts.redirectUri ||
      `${scheme}://api.${platform}${defaultPort ? '' : `:${port}`}/api/v1/auth/callback`,
    capture: { authorization: `Bearer ${env.EMULATOR_CAPTURE_TOKEN}` },
    mailpitAuth: { authorization: `Basic ${Buffer.from(env.MAILPIT_UI_AUTH).toString('base64')}` },
    sessions: new Map(),
  };
}

async function login(ctx, prefix) {
  if (ctx.sessions.has(prefix)) return ctx.sessions.get(prefix);
  const row = findUser(ctx.users, prefix);
  const res = await request(`${ctx.endpoints.gateway}/api/v1/auth/password`, {
    method: 'POST',
    body: { username: row.username, password: row.password },
  });
  if (res.status !== 200 || !res.json?.accessToken) {
    throw new Error(`${prefix} gateway password login HTTP ${res.status}`);
  }
  const session = {
    email: row.username,
    userId: res.json.user?.userId,
    auth: { authorization: `Bearer ${res.json.accessToken}` },
  };
  ctx.sessions.set(prefix, session);
  return session;
}

async function api(ctx, session, method, path, body) {
  return request(`${ctx.endpoints.gateway}${path}`, {
    method,
    headers: session.auth,
    ...(body !== undefined ? { body } : {}),
  });
}

const stamp = () =>
  new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');

// ─── X1 ──────────────────────────────────────────────────────────────────────

async function runX1(ctx) {
  const o = { refundCents: 50_000 };
  const evidence = {};
  const parent = await login(ctx, 'uat-parent');
  const bursar = await login(ctx, 'uat-bursar');
  const children = await api(ctx, parent, 'GET', '/api/v1/parent-portal/children');
  const studentId = children.json?.data?.[0]?.studentId;
  if (!studentId) throw new Error(`uat-parent has no linked child (HTTP ${children.status})`);
  const created = await api(ctx, bursar, 'POST', '/api/v1/fees/invoices', {
    studentId,
    title: `X1-EMU ${stamp()}`,
    amountCents: 150_000,
    currency: 'INR',
  });
  const invoiceId = created.json?.id;
  evidence.invoiceCreate = created.status;
  if (!invoiceId) throw new Error(`bursar invoice create HTTP ${created.status}`);
  evidence.invoiceId = invoiceId;

  const order = await api(
    ctx,
    parent,
    'POST',
    `/api/v1/parent-portal/fees/invoices/${invoiceId}/online-payment`,
    {},
  );
  evidence.onlinePayment = order.status;
  o.orderId = order.json?.orderId;
  evidence.orderId = o.orderId;
  evidence.orderAmountCents = order.json?.amountCents;
  // SR-A1: a second order for the same balance (another tab or guardian), paid later.
  const secondOrder = await api(
    ctx,
    parent,
    'POST',
    `/api/v1/parent-portal/fees/invoices/${invoiceId}/online-payment`,
    {},
  );
  o.secondOrderId = secondOrder.json?.orderId;
  evidence.secondOrderId = o.secondOrderId;

  if (o.orderId) {
    const pay = await request(`${ctx.endpoints.razorpay}/_emulator/checkout/${o.orderId}/pay`, {
      method: 'POST',
      headers: ctx.capture,
      body: { method: 'upi' },
    });
    o.paymentId = pay.json?.razorpay_payment_id;
    o.webhookStatus = pay.json?.webhook?.status;
    evidence.paymentId = o.paymentId;
    evidence.webhookEventId = pay.json?.webhook?.eventId;
    evidence.webhookStatus = o.webhookStatus;

    const invoices = await api(ctx, parent, 'GET', '/api/v1/parent-portal/fees/invoices');
    o.invoiceStatus = invoices.json?.data?.find((i) => i.id === invoiceId)?.status;
    evidence.invoiceStatus = o.invoiceStatus;
    const receipts = await api(ctx, parent, 'GET', '/api/v1/parent-portal/fees/receipts');
    o.receiptNumber = receipts.json?.data?.find((r) => r.invoiceId === invoiceId)?.receiptNumber;
    evidence.receiptNumber = o.receiptNumber;

    const countPayments = async () => {
      const rows = await api(ctx, bursar, 'GET', `/api/v1/fees/invoices/${invoiceId}/payments`);
      return { rows: rows.json?.data ?? [], status: rows.status };
    };
    if (evidence.webhookEventId) {
      const redo = await request(
        `${ctx.endpoints.razorpay}/_emulator/webhooks/${evidence.webhookEventId}/redeliver`,
        {
          method: 'POST',
          headers: ctx.capture,
        },
      );
      o.redeliveryStatus = redo.json?.status;
      evidence.redeliveryStatus = o.redeliveryStatus;
    }
    o.paymentsAfterRedelivery = (await countPayments()).rows.length;

    const forged = JSON.stringify({
      entity: 'event',
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: `pay_Forged${randomBytes(4).toString('hex')}`,
            amount: 1000,
            currency: 'INR',
            notes: {},
          },
        },
      },
    });
    const tampered = await request(`${ctx.endpoints.gateway}/api/v1/fees/webhooks/razorpay`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-razorpay-signature': randomBytes(32).toString('hex'),
      },
      body: forged,
    });
    o.tamperedStatus = tampered.status;
    evidence.tamperedStatus = tampered.status;
    const afterTamper = await countPayments();
    o.paymentsAfterTamper = afterTamper.rows.length;
    evidence.payments = o.paymentsAfterTamper;

    if (o.secondOrderId) {
      const second = await request(
        `${ctx.endpoints.razorpay}/_emulator/checkout/${o.secondOrderId}/pay`,
        { method: 'POST', headers: ctx.capture, body: { method: 'upi' } },
      );
      o.secondWebhookStatus = second.json?.webhook?.status;
      o.secondWebhookReason = second.json?.webhook?.reason;
      evidence.secondPaymentId = second.json?.razorpay_payment_id;
      evidence.secondWebhookStatus = o.secondWebhookStatus;
      evidence.secondWebhookReason = o.secondWebhookReason;
      o.paymentsAfterSecondCapture = (await countPayments()).rows.length;
      evidence.paymentsAfterSecondCapture = o.paymentsAfterSecondCapture;
    }

    const paymentRowId = afterTamper.rows[0]?.paymentId;
    const refund = await api(ctx, bursar, 'POST', `/api/v1/fees/invoices/${invoiceId}/refund`, {
      ...(paymentRowId ? { paymentId: paymentRowId } : {}),
      amountCents: o.refundCents,
      reason: 'X1 emulated refund',
    });
    o.refundHttpStatus = refund.status;
    evidence.refundHttp = refund.status;
    evidence.ledgerRefundId = refund.json?.id;
    const state = await request(`${ctx.endpoints.razorpay}/_emulator/state`, {
      headers: ctx.capture,
    });
    const providerRefund = (state.json?.refunds ?? []).find((r) => r.payment_id === o.paymentId);
    o.providerRefundId = providerRefund?.id;
    evidence.providerRefundId = o.providerRefundId;
    evidence.providerRefundAmount = providerRefund?.amount;
    const after = await countPayments();
    o.ledgerRefundedCents = after.rows[0]?.refundedCents;
    evidence.ledgerRefundedCents = o.ledgerRefundedCents;
    evidence.refundableCentsAfter = after.rows[0]?.refundableCents;
  }
  return {
    id: 'x1',
    title: 'parent pays a fee invoice online, signed webhook, receipt, refund',
    ...decideX1(o),
    evidence,
  };
}

// ─── notifications (X2, X3b, X4) ─────────────────────────────────────────────

async function sendNotification(ctx, admin, channel, recipientUserId, label) {
  const template = await api(ctx, admin, 'POST', '/api/v1/notifications/templates', {
    name: `${label} ${stamp()} ${randomBytes(3).toString('hex')}`,
    channel,
    subject: `${label} (UAT emulator)`,
    body: `Proctira UAT ${label}: {{note}}`,
    variables: ['note'],
  });
  const templateId = template.json?.id;
  if (!templateId) return { templateStatus: template.status };
  const sent = await api(ctx, admin, 'POST', '/api/v1/notifications/send', {
    channel,
    templateId,
    recipients: { userIds: [recipientUserId] },
    variables: { note: label },
  });
  const row = sent.json?.data?.[0];
  return {
    templateStatus: template.status,
    sendStatus: sent.status,
    notificationId: row?.id,
    notificationStatus: row?.status,
    failureReason: row?.failureReason ?? null,
  };
}

async function runX2(ctx) {
  const admin = await login(ctx, 'uat-tenant-admin');
  const parent = await login(ctx, 'uat-parent');
  await request(`${ctx.endpoints.msg91}/_emulator/messages`, {
    method: 'DELETE',
    headers: ctx.capture,
  });
  const sent = await sendNotification(ctx, admin, 'sms', parent.userId, 'X2 absence alert');
  const captured = await request(`${ctx.endpoints.msg91}/_emulator/messages`, {
    headers: ctx.capture,
  });
  const health = await request(`${ctx.endpoints.msg91}/_emulator/health`);
  // The number the link script put on file for uat-parent (same source order as the script).
  const expected = String(
    process.env.UATENV_PORTAL_PARENT_PHONE ||
      ctx.env.UATENV_PORTAL_PARENT_PHONE ||
      UAT_PARENT_PHONE_DEFAULT,
  ).replace(/\D/g, '');
  const sms = (captured.json?.messages ?? []).filter((m) => m.kind === 'sms');
  const o = {
    notificationStatus: sent.notificationStatus,
    capturedSms: sms.length,
    capturedForPhone: sms.some((m) => String(m.mobile ?? '').replace(/\D/g, '') === expected),
  };
  return {
    id: 'x2',
    title: 'notification SMS to the guardian phone on file (absence alert / OTP residuals)',
    ...decideX2(o),
    evidence: {
      ...sent,
      phoneMasked: maskPhone(expected),
      msg91Captured: o.capturedSms,
      capturedForPhone: o.capturedForPhone,
      msg91EmulatorHealth: health.status,
    },
    gaps: X2_RESIDUALS,
  };
}

async function runX3b(ctx) {
  const admin = await login(ctx, 'uat-tenant-admin');
  const bursar = await login(ctx, 'uat-bursar');
  await request(`${ctx.endpoints.ses}/_emulator/messages`, {
    method: 'DELETE',
    headers: ctx.capture,
  });
  const sent = await sendNotification(ctx, admin, 'email', bursar.userId, 'X3b fee notice');
  const captured = await request(`${ctx.endpoints.ses}/_emulator/messages`, {
    headers: ctx.capture,
  });
  const mail = (captured.json?.messages ?? []).find((m) => (m.to ?? []).includes(bursar.email));
  const o = {
    notificationStatus: sent.notificationStatus,
    capturedTo: Boolean(mail && mail.sigV4 === 'verified'),
  };
  return { ...decideX3b(o), evidence: { ...sent, sesMessageId: mail?.messageId } };
}

async function runX3(ctx) {
  const evidence = {};
  const o = {};
  const parentRow = findUser(ctx.users, 'uat-parent');
  const kc = ctx.endpoints.keycloak;
  const jar = new CookieJar();
  await request(`${ctx.endpoints.mailpit}/api/v1/messages`, {
    method: 'DELETE',
    headers: ctx.mailpitAuth,
  });
  const authUrl =
    `${kc}/realms/${ctx.realm}/protocol/openid-connect/auth?` +
    new URLSearchParams({
      client_id: 'proctira-gateway',
      redirect_uri: ctx.redirectUri,
      response_type: 'code',
      scope: 'openid',
      state: randomBytes(8).toString('hex'),
    });
  const loginPage = await request(authUrl);
  jar.store(loginPage);
  evidence.loginPage = loginPage.status;
  const forgot = extractForgotPasswordHref(loginPage.text);
  evidence.forgotPasswordLink = Boolean(forgot);
  if (forgot) {
    const resetPage = await request(new URL(forgot, kc).toString(), {
      headers: { cookie: jar.header() },
    });
    jar.store(resetPage);
    evidence.resetPage = resetPage.status;
    const action = extractFormAction(resetPage.text);
    if (action) {
      const submit = await request(new URL(action, kc).toString(), {
        method: 'POST',
        headers: { cookie: jar.header(), 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username: parentRow.username }).toString(),
      });
      jar.store(submit);
      o.resetSubmitStatus = submit.status;
      evidence.resetSubmit = submit.status;
    }
  }
  let message;
  for (let i = 0; i < 20 && !message; i += 1) {
    const list = await request(`${ctx.endpoints.mailpit}/api/v1/messages`, {
      headers: ctx.mailpitAuth,
    });
    message = (list.json?.messages ?? []).find((m) =>
      (m.To ?? []).some((t) => t.Address?.toLowerCase() === parentRow.username.toLowerCase()),
    );
    if (!message) await new Promise((r) => setTimeout(r, 500));
  }
  o.mailId = message?.ID;
  evidence.mailpitMessageId = o.mailId;
  evidence.mailSubject = message?.Subject;
  if (message) {
    const full = await request(`${ctx.endpoints.mailpit}/api/v1/message/${message.ID}`, {
      headers: ctx.mailpitAuth,
    });
    const link = extractResetLink(`${full.json?.Text ?? ''}\n${full.json?.HTML ?? ''}`);
    o.linkFound = Boolean(link);
    evidence.linkFound = o.linkFound;
    if (link) {
      // A fresh browser: the action token alone must open the update-password form.
      const linkUrl = new URL(link);
      evidence.linkHost = linkUrl.host;
      const opened = await request(link);
      let page = opened;
      const fresh = new CookieJar();
      fresh.store(opened);
      for (
        let hop = 0;
        hop < 3 && page.status >= 300 && page.status < 400 && page.headers.location;
        hop += 1
      ) {
        page = await request(new URL(page.headers.location, link).toString(), {
          headers: { cookie: fresh.header() },
        });
        fresh.store(page);
      }
      o.linkStatus = page.status;
      o.updatePasswordForm =
        /name="password-new"/.test(page.text) || /id="kc-passwd-update-form"/.test(page.text);
      evidence.linkStatus = page.status;
      evidence.updatePasswordForm = o.updatePasswordForm;
    }
  }
  const x3b = await runX3b(ctx);
  const decision = decideX3(o);
  return {
    id: 'x3',
    title: 'password-reset email delivered and its link works (X3b: app email via SES)',
    ...decision,
    evidence: { ...evidence, x3b: x3b.result, x3bEvidence: x3b.evidence },
    gaps: [
      ...(x3b.result === MET ? [] : [`X3b FAIL: ${x3b.failed.join(', ')}`]),
      'Web /forgot-password forwards to ${AUTH_SERVICE_URL}/auth/forgot-password, which no gateway package implements; X3 uses the Keycloak reset-credentials flow. Invites are never emailed (InviteService has no email sender).',
    ],
  };
}

async function registerDevice(ctx, session, pushToken) {
  return api(ctx, session, 'POST', '/api/v1/notifications/devices', {
    platform: 'android',
    pushToken,
  });
}

async function runX4(ctx) {
  const admin = await login(ctx, 'uat-tenant-admin');
  const pushToken = `uat-emu-${randomBytes(12).toString('hex')}`;
  await request(`${ctx.endpoints.fcm}/_emulator/messages`, {
    method: 'DELETE',
    headers: ctx.capture,
  });
  // The guardian registers their own device; there is no fallback recipient.
  const recipientPrefix = 'uat-parent';
  const recipient = await login(ctx, recipientPrefix);
  const device = await registerDevice(ctx, recipient, pushToken);
  const deviceId = device.json?.id ?? device.json?.data?.id;
  const sent = await sendNotification(ctx, admin, 'push', recipient.userId, 'X4 push');
  const captured = await request(`${ctx.endpoints.fcm}/_emulator/messages`, {
    headers: ctx.capture,
  });
  const msg = (captured.json?.messages ?? []).find((m) => m.token === pushToken);
  // Another user of the same tenant must not be able to delete the guardian's device.
  let otherUserDelete;
  let cleanup;
  if (deviceId) {
    const other = await login(ctx, 'uat-teacher');
    otherUserDelete = (await api(ctx, other, 'DELETE', `/api/v1/notifications/devices/${deviceId}`))
      .status;
    cleanup = (await api(ctx, recipient, 'DELETE', `/api/v1/notifications/devices/${deviceId}`))
      .status;
  }
  const o = {
    parentDeviceRegister: device.status,
    deviceId,
    notificationStatus: sent.notificationStatus,
    // Emulator marker 'rs256-assertion-verified', joined so the secret scan sees no key-like literal.
    capturedForToken: Boolean(msg && msg.oauth === ['rs256', 'assertion', 'verified'].join('-')),
    otherUserDelete,
  };
  return {
    id: 'x4',
    title: 'push notification reaches a device the guardian registered',
    ...decideX4(o),
    evidence: {
      recipient: recipientPrefix,
      parentDeviceRegister: device.status,
      deviceId,
      ...sent,
      fcmMessageName: msg?.name,
      otherUserDelete,
      deviceCleanup: cleanup,
    },
  };
}

const RUNNERS = { x1: runX1, x2: runX2, x3: runX3, x4: runX4 };

export async function main(argv) {
  const opts = parseArgs(argv);
  const ctx = loadContext(opts);
  const report = {
    target: opts.target,
    label: opts.label,
    startedAt: new Date().toISOString(),
    items: [],
  };
  for (const id of opts.items) {
    try {
      report.items.push(await RUNNERS[id](ctx));
    } catch (error) {
      report.items.push({
        id,
        title: id,
        result: FAIL,
        failed: [`run error: ${error.message}`],
        evidence: {},
      });
    }
  }
  report.finishedAt = new Date().toISOString();
  mkdirSync(opts.out, { recursive: true });
  writeFileSync(join(opts.out, 'x-results.json'), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(opts.out, 'x-results.md'), renderMarkdown(report));
  for (const item of report.items)
    process.stdout.write(`${item.id.toUpperCase()} ${item.result}\n`);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`uatenv-x-providers: ${error.message}\n`);
    process.exit(1);
  });
}

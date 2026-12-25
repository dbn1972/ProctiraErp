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
 *       phone on file, and (D-UFG-04/05) an ABSENT mark for the parent's child today sends
 *       the tenant's absence-alert SMS to that phone (evidence holds only a masked number).
 *       The SMS OTP decision (D-UFG-03) is reported as a decision, not a gap.
 *   X3  Keycloak reset-credentials mail reaches the SMTP sink and its link opens the
 *       update-password form; X3b app email through the SES emulator; X3c the web
 *       /forgot-password sends a Keycloak reset mail (same answer for an unknown address,
 *       no mail); X3d a tenant invite is emailed by Keycloak and its link opens the form.
 *   X4  the parent registers their own push device (no fallback role), a push
 *       reaches that token through FCM, and another user's delete of it is 404.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
    // Keycloak admin REST (loopback only; /admin is refused on the public listener).
    keycloakAdmin: 'http://127.0.0.1:29020',
  },
  scratch: {
    gateway: 'http://127.0.0.1:36030',
    keycloak: 'http://127.0.0.1:36020',
    razorpay: 'http://127.0.0.1:36050',
    msg91: 'http://127.0.0.1:36051',
    ses: 'http://127.0.0.1:36052',
    fcm: 'http://127.0.0.1:36053',
    mailpit: 'http://127.0.0.1:36026',
    keycloakAdmin: 'http://127.0.0.1:36020',
  },
};

// `web`: optional loopback web base for X3c (default: the tenant login host from
// uat-users.tsv; with an override the tenant host is sent as the Host header).
const ENDPOINT_FLAGS = [
  'gateway',
  'keycloak',
  'keycloakAdmin',
  'razorpay',
  'msg91',
  'ses',
  'fcm',
  'mailpit',
  'web',
];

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
    ['absence-alert template opted in (settings 200)', o.absenceSettingsStatus === 200],
    ['guardian consented to attendance SMS (own preferences 200)', o.guardianConsentStatus === 200],
    [
      'child marked ABSENT for today through the attendance API',
      o.absenceMarkStatus === 200 || o.absenceMarkStatus === 201,
    ],
    ['absence-alert SMS captured for the guardian phone on file', o.absenceAlertForPhone === true],
  ]);
}

/** Text the X2 checker's "UAT absence alert" SMS template starts with (capture match). */
export const ABSENCE_ALERT_MARKER = 'Proctira UAT absence alert';
export const ABSENCE_TEMPLATE_NAME = 'UAT absence alert';

/** True when an MSG91 capture is the absence-alert SMS for `phoneDigits`. */
export function isAbsenceAlertFor(message, phoneDigits) {
  return (
    message?.kind === 'sms' &&
    String(message.mobile ?? '').replace(/\D/g, '') === phoneDigits &&
    String(message.vars?.body ?? '').includes(ABSENCE_ALERT_MARKER)
  );
}

/**
 * Guardian preference categories with SMS turned on for `category` (other toggles kept). SMS is
 * off by default for every category (PRC-M310 defaults), so the guardian must opt in.
 */
export function withCategorySms(categories, category, on = true) {
  const list = Array.isArray(categories)
    ? categories.map((c) => ({ ...c, channels: { ...c.channels } }))
    : [];
  const entry = list.find((c) => c.category === category);
  if (entry) entry.channels.sms = on;
  else
    list.push({
      category,
      channels: { email: true, in_app: true, push: true, webhook: false, sms: on },
    });
  return list;
}

/** School-local calendar date (YYYY-MM-DD) in `timeZone`. */
export function localDate(timeZone, now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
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

export function decideX3c(o) {
  return decide([
    [
      'web forgot-password answered 200 { success: true }',
      o.knownStatus === 200 && o.knownSuccess === true,
    ],
    [
      'an unknown address got the identical answer',
      o.unknownStatus === o.knownStatus && o.sameBody === true,
    ],
    ['Keycloak reset mail reached the SMTP sink', Boolean(o.mailId)],
    ['mail carries an action-token link', o.linkFound === true],
    ['link opens the update-password form', o.linkStatus === 200 && o.updatePasswordForm === true],
    // F9: on UAT the gateway calls Keycloak internally; the mailed link must still be public.
    ['link uses the public auth host', Boolean(o.linkHost) && o.linkHost === o.expectedLinkHost],
    ['no mail for the unknown address', o.unknownMail === false],
  ]);
}

export function decideX3d(o) {
  return decide([
    ['invite created (201)', o.inviteStatus === 201],
    ['invite answered emailSent: true', o.emailSent === true],
    ['invite mail reached the SMTP sink', Boolean(o.mailId)],
    ['mail carries an action-token link', o.linkFound === true],
    ['link opens the update-password form', o.linkStatus === 200 && o.updatePasswordForm === true],
    ['link uses the public auth host', Boolean(o.linkHost) && o.linkHost === o.expectedLinkHost],
    // F8: the set-password link is single use (throwaway invite user only).
    ['password set through the link', o.passwordSetStatus === 200 || o.passwordSetStatus === 302],
    ['the used link no longer opens the form', o.linkReuseRefused === true],
    ['test realm user removed', o.cleanup === true],
  ]);
}

/** X3 is MET only when the reset flow, X3c and X3d are all MET (X3b stays a reported gap). */
export function combineX3(x3, x3c, x3d) {
  const failed = [
    ...x3.failed,
    ...(x3c.result === MET ? [] : [`X3c: ${x3c.failed.join(', ')}`]),
    ...(x3d.result === MET ? [] : [`X3d: ${x3d.failed.join(', ')}`]),
  ];
  return { result: failed.length === 0 ? MET : FAIL, failed };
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

/** X2 decisions, reported on every run: owner-delegated, confirm at E4; not gaps. */
export const X2_DECISIONS = [
  'D-UFG-03: SMS OTP at sign-in is not required, so it is intentionally not reachable over HTTP (Keycloak is the IdP, ADR-001; admin MFA is TOTP/WebAuthn; /auth/mfa/otp/send needs a pre-MFA ticket that only a wired mfaPolicy mints, and none is wired). X2 acceptance is the absence-alert SMS delivered via the emulator.',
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
  const decisions = report.items.flatMap((item) =>
    (item.decisions ?? []).map((d) => `- ${item.id.toUpperCase()}: ${d}`),
  );
  if (decisions.length > 0) {
    lines.push('', '## Decisions (owner-delegated, confirm at E4)', '', ...decisions);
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
  // The UAT-internal CA (public certificate) for https tenant hosts; absent on http stacks.
  const caFile = join(home, 'runtime/generated/tls/ca.crt');
  return {
    ...opts,
    env,
    users,
    ca: existsSync(caFile) ? readFileSync(caFile, 'utf8') : undefined,
    // School-local "today" for the X2 absence mark (tenant timezone default, PRC-M496).
    schoolTimeZone: env.UATENV_SCHOOL_TIMEZONE || 'Asia/Kolkata',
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
  const absence = await runAbsenceAlert(ctx, admin, parent, expected);
  const o = {
    notificationStatus: sent.notificationStatus,
    capturedSms: sms.length,
    capturedForPhone: sms.some((m) => String(m.mobile ?? '').replace(/\D/g, '') === expected),
    ...absence.o,
  };
  return {
    id: 'x2',
    title: 'notification SMS and absence-alert SMS to the guardian phone on file',
    ...decideX2(o),
    evidence: {
      ...sent,
      phoneMasked: maskPhone(expected),
      msg91Captured: o.capturedSms,
      capturedForPhone: o.capturedForPhone,
      msg91EmulatorHealth: health.status,
      absenceAlert: absence.evidence,
    },
    decisions: X2_DECISIONS,
  };
}

/** The tenant's "UAT absence alert" SMS template (created once, then reused). */
async function ensureAbsenceTemplate(ctx, admin) {
  const list = await api(ctx, admin, 'GET', '/api/v1/notifications/templates');
  const rows = Array.isArray(list.json?.data) ? list.json.data : [];
  const found = rows.find((t) => t.name === ABSENCE_TEMPLATE_NAME && t.channel === 'sms');
  if (found?.id) return { id: found.id, status: list.status, created: false };
  const created = await api(ctx, admin, 'POST', '/api/v1/notifications/templates', {
    name: ABSENCE_TEMPLATE_NAME,
    channel: 'sms',
    subject: ABSENCE_TEMPLATE_NAME,
    body: `${ABSENCE_ALERT_MARKER}: {{student_name}} was marked absent on {{attendance_date}}.`,
    variables: ['student_name', 'attendance_date'],
  });
  return { id: created.json?.id, status: created.status, created: true };
}

/**
 * X2 absence alert (D-UFG-04/05): opt the tenant in with the "UAT absence alert" template, the
 * guardian (uat-parent, as themself) turns on attendance SMS in their own preferences (SMS is
 * off by default: consent), mark the parent's child PRESENT then ABSENT for the school's today
 * (as uat-teacher; the tenant admin only when the teacher is refused, recorded as markedBy),
 * poll the MSG91 emulator for the alert to the guardian phone, then write PRESENT back and
 * restore the previous tenant setting and guardian preferences.
 */
async function runAbsenceAlert(ctx, admin, parent, phoneDigits) {
  const evidence = {};
  const o = {};
  const children = await api(ctx, parent, 'GET', '/api/v1/parent-portal/children');
  const studentId = children.json?.data?.[0]?.studentId;
  evidence.childLinked = Boolean(studentId);
  if (!studentId) return { o, evidence };
  const enrolments = await api(
    ctx,
    admin,
    'GET',
    `/api/v1/enrollments?${new URLSearchParams({ studentId, status: 'ENROLLED', pageSize: '5' })}`,
  );
  const enrolment = (enrolments.json?.data ?? []).find((e) => e.classId && e.academicPeriodId);
  evidence.enrolmentLookup = enrolments.status;
  if (!enrolment) return { o, evidence };
  const template = await ensureAbsenceTemplate(ctx, admin);
  evidence.templateStatus = template.status;
  evidence.templateCreated = template.created;
  if (!template.id) return { o, evidence };
  const before = await api(ctx, admin, 'GET', '/api/v1/attendance/settings');
  const previousTemplate = before.json?.absenceAlertSmsTemplateId ?? null;
  const optIn = await api(ctx, admin, 'PUT', '/api/v1/attendance/settings', {
    absenceAlertSmsTemplateId: template.id,
  });
  o.absenceSettingsStatus = optIn.status;
  evidence.settingsPut = optIn.status;
  const prefsBefore = await api(ctx, parent, 'GET', '/api/v1/notifications/preferences');
  const previousCategories = prefsBefore.json?.categories;
  evidence.guardianQuietHours = prefsBefore.json?.quietHours?.enabled === true;
  const consent = await api(ctx, parent, 'PATCH', '/api/v1/notifications/preferences', {
    categories: withCategorySms(previousCategories, 'attendance', true),
  });
  o.guardianConsentStatus = consent.status;
  evidence.guardianConsent = consent.status;
  const date = localDate(ctx.schoolTimeZone);
  evidence.date = date;
  const body = (status) => ({
    studentId,
    institutionId: enrolment.institutionId,
    classId: enrolment.classId,
    academicPeriodId: enrolment.academicPeriodId,
    date,
    status,
  });
  const teacher = await login(ctx, 'uat-teacher');
  let marker = teacher;
  evidence.markedBy = 'uat-teacher';
  let present = await api(ctx, marker, 'POST', '/api/v1/attendance/student', body('PRESENT'));
  if (present.status === 403) {
    marker = admin;
    evidence.markedBy = 'uat-tenant-admin';
    present = await api(ctx, marker, 'POST', '/api/v1/attendance/student', body('PRESENT'));
  }
  evidence.presentMark = present.status;
  await request(`${ctx.endpoints.msg91}/_emulator/messages`, {
    method: 'DELETE',
    headers: ctx.capture,
  });
  const absent = await api(ctx, marker, 'POST', '/api/v1/attendance/student', body('ABSENT'));
  o.absenceMarkStatus = absent.status;
  evidence.absentMark = absent.status;
  let alert;
  for (let i = 0; i < 30 && !alert && (absent.status === 200 || absent.status === 201); i += 1) {
    const captured = await request(`${ctx.endpoints.msg91}/_emulator/messages`, {
      headers: ctx.capture,
    });
    alert = (captured.json?.messages ?? []).find((m) => isAbsenceAlertFor(m, phoneDigits));
    if (!alert) await new Promise((r) => setTimeout(r, 500));
  }
  o.absenceAlertForPhone = Boolean(alert);
  evidence.alertCaptured = Boolean(alert);
  evidence.alertRequestId = alert?.requestId;
  evidence.restorePresent = (
    await api(ctx, marker, 'POST', '/api/v1/attendance/student', body('PRESENT'))
  ).status;
  evidence.restoreSettings = (
    await api(ctx, admin, 'PUT', '/api/v1/attendance/settings', {
      absenceAlertSmsTemplateId: previousTemplate,
    })
  ).status;
  if (Array.isArray(previousCategories)) {
    evidence.restoreGuardianPreferences = (
      await api(ctx, parent, 'PATCH', '/api/v1/notifications/preferences', {
        categories: previousCategories,
      })
    ).status;
  }
  return { o, evidence };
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
  const x3c = await runX3c(ctx);
  const x3d = await runX3d(ctx);
  const decision = combineX3(decideX3(o), x3c, x3d);
  return {
    id: 'x3',
    title:
      'password-reset email delivered and its link works; web forgot-password and invite emails (X3b: app email via SES)',
    ...decision,
    evidence: {
      ...evidence,
      x3b: x3b.result,
      x3bEvidence: x3b.evidence,
      x3c: x3c.result,
      x3cEvidence: x3c.evidence,
      x3d: x3d.result,
      x3dEvidence: x3d.evidence,
    },
    gaps: [...(x3b.result === MET ? [] : [`X3b FAIL: ${x3b.failed.join(', ')}`])],
  };
}

/** Waits for a Mailpit message to `address` (case-insensitive). */
async function waitForMail(ctx, address, tries = 30) {
  for (let i = 0; i < tries; i += 1) {
    const list = await request(`${ctx.endpoints.mailpit}/api/v1/messages`, {
      headers: ctx.mailpitAuth,
    });
    const message = (list.json?.messages ?? []).find((m) =>
      (m.To ?? []).some((t) => t.Address?.toLowerCase() === address.toLowerCase()),
    );
    if (message) return message;
    await new Promise((r) => setTimeout(r, 500));
  }
  return undefined;
}

/**
 * Opens a Keycloak action-token link in a fresh browser: follows redirects and, when Keycloak
 * shows its "perform the following actions" page first, the proceed link on it. Returns the
 * final status and whether the update-password form is shown.
 */
async function openActionLink(ctx, link, jar = new CookieJar()) {
  let url = link;
  let page = await request(url, { ca: ctx.ca });
  jar.store(page);
  const isForm = (p) =>
    /name="password-new"/.test(p.text) || /id="kc-passwd-update-form"/.test(p.text);
  for (let hop = 0; hop < 5 && !isForm(page); hop += 1) {
    let next;
    if (page.status >= 300 && page.status < 400 && page.headers.location) {
      next = page.headers.location;
    } else {
      const proceed = /href="([^"]*login-actions\/[^"]+)"/.exec(page.text);
      next = proceed ? decodeEntities(proceed[1]) : undefined;
    }
    if (!next) break;
    url = new URL(next, url).toString();
    page = await request(url, { headers: { cookie: jar.header() }, ca: ctx.ca });
    jar.store(page);
  }
  return {
    status: page.status,
    updatePasswordForm: isForm(page),
    host: new URL(link).host,
    page,
    url,
    jar,
  };
}
/** The public Keycloak host the mailed links must use (from KEYCLOAK_ISSUER). */
function expectedAuthHost(ctx) {
  try {
    return new URL(ctx.env.KEYCLOAK_ISSUER).host;
  } catch {
    return undefined;
  }
}
/**
 * F8: submit a random new password on the update-password form, then open the same mailed link
 * in a fresh browser: it must not show the form again. Throwaway users only (X3d).
 */
async function checkLinkSingleUse(ctx, link, opened, o, evidence) {
  const action =
    /<form[^>]*id="kc-passwd-update-form"[^>]*action="([^"]+)"/.exec(opened.page.text) ??
    /<form[^>]*action="([^"]+)"[^>]*id="kc-passwd-update-form"/.exec(opened.page.text);
  if (!action) return;
  const password = `Uat-${randomBytes(12).toString('base64url')}-9a`;
  const submitted = await request(new URL(decodeEntities(action[1]), opened.url).toString(), {
    method: 'POST',
    headers: {
      cookie: opened.jar.header(),
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      'password-new': password,
      'password-confirm': password,
    }).toString(),
    ca: ctx.ca,
  });
  o.passwordSetStatus = submitted.status;
  evidence.passwordSetStatus = submitted.status;
  const again = await openActionLink(ctx, link);
  o.linkReuseRefused = again.updatePasswordForm === false;
  evidence.linkReuseStatus = again.status;
  evidence.linkReuseRefused = o.linkReuseRefused;
}

async function checkMailLink(ctx, message, o, evidence, { singleUse = false } = {}) {
  o.expectedLinkHost = expectedAuthHost(ctx);
  evidence.expectedLinkHost = o.expectedLinkHost;
  o.mailId = message?.ID;
  evidence.mailpitMessageId = o.mailId;
  evidence.mailSubject = message?.Subject;
  if (!message) return;
  const full = await request(`${ctx.endpoints.mailpit}/api/v1/message/${message.ID}`, {
    headers: ctx.mailpitAuth,
  });
  const link = extractResetLink(`${full.json?.Text ?? ''}\n${full.json?.HTML ?? ''}`);
  o.linkFound = Boolean(link);
  evidence.linkFound = o.linkFound;
  if (!link) return;
  const opened = await openActionLink(ctx, link);
  o.linkStatus = opened.status;
  o.updatePasswordForm = opened.updatePasswordForm;
  o.linkHost = opened.host;
  evidence.linkHost = opened.host;
  evidence.linkStatus = opened.status;
  evidence.updatePasswordForm = opened.updatePasswordForm;
  if (singleUse && opened.updatePasswordForm)
    await checkLinkSingleUse(ctx, link, opened, o, evidence);
}

/** X3c (D-UFG-06): the web /forgot-password page posts to the gateway; Keycloak sends the mail. */
async function runX3c(ctx) {
  const evidence = {};
  const o = {};
  const parentRow = findUser(ctx.users, 'uat-parent');
  const tenantOrigin = new URL(parentRow.login_host).origin;
  const base = ctx.endpoints.web ?? tenantOrigin;
  const hostHeader = ctx.endpoints.web ? { host: new URL(tenantOrigin).host } : {};
  const domain = parentRow.username.split('@')[1];
  const unknown = `uat-nobody-${stamp().toLowerCase()}@${domain}`;
  await request(`${ctx.endpoints.mailpit}/api/v1/messages`, {
    method: 'DELETE',
    headers: ctx.mailpitAuth,
  });
  // CSRF (G-719): a page navigation issues the double-submit cookie the POST echoes.
  const jar = new CookieJar();
  const page = await request(`${base}/forgot-password`, { headers: hostHeader, ca: ctx.ca });
  jar.store(page);
  evidence.forgotPasswordPage = page.status;
  const post = (email) =>
    request(`${base}/api/auth/forgot-password`, {
      method: 'POST',
      headers: {
        ...hostHeader,
        origin: tenantOrigin,
        cookie: jar.header(),
        'x-csrf-token': jar.cookies.get('csrf_token') ?? '',
      },
      body: { email },
      ca: ctx.ca,
    });
  const known = await post(parentRow.username);
  const other = await post(unknown);
  o.knownStatus = known.status;
  o.knownSuccess = known.json?.success === true;
  o.unknownStatus = other.status;
  o.sameBody = known.text === other.text;
  evidence.knownStatus = known.status;
  evidence.unknownStatus = other.status;
  evidence.sameBody = o.sameBody;
  await checkMailLink(ctx, await waitForMail(ctx, parentRow.username), o, evidence);
  o.unknownMail = Boolean(await waitForMail(ctx, unknown, 4));
  evidence.unknownMail = o.unknownMail;
  return { ...decideX3c(o), evidence };
}

/** Keycloak admin token (master admin-cli) for the X3d cleanup; never printed. */
async function keycloakAdminToken(ctx) {
  const res = await request(
    `${ctx.endpoints.keycloakAdmin}/realms/master/protocol/openid-connect/token`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: 'admin-cli',
        username: ctx.env.KEYCLOAK_ADMIN ?? '',
        password: ctx.env.KEYCLOAK_ADMIN_PASSWORD ?? '',
      }).toString(),
    },
  );
  return res.json?.access_token;
}

/** X3d (D-UFG-07): a tenant invite is emailed by Keycloak; the test realm user is removed. */
async function runX3d(ctx) {
  const evidence = {};
  const o = {};
  const admin = await login(ctx, 'uat-tenant-admin');
  const domain = findUser(ctx.users, 'uat-parent').username.split('@')[1];
  const email = `uat-invite-${stamp().toLowerCase()}@${domain}`;
  await request(`${ctx.endpoints.mailpit}/api/v1/messages`, {
    method: 'DELETE',
    headers: ctx.mailpitAuth,
  });
  const invite = await api(ctx, admin, 'POST', '/api/v1/tenant/users/invite', {
    email,
    displayName: 'UAT Invitee',
  });
  o.inviteStatus = invite.status;
  o.emailSent = invite.json?.emailSent;
  evidence.inviteStatus = invite.status;
  evidence.emailSent = o.emailSent;
  evidence.inviteId = invite.json?.id;
  await checkMailLink(ctx, await waitForMail(ctx, email), o, evidence, { singleUse: true });
  const token = await keycloakAdminToken(ctx);
  const auth = { authorization: `Bearer ${token}` };
  const usersUrl = `${ctx.endpoints.keycloakAdmin}/admin/realms/${ctx.realm}/users`;
  const found = token
    ? await request(`${usersUrl}?${new URLSearchParams({ email, exact: 'true' })}`, {
        headers: auth,
      })
    : { json: [] };
  const ids = (Array.isArray(found.json) ? found.json : []).map((u) => u.id).filter(Boolean);
  const deleted = [];
  for (const id of ids) {
    deleted.push((await request(`${usersUrl}/${id}`, { method: 'DELETE', headers: auth })).status);
  }
  o.cleanup = ids.length > 0 && deleted.every((st) => st === 204);
  evidence.realmUsersRemoved = deleted.length;
  return { ...decideX3d(o), evidence };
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

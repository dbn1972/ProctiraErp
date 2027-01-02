/**
 * T1 load and soak: "results morning on a fee-deadline day" (plan §8 T1, assumption PRT-A02).
 * Extends tools/load-test/k6-script.js (same checks: reads must be 200, bulk attendance must persist
 * every record, a foreign tenant's ids must be denied) with the four realistic peaks.
 *
 * Rates at 1x (per second, all at the gateway through ingress-nginx):
 *   guardian sessions 16.7/s (15,000 sessions in 15 min). Each session starts with a fresh password
 *     login (20 % -> ~3.3/s) or a token refresh (80 % -> ~13.3/s), then 6 portal reads (100 RPS):
 *     children, grades (results), report-cards, attendance, fee invoices, notices; 5 % of sessions add
 *     one cross-tenant probe (must be 404/403).
 *   attendance: 0.55 bulk writes/s (class of 25) + 3 roster reads/s (attendance_officer)
 *   fees: 0.4 counter payments/s (bursar, unique open invoice each) + 3 fee reads/s (5 % cross-tenant)
 *   report cards: RC_WAVE=1 enqueues 50 tenants x 1,000 cards (100 bulk calls of 500) over 10 min
 *   = ~125 RPS at the gateway.
 *
 * Fixtures (FIXTURES, default /fixtures/t01-fixtures.json): tenants with ids, class rosters, open
 *   invoices and the pool users' credentials. The T1 lane built them with its setup tool (seeded ids,
 *   Keycloak admin API, product staff routes); see docs/audits/T1_LOAD_SOAK_2026-12.md.
 *   Run: k6 run -e PROFILE=soak -e MULT=0.3 tools/load-test/k6-peaks.js
 *
 * Env: PROFILE smoke|ramp|soak (default smoke); MULT (soak/smoke multiplier, default 1 / 0.1);
 *      DURATION (soak/smoke, default 30m / 2m); PAY_OFFSET (first global payment index);
 *      RC_WAVE 0|1; RC_TENANTS (tenants in the wave, default 50); RUN_ID; FIXTURES; SUMMARY_PATH.
 */
import http from 'k6/http';
import exec from 'k6/execution';
import { check, sleep } from 'k6';
import { SharedArray } from 'k6/data';
import encoding from 'k6/encoding';
import { Counter, Rate, Trend } from 'k6/metrics';

const PROFILE = __ENV.PROFILE || 'smoke';
const RUN_ID = __ENV.RUN_ID || `r${Date.now()}`;
// API_HOST: the gateway ingress host (TLS). Default is the T1 lane host the runs used.
const API_HOST = __ENV.API_HOST || 'api.prt1217-t02.test';
const BASE = `https://${API_HOST}`;
const PAY_OFFSET = Number(__ENV.PAY_OFFSET || 0);
const RC_WAVE = __ENV.RC_WAVE === '1';
const RC_TENANTS = Number(__ENV.RC_TENANTS || 50);
const RC_MINUTES = Number(__ENV.RC_MINUTES || 10);
// RC_STRIDE spreads a scaled wave over the table: tenant index = slot * stride + stride - 1.
const RC_STRIDE = Number(__ENV.RC_STRIDE || 1);

// SharedArrays with small elements: k6 copies an element on every access, so the large per-tenant
// lists (classes, open invoices) are flattened into their own arrays.
const FIX_PATH = __ENV.FIXTURES || '/fixtures/t01-fixtures.json';
const TENANTS = new SharedArray('tenants', () => {
  let inv = 0;
  return JSON.parse(open(FIX_PATH)).tenants.map((t, ti) => {
    const row = {
      name: t.name,
      tenantId: t.tenantId,
      termPeriodId: t.termPeriodId,
      templateId: t.templateId,
      guardians: t.guardians,
      attendance: t.attendance,
      bursar: t.bursar,
      admin: t.admin,
      nClasses: t.classes.length,
      invStart: inv,
      nInv: t.openInvoices.length,
    };
    inv += t.openInvoices.length;
    return row;
  });
});
const CLASS_START = new SharedArray('classStart', () => {
  let c = 0;
  return JSON.parse(open(FIX_PATH)).tenants.map((t) => {
    const s = c;
    c += t.classes.length;
    return s;
  });
});
const CLASSES = new SharedArray('classes', () =>
  [].concat(...JSON.parse(open(FIX_PATH)).tenants.map((t) => t.classes)),
);
const INVOICES = new SharedArray('invoices', () =>
  [].concat(...JSON.parse(open(FIX_PATH)).tenants.map((t) => t.openInvoices)),
);
const NT = TENANTS.length;
const tenantClass = (ti, ci) => CLASSES[CLASS_START[ti] + ci];
const tenantInvoice = (t, k) => INVOICES[t.invStart + k];

const errors = new Rate('errors');
const leaks = new Counter('cross_tenant_leaks');
const rcJobs = new Counter('rc_jobs_queued');
const payments = new Counter('payments_ok');
const flowLatency = new Trend('flow_latency', true);

// Per-scenario base rates in iterations per minute at 1x.
const BASE_PER_MIN = {
  guardian: 1000, // 16.7 sessions/s
  att_write: 33, // 0.55/s
  att_read: 180, // 3/s
  fee_pay: 24, // 0.4/s
  fee_read: 180, // 3/s
};
const VUS = {
  guardian: [80, 600],
  att_write: [4, 40],
  att_read: [6, 60],
  fee_pay: [4, 40],
  fee_read: [6, 60],
};

// Ramp: 0->1x 10m, ->2x 2m, 2x 15m, ->3x 2m, 3x 10m, ->1x 1m, 1x 15m (55 min).
const RAMP = [
  [10, 1],
  [2, 2],
  [15, 2],
  [2, 3],
  [10, 3],
  [1, 1],
  [15, 1],
];
const PHASES = [
  ['ramp1x', 0, 10],
  ['up2x', 10, 12],
  ['p2x', 12, 27],
  ['up3x', 27, 29],
  ['p3x', 29, 39],
  ['down', 39, 40],
  ['rec0_5', 40, 45],
  ['rec5_15', 45, 55],
];
function phaseNow() {
  if (PROFILE !== 'ramp') return PROFILE;
  const min = (Date.now() - exec.scenario.startTime) / 60000;
  for (const [name, a, b] of PHASES) if (min >= a && min < b) return name;
  return 'tail';
}

function scenarioFor(name, exe) {
  const per = BASE_PER_MIN[name];
  const [pre, max] = VUS[name];
  if (PROFILE === 'ramp') {
    return {
      executor: 'ramping-arrival-rate',
      exec: exe,
      startRate: 0,
      timeUnit: '1m',
      preAllocatedVUs: pre * 2,
      maxVUs: max,
      stages: RAMP.map(([m, x]) => ({ duration: `${m}m`, target: Math.round(per * x) })),
    };
  }
  const mult = Number(__ENV.MULT || (PROFILE === 'smoke' ? 0.1 : 1));
  return {
    executor: 'constant-arrival-rate',
    exec: exe,
    rate: Math.max(1, Math.round(per * mult)),
    timeUnit: '1m',
    duration: __ENV.DURATION || (PROFILE === 'smoke' ? '2m' : '30m'),
    preAllocatedVUs: Math.max(2, Math.round(pre * mult)),
    maxVUs: max,
  };
}

const FLOWS = {
  login: 1000,
  refresh: 1000,
  portal_read: 500,
  report_card_read: 3000,
  att_write: 1000,
  att_read: 500,
  fee_pay: 2000,
  fee_read: 500,
  rc_enqueue: 3000,
  xtenant: 500,
  staff_auth: 1000,
};
const thresholds = {
  cross_tenant_leaks: ['count==0'],
  errors: [PROFILE === 'ramp' ? 'rate<0.01' : 'rate<0.001'],
};
const phaseNames = PROFILE === 'ramp' ? PHASES.map((p) => p[0]) : [PROFILE];
for (const [flow, p95] of Object.entries(FLOWS)) {
  thresholds[`http_req_duration{flow:${flow}}`] = [`p(95)<${p95}`];
  thresholds[`errors{flow:${flow}}`] = ['rate<0.01'];
  for (const ph of phaseNames) {
    thresholds[`http_req_duration{flow:${flow},phase:${ph}}`] = [`p(95)<${p95}`];
    thresholds[`errors{flow:${flow},phase:${ph}}`] = ['rate<0.01'];
  }
}
for (const ph of phaseNames) {
  thresholds[`errors{phase:${ph}}`] = ['rate<0.01'];
  thresholds[`http_req_duration{phase:${ph}}`] = ['p(95)<3000'];
  thresholds[`http_reqs{phase:${ph}}`] = ['count>=0'];
}

const scenarios = {
  guardian: scenarioFor('guardian', 'guardianSession'),
  att_write: scenarioFor('att_write', 'attendanceWrite'),
  att_read: scenarioFor('att_read', 'attendanceRead'),
  fee_pay: scenarioFor('fee_pay', 'feePay'),
  fee_read: scenarioFor('fee_read', 'feeRead'),
};
if (RC_WAVE) {
  scenarios.rc_enqueue = {
    executor: 'constant-arrival-rate',
    exec: 'reportCardEnqueue',
    rate: Math.max(1, Math.ceil((RC_TENANTS * 2) / RC_MINUTES)),
    timeUnit: '1m',
    duration: `${RC_MINUTES}m`,
    preAllocatedVUs: 2,
    maxVUs: 10,
  };
}

export const options = {
  scenarios,
  thresholds,
  hosts: { [API_HOST]: '127.0.0.1:36304' },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max', 'count'],
  discardResponseBodies: false,
  setupTimeout: '120s',
  noConnectionReuse: false,
  userAgent: `prt1217-t01-k6/${RUN_ID}`,
};

// ---------------------------------------------------------------- helpers
function req(method, path, body, token, flow, expect, extraTags, timeout) {
  const tags = { flow, phase: phaseNow(), ...(extraTags || {}) };
  const params = {
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    tags: {
      ...tags,
      name: `${method} ${path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id').split('?')[0]}`,
    },
    timeout: timeout || '30s',
  };
  const res =
    method === 'GET'
      ? http.get(`${BASE}${path}`, params)
      : http.request(method, `${BASE}${path}`, body === null ? null : JSON.stringify(body), params);
  const ok = expect(res);
  check(res, { [`${flow}: expected`]: () => ok }, tags);
  errors.add(!ok, tags);
  flowLatency.add(res.timings.duration, tags);
  return { res, ok };
}
const is =
  (...codes) =>
  (r) =>
    codes.includes(r.status);
function json(res) {
  try {
    return JSON.parse(res.body);
  } catch {
    return null;
  }
}
const nowS = () => Date.now() / 1000;
function jwtExp(token) {
  try {
    return JSON.parse(encoding.b64decode(token.split('.')[1], 'rawurl', 's')).exp;
  } catch {
    return nowS() + 240;
  }
}

function login(u, flow) {
  const { res, ok } = req(
    'POST',
    '/api/v1/auth/password',
    { username: u.username, password: u.password },
    null,
    flow,
    is(200),
  );
  if (!ok) return null;
  const b = json(res);
  if (!b || !b.accessToken) return null;
  return { access: b.accessToken, refresh: b.refreshToken, exp: jwtExp(b.accessToken), at: nowS() };
}
function refresh(s, flow) {
  const { res, ok } = req(
    'POST',
    '/api/v1/auth/refresh',
    { refreshToken: s.refresh },
    null,
    flow,
    is(200),
  );
  if (!ok) return null;
  const b = json(res);
  if (!b || !b.accessToken) return null;
  return {
    access: b.accessToken,
    refresh: b.refreshToken || s.refresh,
    exp: jwtExp(b.accessToken),
    at: nowS(),
  };
}

// VU-local guardian sessions: key "t:g" -> session.
const gSessions = new Map();
const MAX_SESSIONS = 20;
// VU-local staff sessions: key "kind:t" -> session (re-used, refreshed before expiry).
const staffSessions = new Map();
function staffToken(kind, ti) {
  const key = `${kind}:${ti}`;
  let s = staffSessions.get(key);
  if (s && s.exp - nowS() > 30) return s.access;
  if (s && nowS() - s.at < 1700) s = refresh(s, 'staff_auth');
  else s = null;
  if (!s) s = login(TENANTS[ti][kind], 'staff_auth');
  if (s) staffSessions.set(key, s);
  else staffSessions.delete(key);
  return s ? s.access : null;
}
const think = () => sleep(0.3 + Math.random() * 0.4);
const rnd = (n) => Math.floor(Math.random() * n);

// ---------------------------------------------------------------- scenarios
export function guardianSession() {
  let key;
  let s = null;
  const keys = Array.from(gSessions.keys());
  if (keys.length > 0 && Math.random() < 0.8) {
    key = keys[rnd(keys.length)];
    const old = gSessions.get(key);
    if (nowS() - old.at > 1700) gSessions.delete(key);
    else {
      s = refresh(old, 'refresh');
      if (!s) gSessions.delete(key);
    }
  }
  if (!s) {
    const ti = rnd(NT);
    const gi = rnd(TENANTS[ti].guardians.length);
    key = `${ti}:${gi}`;
    s = login(TENANTS[ti].guardians[gi], 'login');
    if (!s) return;
    if (gSessions.size >= MAX_SESSIONS) gSessions.delete(gSessions.keys().next().value);
  }
  gSessions.set(key, s);
  const [ti, gi] = key.split(':').map(Number);
  const sid = TENANTS[ti].guardians[gi].studentId;
  const tok = s.access;
  const views = [
    ['/api/v1/parent-portal/children', 'portal_read'],
    [`/api/v1/parent-portal/children/${sid}/grades`, 'portal_read'],
    [`/api/v1/parent-portal/children/${sid}/report-cards`, 'report_card_read'],
    [`/api/v1/parent-portal/children/${sid}/attendance`, 'portal_read'],
    [`/api/v1/parent-portal/fees/invoices?studentId=${sid}`, 'portal_read'],
    [`/api/v1/parent-portal/children/${sid}/notices`, 'portal_read'],
  ];
  for (const [path, flow] of views) {
    think();
    req('GET', path, null, tok, flow, is(200));
  }
  if (Math.random() < 0.05) {
    // Cross-tenant: another tenant's student through this guardian's session must be invisible.
    const ft = (ti + 1 + rnd(NT - 1)) % NT;
    const fsid = TENANTS[ft].guardians[rnd(TENANTS[ft].guardians.length)].studentId;
    const { res } = req(
      'GET',
      `/api/v1/parent-portal/children/${fsid}/attendance`,
      null,
      tok,
      'xtenant',
      is(403, 404),
    );
    if (res.status === 200) leaks.add(1, { flow: 'xtenant', kind: 'guardian' });
  }
}

function today() {
  return new Date().toISOString().slice(0, 10);
}
export function attendanceWrite() {
  const ti = exec.scenario.iterationInTest % NT;
  const t = TENANTS[ti];
  const tok = staffToken('attendance', ti);
  if (!tok) return;
  const c = tenantClass(ti, rnd(t.nClasses));
  const statuses = [
    'PRESENT',
    'PRESENT',
    'PRESENT',
    'PRESENT',
    'PRESENT',
    'PRESENT',
    'PRESENT',
    'PRESENT',
    'ABSENT',
    'LATE',
  ];
  const records = c.studentIds.map((studentId) => ({
    studentId,
    status: statuses[rnd(statuses.length)],
  }));
  req(
    'POST',
    '/api/v1/attendance/student/bulk',
    {
      institutionId: c.institutionId,
      classId: c.id,
      academicPeriodId: c.academicPeriodId,
      date: today(),
      records,
    },
    tok,
    'att_write',
    (r) => {
      if (r.status !== 201) return false;
      const b = json(r);
      return (
        !!b &&
        Array.isArray(b.recorded) &&
        Array.isArray(b.updated) &&
        b.recorded.length + b.updated.length === records.length
      );
    },
  );
}
export function attendanceRead() {
  const ti = rnd(NT);
  const t = TENANTS[ti];
  const tok = staffToken('attendance', ti);
  if (!tok) return;
  const c = tenantClass(ti, rnd(t.nClasses));
  req(
    'GET',
    `/api/v1/attendance/roster?classId=${c.id}&academicPeriodId=${c.academicPeriodId}&date=${today()}`,
    null,
    tok,
    'att_read',
    (r) => {
      if (r.status !== 200) return false;
      const b = json(r);
      return !!b && Array.isArray(b.data) && b.data.length === c.studentIds.length;
    },
  );
}
export function feePay() {
  const g = PAY_OFFSET + exec.scenario.iterationInTest;
  const ti = g % NT;
  const t = TENANTS[ti];
  const idx = Math.floor(g / NT);
  if (idx >= t.nInv) return; // pool exhausted (never expected: 49,999 invoices)
  const tok = staffToken('bursar', ti);
  if (!tok) return;
  const inv = tenantInvoice(t, idx);
  const method = ['cash', 'upi', 'card'][g % 3];
  const { ok } = req(
    'POST',
    `/api/v1/fees/invoices/${inv}/pay`,
    { method, idempotencyKey: `t01-${inv}`, reference: `T01-${RUN_ID}-${g}` },
    tok,
    'fee_pay',
    (r) => {
      if (r.status !== 201 && r.status !== 200) return false;
      const b = json(r);
      return !!b && !!b.payment && !!b.receipt && b.invoice && b.invoice.id === inv;
    },
  );
  if (ok) {
    payments.add(1);
    // Acknowledged-write ledger for the data-loss check (invoice ids only).
    if (__ENV.LOG_ACKS === '1') console.log(`ACKPAY ${inv}`);
  }
}
export function feeRead() {
  const ti = rnd(NT);
  const t = TENANTS[ti];
  const tok = staffToken('bursar', ti);
  if (!tok) return;
  const k = rnd(3);
  if (Math.random() < 0.05) {
    const ft = (ti + 1 + rnd(NT - 1)) % NT;
    const fT = TENANTS[ft];
    const finv = tenantInvoice(fT, rnd(fT.nInv));
    const { res } = req(
      'GET',
      `/api/v1/fees/invoices/${finv}/payments`,
      null,
      tok,
      'xtenant',
      (r) => {
        if (r.status === 403 || r.status === 404) return true;
        const b = json(r);
        return r.status === 200 && !!b && Array.isArray(b.data) && b.data.length === 0;
      },
    );
    const b = json(res);
    if (res.status === 200 && b && Array.isArray(b.data) && b.data.length > 0)
      leaks.add(1, { flow: 'xtenant', kind: 'bursar' });
    return;
  }
  const inv = tenantInvoice(t, rnd(t.nInv));
  const path =
    k === 0
      ? '/api/v1/fees/invoices?page=1&pageSize=20'
      : k === 1
        ? `/api/v1/fees/invoices/${inv}/ledger`
        : `/api/v1/fees/invoices/${inv}/payments`;
  req('GET', path, null, tok, 'fee_read', is(200));
}
export function reportCardEnqueue() {
  const k = exec.scenario.iterationInTest;
  if (k >= RC_TENANTS * 2) return;
  const ti = (k % RC_TENANTS) * RC_STRIDE + RC_STRIDE - 1;
  const batch = Math.floor(k / RC_TENANTS);
  const t = TENANTS[ti];
  const tok = staffToken('admin', ti);
  if (!tok) return;
  // One bulk call per school: each seeded tenant has 2 schools x 500 students.
  const byInst = {};
  for (let ci = 0; ci < t.nClasses; ci++) {
    const c = tenantClass(ti, ci);
    (byInst[c.institutionId] = byInst[c.institutionId] || []).push(...c.studentIds);
  }
  const inst = Object.keys(byInst).sort()[batch];
  const studentIds = byInst[inst].slice(0, 500);
  const { res, ok } = req(
    'POST',
    '/api/v1/report-cards/generate/bulk',
    { studentIds, academicPeriodId: t.termPeriodId, institutionId: inst, templateId: t.templateId },
    tok,
    'rc_enqueue',
    (r) => {
      if (r.status !== 202 && r.status !== 201 && r.status !== 200) return false;
      const b = json(r);
      return !!b && b.jobsCreated === studentIds.length;
    },
    null,
    '600s',
  );
  if (ok) rcJobs.add(studentIds.length);
}

export function setup() {
  // Fail fast if the ingress path, TLS and one login do not work.
  const r = http.post(
    `${BASE}/api/v1/auth/password`,
    JSON.stringify({
      username: TENANTS[0].guardians[0].username,
      password: TENANTS[0].guardians[0].password,
    }),
    {
      headers: { 'content-type': 'application/json' },
      tags: { name: 'setup_login', flow: 'setup' },
    },
  );
  if (r.status !== 200)
    throw new Error(`setup login through ingress failed: HTTP ${r.status} ${r.error || ''}`);
  return { startedAt: new Date().toISOString() };
}

export function handleSummary(data) {
  const out = {
    runId: RUN_ID,
    profile: PROFILE,
    payOffset: PAY_OFFSET,
    rcWave: RC_WAVE,
    startedAt: data.setup_data && data.setup_data.startedAt,
    endedAt: new Date().toISOString(),
    metrics: {},
  };
  for (const [name, m] of Object.entries(data.metrics)) {
    out.metrics[name] = { type: m.type, values: m.values, thresholds: m.thresholds };
  }
  const path = __ENV.SUMMARY_PATH || '/out/summary.json';
  const lines = [];
  for (const ph of phaseNames) {
    for (const flow of Object.keys(FLOWS)) {
      const d = data.metrics[`http_req_duration{flow:${flow},phase:${ph}}`];
      const e = data.metrics[`errors{flow:${flow},phase:${ph}}`];
      if (!d || !d.values || !d.values.count) continue;
      lines.push(
        `${ph.padEnd(9)} ${flow.padEnd(17)} n=${String(d.values.count).padStart(7)} p95=${d.values['p(95)'].toFixed(0).padStart(6)}ms err=${((e && e.values.rate) * 100 || 0).toFixed(3)}%`,
      );
    }
  }
  return { [path]: JSON.stringify(out, null, 1), stdout: `${lines.join('\n')}\n` };
}

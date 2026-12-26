/**
 * PR A T1.12 — pure helpers of the X1-X4 provider runner.
 *
 *   node --test tools/scripts/uatenv/uatenv-x-providers.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ABSENCE_ALERT_MARKER,
  combineX3,
  decideX1,
  decideX2,
  decideX3,
  decideX3c,
  decideX3d,
  decideX4,
  extractForgotPasswordHref,
  extractFormAction,
  extractResetLink,
  FAIL,
  findUser,
  isAbsenceAlertFor,
  localDate,
  withCategorySms,
  maskPhone,
  MET,
  parseArgs,
  parseEnvFile,
  parseUsersTsv,
  renderMarkdown,
  TARGETS,
  UAT_PARENT_PHONE_DEFAULT,
  X2_DECISIONS,
} from './uatenv-x-providers.mjs';

test('parseArgs: items, targets, endpoint overrides, required --out', () => {
  const all = parseArgs(['all', '--target', 'scratch', '--out', '/tmp/x']);
  assert.deepEqual(all.items, ['x1', 'x2', 'x3', 'x4']);
  assert.equal(all.endpoints.gateway, TARGETS.scratch.gateway);
  const one = parseArgs(['x3', '--out', '/tmp/y', '--mailpit', 'http://127.0.0.1:1/']);
  assert.deepEqual(one.items, ['x3']);
  assert.equal(one.target, 'uat');
  assert.equal(one.endpoints.mailpit, 'http://127.0.0.1:1');
  assert.equal(one.endpoints.gateway, 'http://127.0.0.1:29030');
  assert.throws(() => parseArgs(['x9', '--out', '/tmp']), /usage/);
  assert.throws(() => parseArgs(['x1']), /--out/);
  assert.throws(() => parseArgs(['x1', '--out', '/t', '--target', 'prod']), /uat or scratch/);
  assert.throws(() => parseArgs(['x1', '--out', '/t', '--gateway', 'file:///etc']), /http/);
  assert.throws(() => parseArgs(['x1', '--out', '/t', '--bogus', 'v']), /unknown flag/);
});

test('UAT and scratch endpoints stay on loopback and in their port ranges', () => {
  for (const url of Object.values(TARGETS.scratch)) {
    const u = new URL(url);
    assert.equal(u.hostname, '127.0.0.1');
    assert.ok(Number(u.port) >= 36000 && Number(u.port) <= 36199, url);
  }
  for (const url of Object.values(TARGETS.uat)) {
    const u = new URL(url);
    assert.ok(u.hostname === '127.0.0.1' || u.hostname.endsWith('.localhost'), url);
    assert.ok(Number(u.port) >= 29000 && Number(u.port) <= 29099, url);
  }
});

test('env and users files parse without evaluation', () => {
  // Assembled at runtime so the source holds no PEM-shaped literal (secret scan).
  const FAKE_PEM_HEADER = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
  const env = parseEnvFile(
    `# c\nA=1\nB=x=y\n\nFCM_PRIVATE_KEY=${FAKE_PEM_HEADER}\\nabc\\n\nbad line\n`,
  );
  assert.deepEqual(env, {
    A: '1',
    B: 'x=y',
    FCM_PRIVATE_KEY: `${FAKE_PEM_HEADER}\\nabc\\n`,
  });
  const rows = parseUsersTsv(
    'username\trole\ttenant_slug\tlogin_host\tpassword\nuat-parent@proctira-uat.test\tguardian\ts\th\tpw1\n',
  );
  assert.equal(findUser(rows, 'uat-parent').password, 'pw1');
  assert.throws(
    () => findUser(rows, 'uat-bursar'),
    (e) => /uat-bursar missing/.test(e.message) && !e.message.includes('pw1'),
  );
});

test('Keycloak page and mail parsing', () => {
  const login =
    '<a tabindex="5" href="/realms/proctira/login-actions/reset-credentials?client_id=proctira-gateway&amp;tab_id=AbC">Forgot Password?</a>';
  assert.equal(
    extractForgotPasswordHref(login),
    '/realms/proctira/login-actions/reset-credentials?client_id=proctira-gateway&tab_id=AbC',
  );
  const form =
    '<form id="kc-reset-password-form" class="x" action="http://kc/realms/proctira/login-actions/reset-credentials?session_code=s&amp;execution=e&amp;client_id=c&amp;tab_id=t" method="post">';
  assert.equal(
    extractFormAction(form),
    'http://kc/realms/proctira/login-actions/reset-credentials?session_code=s&execution=e&client_id=c&tab_id=t',
  );
  const text =
    'Someone just requested to change your account credentials.\n\nhttp://auth.proctira-uat.localhost:29080/realms/proctira/login-actions/action-token?key=eyJhbGc.x.y&client_id=proctira-gateway&tab_id=t\n\nThis link will expire';
  assert.equal(
    extractResetLink(text),
    'http://auth.proctira-uat.localhost:29080/realms/proctira/login-actions/action-token?key=eyJhbGc.x.y&client_id=proctira-gateway&tab_id=t',
  );
  assert.equal(
    extractResetLink(
      '<a href="http://kc/realms/r/login-actions/action-token?key=k&amp;client_id=c">x</a>',
    ),
    'http://kc/realms/r/login-actions/action-token?key=k&client_id=c',
  );
  assert.equal(extractResetLink('no link here'), null);
});

const goodX1 = {
  orderId: 'order_A',
  paymentId: 'pay_A',
  webhookStatus: 200,
  invoiceStatus: 'paid',
  receiptNumber: 'RCP-1',
  // SR-A1: a second order for the paid invoice, captured: acknowledged, not applied.
  secondOrderId: 'order_B',
  secondWebhookStatus: 200,
  secondWebhookReason: 'unapplied_capture',
  paymentsAfterSecondCapture: 1,
  redeliveryStatus: 200,
  paymentsAfterRedelivery: 1,
  tamperedStatus: 401,
  paymentsAfterTamper: 1,
  refundHttpStatus: 201,
  providerRefundId: 'rfnd_A',
  refundCents: 50000,
  ledgerRefundedCents: 50000,
};

test('X1 is MET only when every step holds', () => {
  assert.equal(decideX1(goodX1).result, MET);
  for (const [key, bad] of [
    ['webhookStatus', 500],
    ['invoiceStatus', 'open'],
    ['paymentsAfterRedelivery', 2],
    ['tamperedStatus', 200],
    ['secondWebhookStatus', 422],
    ['secondWebhookReason', undefined],
    ['paymentsAfterSecondCapture', 2],
    ['providerRefundId', undefined],
    ['ledgerRefundedCents', 0],
  ]) {
    const r = decideX1({ ...goodX1, [key]: bad });
    assert.equal(r.result, FAIL, key);
    assert.ok(r.failed.length > 0);
  }
});

test('X2 is MET only when the notification SMS and the absence-alert SMS reach the guardian phone', () => {
  const ok = {
    notificationStatus: 'delivered',
    capturedSms: 1,
    capturedForPhone: true,
    absenceSettingsStatus: 200,
    guardianConsentStatus: 200,
    absenceMarkStatus: 201,
    absenceAlertForPhone: true,
  };
  assert.equal(decideX2(ok).result, MET);
  assert.equal(decideX2({ ...ok, absenceMarkStatus: 200 }).result, MET);
  assert.equal(decideX2({ ...ok, notificationStatus: 'failed', capturedSms: 0 }).result, FAIL);
  assert.equal(decideX2({ ...ok, capturedSms: 0 }).result, FAIL);
  // An SMS captured for another number is not the guardian's phone.
  const other = decideX2({ ...ok, capturedForPhone: false });
  assert.equal(other.result, FAIL);
  assert.deepEqual(other.failed, ['MSG91 captured the SMS for the guardian phone on file']);
  // X2 absence alert (D-UFG-04): no absence SMS, no opt-in or a refused mark is a FAIL.
  const noAlert = decideX2({ ...ok, absenceAlertForPhone: false });
  assert.equal(noAlert.result, FAIL);
  assert.deepEqual(noAlert.failed, ['absence-alert SMS captured for the guardian phone on file']);
  assert.equal(decideX2({ ...ok, absenceSettingsStatus: 403 }).result, FAIL);
  assert.equal(decideX2({ ...ok, absenceMarkStatus: 403 }).result, FAIL);
  assert.equal(decideX2({ ...ok, guardianConsentStatus: 400 }).result, FAIL);
  const before = decideX2({
    notificationStatus: 'delivered',
    capturedSms: 1,
    capturedForPhone: true,
  });
  assert.equal(before.result, FAIL, 'the pre-X2-consumer evidence alone is no longer MET');
  // D-UFG-03: the OTP item is a decision, not a gap.
  assert.equal(X2_DECISIONS.length, 1);
  assert.match(X2_DECISIONS[0], /^D-UFG-03: SMS OTP at sign-in is not required/);
  assert.match(X2_DECISIONS[0], /absence-alert SMS delivered via the emulator/);
});

test('isAbsenceAlertFor matches the marker on the guardian number only', () => {
  const digits = UAT_PARENT_PHONE_DEFAULT.replace(/\D/g, '');
  const msg = {
    kind: 'sms',
    mobile: digits,
    vars: { body: `${ABSENCE_ALERT_MARKER}: Asha was marked absent on 2026-12-12.` },
  };
  assert.equal(isAbsenceAlertFor(msg, digits), true);
  assert.equal(isAbsenceAlertFor({ ...msg, mobile: '919999999999' }, digits), false);
  assert.equal(
    isAbsenceAlertFor({ ...msg, vars: { body: 'Proctira UAT X2 note' } }, digits),
    false,
  );
  assert.equal(isAbsenceAlertFor({ ...msg, kind: 'otp' }, digits), false);
  assert.equal(isAbsenceAlertFor(undefined, digits), false);
});

test('withCategorySms turns on only the chosen category SMS and keeps other toggles', () => {
  const before = [
    {
      category: 'attendance',
      channels: { email: true, in_app: true, push: false, webhook: false, sms: false },
    },
    {
      category: 'academic',
      channels: { email: false, in_app: true, push: true, webhook: false, sms: false },
    },
  ];
  const after = withCategorySms(before, 'attendance');
  assert.deepEqual(after[0].channels, {
    email: true,
    in_app: true,
    push: false,
    webhook: false,
    sms: true,
  });
  assert.deepEqual(after[1], before[1]);
  assert.equal(before[0].channels.sms, false, 'input not mutated');
  assert.deepEqual(withCategorySms(undefined, 'attendance')[0].channels.sms, true);
});

test('localDate is the school calendar day, not the UTC day', () => {
  const at = new Date('2026-12-11T20:00:00Z'); // 01:30 on 12 Dec in India
  assert.equal(localDate('Asia/Kolkata', at), '2026-12-12');
  assert.equal(localDate('UTC', at), '2026-12-11');
});

test('X3c, X3d and the combined X3 rule', () => {
  const x3c = {
    knownStatus: 200,
    knownSuccess: true,
    unknownStatus: 200,
    sameBody: true,
    mailId: 'm1',
    linkFound: true,
    linkStatus: 200,
    updatePasswordForm: true,
    linkHost: 'auth.proctira-uat.localhost:29443',
    expectedLinkHost: 'auth.proctira-uat.localhost:29443',
    unknownMail: false,
  };
  assert.equal(decideX3c(x3c).result, MET);
  for (const [key, bad] of [
    ['knownSuccess', false],
    ['sameBody', false],
    ['unknownStatus', 400],
    ['mailId', undefined],
    ['updatePasswordForm', false],
    ['linkHost', 'keycloak:8080'],
    ['expectedLinkHost', undefined],
    ['unknownMail', true],
  ]) {
    assert.equal(decideX3c({ ...x3c, [key]: bad }).result, FAIL, key);
  }
  const x3d = {
    inviteStatus: 201,
    emailSent: true,
    mailId: 'm2',
    linkFound: true,
    linkStatus: 200,
    updatePasswordForm: true,
    linkHost: 'auth.proctira-uat.localhost:29443',
    expectedLinkHost: 'auth.proctira-uat.localhost:29443',
    passwordSetStatus: 302,
    linkReuseRefused: true,
    cleanup: true,
  };
  assert.equal(decideX3d(x3d).result, MET);
  for (const [key, bad] of [
    ['emailSent', false],
    ['mailId', undefined],
    ['linkFound', false],
    ['linkHost', '127.0.0.1:38220'],
    ['passwordSetStatus', 400],
    ['linkReuseRefused', false],
    ['linkReuseRefused', undefined],
    ['cleanup', false],
  ]) {
    assert.equal(decideX3d({ ...x3d, [key]: bad }).result, FAIL, key);
  }
  const met = { result: MET, failed: [] };
  assert.deepEqual(combineX3(met, decideX3c(x3c), decideX3d(x3d)), met);
  const c = combineX3(met, decideX3c({ ...x3c, mailId: undefined }), decideX3d(x3d));
  assert.equal(c.result, FAIL);
  assert.deepEqual(c.failed, ['X3c: Keycloak reset mail reached the SMTP sink']);
  assert.equal(combineX3({ result: FAIL, failed: ['a'] }, met, met).result, FAIL);
});

test('maskPhone keeps the country code and last 2 digits only', () => {
  assert.equal(maskPhone(UAT_PARENT_PHONE_DEFAULT), '+91********01');
  assert.equal(maskPhone('919000030001'), '+91********01');
  assert.doesNotMatch(maskPhone('+919000030001'), /9000030/);
  assert.equal(maskPhone(''), '***');
  assert.equal(maskPhone(undefined), '***');
});

test('X3 and X4 rules', () => {
  const x3 = {
    resetSubmitStatus: 200,
    mailId: 'm1',
    linkFound: true,
    linkStatus: 200,
    updatePasswordForm: true,
  };
  assert.equal(decideX3(x3).result, MET);
  assert.equal(decideX3({ ...x3, updatePasswordForm: false }).result, FAIL);
  assert.equal(decideX3({ ...x3, mailId: undefined }).result, FAIL);
  const x4 = {
    parentDeviceRegister: 201,
    deviceId: 'd1',
    notificationStatus: 'delivered',
    capturedForToken: true,
    otherUserDelete: 404,
  };
  assert.equal(decideX4(x4).result, MET);
  assert.equal(decideX4({ ...x4, notificationStatus: 'sent' }).result, FAIL);
  // UAT X4: a guardian refused (403) is a FAIL, never a pass through another role.
  const refused = decideX4({ ...x4, parentDeviceRegister: 403 });
  assert.equal(refused.result, FAIL);
  assert.deepEqual(refused.failed, ['guardian registered their own device']);
  // Another user deleting the guardian's device must be refused (404).
  const deleted = decideX4({ ...x4, otherUserDelete: 204 });
  assert.equal(deleted.result, FAIL);
  assert.deepEqual(deleted.failed, ['another user cannot delete the guardian device']);
});

test('markdown table carries results, failed checks and gaps, and escapes pipes', () => {
  const md = renderMarkdown({
    target: 'scratch',
    label: 'pre-merge, scratch stack',
    startedAt: 's',
    finishedAt: 'f',
    items: [
      { id: 'x1', title: 't1', result: MET, evidence: { invoiceId: 'i|1' }, failed: [] },
      { id: 'x2', title: 't2', result: FAIL, evidence: {}, failed: ['a'], gaps: ['g'] },
    ],
  });
  assert.match(md, /pre-merge, scratch stack/);
  assert.match(md, /\| X1 t1 \| MET \(emulated\) \| invoiceId=i\\\|1 \| - \|/);
  assert.match(md, /\| X2 t2 \| FAIL \| {2}\| a \/ g \|/);
  assert.match(md, /not certification against the real provider/);
  assert.doesNotMatch(md, /## Decisions/);
  const withDecision = renderMarkdown({
    target: 'uat',
    label: '',
    startedAt: 's',
    finishedAt: 'f',
    items: [{ id: 'x2', title: 't', result: MET, evidence: {}, failed: [], decisions: ['D-1'] }],
  });
  assert.match(withDecision, /## Decisions \(owner-delegated, confirm at E4\)\n\n- X2: D-1/);
  // A decision is not reported as a failed check or gap.
  assert.match(withDecision, /\| X2 t \| MET \(emulated\) \| {2}\| - \|/);
});

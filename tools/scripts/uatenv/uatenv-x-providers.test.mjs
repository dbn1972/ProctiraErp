/**
 * PR A T1.12 — pure helpers of the X1-X4 provider runner.
 *
 *   node --test tools/scripts/uatenv/uatenv-x-providers.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decideX1,
  decideX2,
  decideX3,
  decideX4,
  extractForgotPasswordHref,
  extractFormAction,
  extractResetLink,
  FAIL,
  findUser,
  maskPhone,
  MET,
  parseArgs,
  parseEnvFile,
  parseUsersTsv,
  renderMarkdown,
  TARGETS,
  UAT_PARENT_PHONE_DEFAULT,
  X2_RESIDUALS,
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

test('X2 is MET only when MSG91 captured the SMS for the guardian phone on file', () => {
  const ok = { notificationStatus: 'delivered', capturedSms: 1, capturedForPhone: true };
  assert.equal(decideX2(ok).result, MET);
  assert.equal(decideX2({ ...ok, notificationStatus: 'failed', capturedSms: 0 }).result, FAIL);
  assert.equal(decideX2({ ...ok, capturedSms: 0 }).result, FAIL);
  // An SMS captured for another number is not the guardian's phone.
  const other = decideX2({ ...ok, capturedForPhone: false });
  assert.equal(other.result, FAIL);
  assert.deepEqual(other.failed, ['MSG91 captured the SMS for the guardian phone on file']);
  assert.equal(X2_RESIDUALS.length, 2);
  assert.match(X2_RESIDUALS.join(' '), /mfaPolicy/);
  assert.match(X2_RESIDUALS.join(' '), /AbsenceThresholdExceeded/);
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
});

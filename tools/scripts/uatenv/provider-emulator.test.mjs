/**
 * PR A T1.9 — UAT provider emulators follow each provider's documented auth and shapes.
 * Reference clients here are written independently from node:crypto (not the app code).
 *
 * Run: node --test tools/scripts/uatenv/provider-emulator.test.mjs
 */
import { createHash, createHmac, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  assertEmulatorEnv,
  createEmulatorServer,
  resolveListenHost,
} from '../../../infrastructure/uat-ec2/emulators/provider-emulator.mjs';

const TOKEN = randomBytes(16).toString('hex');

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  await new Promise((resolve) => server.close(resolve));
}

const capture = { authorization: `Bearer ${TOKEN}` };

async function json(response) {
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

describe('emulator env contract', () => {
  it('refuses to start without the required names and never prints values', () => {
    assert.throws(
      () => assertEmulatorEnv('razorpay', { RAZORPAY_KEY_ID: 'secret-value-x' }),
      (error) =>
        /RAZORPAY_KEY_SECRET/.test(error.message) && !error.message.includes('secret-value-x'),
    );
    assert.throws(() => assertEmulatorEnv('nope', {}), /Unknown PROVIDER/);
  });

  it('SEC-O4: binds loopback unless HOST is set (the compose overlay sets 0.0.0.0)', () => {
    assert.equal(resolveListenHost({}), '127.0.0.1');
    assert.equal(resolveListenHost({ HOST: '  ' }), '127.0.0.1');
    assert.equal(resolveListenHost({ HOST: '0.0.0.0' }), '0.0.0.0');
  });
});

describe('razorpay emulator', () => {
  const env = {
    RAZORPAY_KEY_ID: 'rzp_test_EmuKey0000001',
    RAZORPAY_KEY_SECRET: randomBytes(12).toString('hex'),
    RAZORPAY_WEBHOOK_SECRET: randomBytes(12).toString('hex'),
    EMULATOR_CAPTURE_TOKEN: TOKEN,
  };
  const received = [];
  let receiver;
  let emulator;
  let base;
  const basic = () =>
    `Basic ${Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64')}`;

  before(async () => {
    receiver = createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        received.push({ headers: req.headers, raw: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"received":true,"settled":false,"reason":"unapplied_capture"}');
      });
    });
    const receiverUrl = await listen(receiver);
    emulator = createEmulatorServer('razorpay', {
      ...env,
      RAZORPAY_EMULATOR_WEBHOOK_URL: `${receiverUrl}/webhook`,
    });
    base = await listen(emulator);
  });

  after(async () => {
    await close(emulator);
    await close(receiver);
  });

  it('rejects wrong Basic auth with BAD_REQUEST_ERROR 401', async () => {
    const res = await fetch(`${base}/v1/orders`, {
      method: 'POST',
      headers: { authorization: 'Basic d3Jvbmc6d3Jvbmc=', 'content-type': 'application/json' },
      body: '{"amount":1000,"currency":"INR"}',
    });
    assert.equal(res.status, 401);
    assert.equal((await json(res)).error.code, 'BAD_REQUEST_ERROR');
  });

  it('orders -> checkout capture -> signed webhook -> refund', async () => {
    const orderRes = await fetch(`${base}/v1/orders`, {
      method: 'POST',
      headers: { authorization: basic(), 'content-type': 'application/json' },
      body: JSON.stringify({
        amount: 150000,
        currency: 'INR',
        receipt: 'inv-1',
        notes: { tenantId: 't1', invoiceId: 'inv-1', payerUserId: 'p1' },
      }),
    });
    assert.equal(orderRes.status, 200);
    const order = await json(orderRes);
    assert.match(order.id, /^order_[A-Za-z0-9]{14}$/);
    assert.equal(order.status, 'created');
    assert.equal(order.amount, 150000);

    const got = await json(
      await fetch(`${base}/v1/orders/${order.id}`, { headers: { authorization: basic() } }),
    );
    assert.equal(got.id, order.id);

    // The checkout API is a capture-token surface.
    const denied = await fetch(`${base}/_emulator/checkout/${order.id}/pay`, { method: 'POST' });
    assert.equal(denied.status, 401);

    const payRes = await fetch(`${base}/_emulator/checkout/${order.id}/pay`, {
      method: 'POST',
      headers: { ...capture, 'content-type': 'application/json' },
      body: '{"method":"upi"}',
    });
    assert.equal(payRes.status, 200);
    const paid = await json(payRes);
    assert.match(paid.razorpay_payment_id, /^pay_[A-Za-z0-9]{14}$/);
    const checkoutSig = createHmac('sha256', env.RAZORPAY_KEY_SECRET)
      .update(`${order.id}|${paid.razorpay_payment_id}`)
      .digest('hex');
    assert.equal(paid.razorpay_signature, checkoutSig);
    assert.equal(paid.webhook.status, 200);
    // The delivery log keeps the gateway's settlement outcome (no body, no values).
    assert.equal(paid.webhook.settled, false);
    assert.equal(paid.webhook.reason, 'unapplied_capture');

    assert.equal(received.length, 1);
    const hook = received[0];
    const expected = createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET)
      .update(hook.raw)
      .digest('hex');
    assert.equal(hook.headers['x-razorpay-signature'], expected);
    assert.match(String(hook.headers['x-razorpay-event-id']), /^evt_/);
    const event = JSON.parse(hook.raw);
    assert.equal(event.event, 'payment.captured');
    assert.equal(event.payload.payment.entity.order_id, order.id);
    // SR-A4: as with the real checkout, order notes are not copied into the payment;
    // payment notes are only what the checkout passed (none here).
    assert.deepEqual(event.payload.payment.entity.notes, {});

    // Redelivery resends the identical body and signature.
    const redo = await fetch(
      `${base}/_emulator/webhooks/${hook.headers['x-razorpay-event-id']}/redeliver`,
      { method: 'POST', headers: capture },
    );
    assert.equal(redo.status, 200);
    assert.equal((await json(redo)).attempt, 2);
    assert.equal(received[1].raw, hook.raw);
    assert.equal(received[1].headers['x-razorpay-signature'], expected);

    // Refund above the captured amount is refused; a partial refund is processed.
    const tooMuch = await fetch(`${base}/v1/payments/${paid.razorpay_payment_id}/refund`, {
      method: 'POST',
      headers: { authorization: basic(), 'content-type': 'application/json' },
      body: '{"amount":150001}',
    });
    assert.equal(tooMuch.status, 400);
    const refundRes = await fetch(`${base}/v1/payments/${paid.razorpay_payment_id}/refund`, {
      method: 'POST',
      headers: { authorization: basic(), 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 50000, notes: { invoiceId: 'inv-1' } }),
    });
    assert.equal(refundRes.status, 200);
    const refund = await json(refundRes);
    assert.match(refund.id, /^rfnd_/);
    assert.equal(refund.status, 'processed');
    assert.equal(refund.payment_id, paid.razorpay_payment_id);

    // Capture state is behind the token.
    assert.equal((await fetch(`${base}/_emulator/state`)).status, 401);
    const state = await json(await fetch(`${base}/_emulator/state`, { headers: capture }));
    assert.equal(state.refunds.length, 1);
    assert.equal(state.payments[0].amount_refunded, 50000);

    // SR-A3: X-Refund-Idempotency replays the first refund instead of refunding again.
    const idem = (body, key) =>
      fetch(`${base}/v1/payments/${paid.razorpay_payment_id}/refund`, {
        method: 'POST',
        headers: {
          authorization: basic(),
          'content-type': 'application/json',
          'x-refund-idempotency': key,
        },
        body: JSON.stringify(body),
      });
    const k = 'fees-refund-0123456789abcdef';
    const i1 = await json(await idem({ amount: 10000, notes: { invoiceId: 'inv-1' } }, k));
    const i2 = await json(await idem({ amount: 10000, notes: { invoiceId: 'inv-1' } }, k));
    assert.equal(i2.id, i1.id);
    // Same key with a different request is refused.
    const clash = await idem({ amount: 20000 }, k);
    assert.equal(clash.status, 400);
    // A malformed key is refused.
    assert.equal((await idem({ amount: 100 }, 'short')).status, 400);
    const after = await json(await fetch(`${base}/_emulator/state`, { headers: capture }));
    assert.equal(after.refunds.length, 2);
    assert.equal(after.payments[0].amount_refunded, 60000);
  });

  it('SR-A4: checkout notes become the payment notes', async () => {
    const order = await json(
      await fetch(`${base}/v1/orders`, {
        method: 'POST',
        headers: { authorization: basic(), 'content-type': 'application/json' },
        body: JSON.stringify({ amount: 1000, currency: 'INR', notes: { invoiceId: 'server' } }),
      }),
    );
    const before = received.length;
    await fetch(`${base}/_emulator/checkout/${order.id}/pay`, {
      method: 'POST',
      headers: { ...capture, 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'card', notes: { invoiceId: 'client-set' } }),
    });
    const event = JSON.parse(received[before].raw);
    assert.deepEqual(event.payload.payment.entity.notes, { invoiceId: 'client-set' });
  });

  it('health is open', async () => {
    const res = await fetch(`${base}/_emulator/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await json(res), { ok: true, provider: 'razorpay', emulated: true });
  });
});

describe('msg91 emulator', () => {
  const env = {
    MSG91_AUTH_KEY: randomBytes(12).toString('hex'),
    MSG91_TEMPLATE_ID: 'tmpl-uat-1',
    EMULATOR_CAPTURE_TOKEN: TOKEN,
  };
  let server;
  let base;
  before(async () => {
    server = createEmulatorServer('msg91', env);
    base = await listen(server);
  });
  after(async () => close(server));

  it('Flow API: auth key, template and mobile are enforced; accepted SMS are captured', async () => {
    const post = (headers, body) =>
      fetch(`${base}/api/v5/flow/`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    assert.equal((await post({ authkey: 'wrong' }, {})).status, 401);
    const badTemplate = await post(
      { authkey: env.MSG91_AUTH_KEY },
      { template_id: 'other', recipients: [{ mobiles: '919876543210' }] },
    );
    assert.equal(badTemplate.status, 400);
    const badMobile = await post(
      { authkey: env.MSG91_AUTH_KEY },
      { template_id: env.MSG91_TEMPLATE_ID, recipients: [{ mobiles: '12' }] },
    );
    assert.equal(badMobile.status, 400);
    const ok = await post(
      { authkey: env.MSG91_AUTH_KEY },
      { template_id: env.MSG91_TEMPLATE_ID, recipients: [{ mobiles: '919876543210', body: 'hi' }] },
    );
    assert.equal(ok.status, 200);
    const okBody = await json(ok);
    assert.equal(okBody.type, 'success');
    const messages = (await json(await fetch(`${base}/_emulator/messages`, { headers: capture })))
      .messages;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].mobile, '919876543210');
    assert.equal(messages[0].vars.body, 'hi');
    assert.equal(messages[0].requestId, okBody.message);
  });

  it('SendOTP send + verify (wrong code refused, right code verified once)', async () => {
    const sent = await fetch(
      `${base}/api/v5/otp?template_id=${env.MSG91_TEMPLATE_ID}&mobile=919876543210&otp_length=6`,
      { method: 'POST', headers: { authkey: env.MSG91_AUTH_KEY } },
    );
    assert.equal(sent.status, 200);
    const { messages } = await json(
      await fetch(`${base}/_emulator/messages`, { headers: capture }),
    );
    const otp = messages.filter((m) => m.kind === 'otp').at(-1).otp;
    assert.match(otp, /^\d{6}$/);
    const verify = (code) =>
      fetch(`${base}/api/v5/otp/verify?mobile=919876543210&otp=${code}`, {
        headers: { authkey: env.MSG91_AUTH_KEY },
      });
    const wrong = otp === '000000' ? '111111' : '000000';
    assert.equal((await verify(wrong)).status, 400);
    const good = await verify(otp);
    assert.equal(good.status, 200);
    assert.equal((await json(good)).message, 'OTP verified success');
    assert.equal((await verify(otp)).status, 400);
  });

  it('capture API requires the token', async () => {
    assert.equal((await fetch(`${base}/_emulator/messages`)).status, 401);
  });
});

/** Independent SigV4 reference signer for the test client. */
function sigv4(
  { method, url, headers, body, region, accessKeyId, secretAccessKey },
  date = new Date(),
) {
  const u = new URL(url);
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const h = { ...headers, host: u.host, 'x-amz-date': amzDate };
  const names = Object.keys(h)
    .map((n) => n.toLowerCase())
    .sort();
  const lower = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
  const canonical = [
    method,
    u.pathname,
    '',
    names.map((n) => `${n}:${String(lower[n]).trim()}\n`).join(''),
    names.join(';'),
    createHash('sha256').update(body).digest('hex'),
  ].join('\n');
  const scope = `${day}/${region}/ses/aws4_request`;
  const sts = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    createHash('sha256').update(canonical).digest('hex'),
  ].join('\n');
  let k = createHmac('sha256', `AWS4${secretAccessKey}`).update(day).digest();
  for (const part of [region, 'ses', 'aws4_request'])
    k = createHmac('sha256', k).update(part).digest();
  const signature = createHmac('sha256', k).update(sts).digest('hex');
  const { host: _host, ...send } = lower;
  return {
    ...send,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
  };
}

describe('ses emulator', () => {
  const env = {
    SES_REGION: 'ap-south-1',
    SES_FROM_ADDRESS: 'no-reply@proctira-uat.test',
    AWS_ACCESS_KEY_ID: 'AKIAUATEMU0000000001',
    AWS_SECRET_ACCESS_KEY: randomBytes(20).toString('base64'),
    EMULATOR_CAPTURE_TOKEN: TOKEN,
  };
  let server;
  let base;
  before(async () => {
    server = createEmulatorServer('ses', env);
    base = await listen(server);
  });
  after(async () => close(server));

  const email = (to = ['bursar@proctira-uat.test'], from = env.SES_FROM_ADDRESS) =>
    JSON.stringify({
      FromEmailAddress: from,
      Destination: { ToAddresses: to },
      Content: { Simple: { Subject: { Data: 'Hello' }, Body: { Text: { Data: 'Body' } } } },
    });

  const signedPost = (body, overrides = {}, date) => {
    const url = `${base}/v2/email/outbound-emails`;
    const headers = sigv4(
      {
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json' },
        body,
        region: env.SES_REGION,
        accessKeyId: env.AWS_ACCESS_KEY_ID,
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
        ...overrides,
      },
      date,
    );
    return fetch(url, { method: 'POST', headers, body });
  };

  it('accepts a correctly signed SendEmail and captures it', async () => {
    const res = await signedPost(email());
    assert.equal(res.status, 200);
    const { MessageId } = await json(res);
    assert.ok(MessageId);
    const { messages } = await json(
      await fetch(`${base}/_emulator/messages`, { headers: capture }),
    );
    assert.equal(messages.at(-1).messageId, MessageId);
    assert.deepEqual(messages.at(-1).to, ['bursar@proctira-uat.test']);
    assert.equal(messages.at(-1).sigV4, 'verified');
  });

  it('rejects a wrong secret, unknown key, stale date, tampered body', async () => {
    const wrongSecret = await signedPost(email(), { secretAccessKey: 'nope' });
    assert.equal(wrongSecret.status, 403);
    assert.equal(wrongSecret.headers.get('x-amzn-errortype'), 'SignatureDoesNotMatch');
    const unknownKey = await signedPost(email(), { accessKeyId: 'AKIAOTHER' });
    assert.equal(unknownKey.headers.get('x-amzn-errortype'), 'UnrecognizedClientException');
    const stale = await signedPost(email(), {}, new Date(Date.now() - 20 * 60_000));
    assert.equal(stale.status, 403);
    const url = `${base}/v2/email/outbound-emails`;
    const headers = sigv4({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json' },
      body: email(),
      region: env.SES_REGION,
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    });
    const tampered = await fetch(url, {
      method: 'POST',
      headers,
      body: email(['other@proctira-uat.test']),
    });
    assert.equal(tampered.status, 403);
  });

  it('rejects an unverified sender and a non-email destination', async () => {
    const from = await signedPost(email(undefined, 'someone@else.test'));
    assert.equal(from.status, 400);
    assert.equal(from.headers.get('x-amzn-errortype'), 'MessageRejected');
    const uuidTo = await signedPost(email(['7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d']));
    assert.equal(uuidTo.status, 400);
  });
});

describe('fcm emulator', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let server;
  let base;
  let env;
  before(async () => {
    env = {
      FCM_PROJECT_ID: 'proctira-uat-emulator',
      FCM_CLIENT_EMAIL: 'uat@proctira-uat-emulator.iam.gserviceaccount.com',
      FCM_EMULATOR_PUBLIC_KEY: publicKey
        .export({ type: 'spki', format: 'pem' })
        .toString()
        .replace(/\n/g, '\\n'),
      EMULATOR_CAPTURE_TOKEN: TOKEN,
    };
    // The audience must equal the token URL, so bind first, then build.
    const probe = createServer();
    const url = await listen(probe);
    await close(probe);
    env.FCM_TOKEN_URL = `${url}/token`;
    server = createEmulatorServer('fcm', env);
    await new Promise((resolve) => server.listen(Number(new URL(url).port), '127.0.0.1', resolve));
    base = url;
  });
  after(async () => close(server));

  function assertion(key, claims = {}) {
    const iat = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        iss: env.FCM_CLIENT_EMAIL,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: env.FCM_TOKEN_URL,
        iat,
        exp: iat + 3600,
        ...claims,
      }),
    ).toString('base64url');
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${payload}`);
    return `${header}.${payload}.${signer.sign(key).toString('base64url')}`;
  }

  const token = (a) =>
    fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: a,
      }).toString(),
    });

  it('mints a bearer only for a valid RS256 assertion', async () => {
    assert.equal((await token(assertion(other.privateKey))).status, 400);
    assert.equal((await token(assertion(privateKey, { aud: 'https://x/token' }))).status, 400);
    assert.equal((await token(assertion(privateKey, { scope: 'email' }))).status, 400);
    const ok = await token(assertion(privateKey));
    assert.equal(ok.status, 200);
    const body = await json(ok);
    assert.equal(body.token_type, 'Bearer');
    assert.equal(body.expires_in, 3599);
  });

  it('messages:send needs an issued bearer and the right project; invalid- tokens are UNREGISTERED', async () => {
    const { access_token: bearer } = await json(await token(assertion(privateKey)));
    const sendTo = (project, deviceToken, auth = `Bearer ${bearer}`) =>
      fetch(`${base}/v1/projects/${project}/messages:send`, {
        method: 'POST',
        headers: { authorization: auth, 'content-type': 'application/json' },
        body: JSON.stringify({
          message: { token: deviceToken, notification: { title: 'T', body: 'B' } },
        }),
      });
    assert.equal((await sendTo(env.FCM_PROJECT_ID, 'dev-1', 'Bearer forged')).status, 401);
    assert.equal((await sendTo('other-project', 'dev-1')).status, 403);
    const dead = await sendTo(env.FCM_PROJECT_ID, 'invalid-dev');
    assert.equal(dead.status, 404);
    assert.equal((await json(dead)).error.details[0].errorCode, 'UNREGISTERED');
    const ok = await sendTo(env.FCM_PROJECT_ID, 'dev-1');
    assert.equal(ok.status, 200);
    const { name } = await json(ok);
    assert.match(name, /^projects\/proctira-uat-emulator\/messages\//);
    const { messages } = await json(
      await fetch(`${base}/_emulator/messages`, { headers: capture }),
    );
    assert.equal(messages.at(-1).token, 'dev-1');
    assert.equal(messages.at(-1).name, name);
    // DELETE clears captures.
    await fetch(`${base}/_emulator/messages`, { method: 'DELETE', headers: capture });
    const cleared = await json(await fetch(`${base}/_emulator/messages`, { headers: capture }));
    assert.equal(cleared.messages.length, 0);
  });
});

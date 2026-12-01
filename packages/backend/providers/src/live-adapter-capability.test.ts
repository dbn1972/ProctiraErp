/**
 * PRC-M326 (DR36/DR50): a channel reports live only when PROVIDER_MODE=live and the
 * chosen adapter's full credential set is configured (names only; no secret values).
 */
import { describe, expect, it } from 'vitest';
import { LIVE_ADAPTER_ENV, listProviderCapabilities } from './index.js';

const FULL: Record<string, string> = {
  PROVIDER_MODE: 'live',
  RAZORPAY_KEY_ID: 'rzp_test_x',
  RAZORPAY_KEY_SECRET: 'x',
  RAZORPAY_WEBHOOK_SECRET: 'x',
  MSG91_AUTH_KEY: 'x',
  MSG91_TEMPLATE_ID: 'x',
  SES_REGION: 'ap-south-1',
  SES_FROM_ADDRESS: 'no-reply@school.example',
  AWS_ACCESS_KEY_ID: 'x',
  AWS_SECRET_ACCESS_KEY: 'x',
  FCM_PROJECT_ID: 'x',
  FCM_CLIENT_EMAIL: 'x',
  FCM_PRIVATE_KEY: 'x',
};

describe('PRC-M326 live adapter capability', () => {
  it('reports each configured channel as live with the chosen adapter', () => {
    const caps = listProviderCapabilities(FULL);
    const byChannel = Object.fromEntries(caps.map((c) => [c.channel, c]));
    expect(byChannel.psp).toMatchObject({
      mode: 'live',
      adapter: 'RazorpayPaymentAdapter',
    });
    expect(byChannel.sms).toMatchObject({
      mode: 'live',
      adapter: 'Msg91SmsSender',
      liveReady: true,
    });
    expect(byChannel.email).toMatchObject({
      mode: 'live',
      adapter: 'SesEmailSender',
      liveReady: true,
    });
    expect(byChannel.push).toMatchObject({
      mode: 'live',
      adapter: 'FcmPushSender',
      liveReady: true,
    });
    for (const cap of caps.filter((c) => c.channel !== 'idp')) {
      expect(cap.notes).toMatch(/stubbed provider/);
    }
  });

  it('PSP is not liveReady with full Razorpay credentials while the webhook route is unmounted', () => {
    // RazorpayPaymentAdapter.charge() returns 'pending' and only the Razorpay webhook
    // can settle it; no gateway route mounts that webhook yet (PRC-M512 residual).
    const psp = listProviderCapabilities(FULL).find((c) => c.channel === 'psp')!;
    expect(psp.liveReady).toBe(false);
    expect(psp.notes).toMatch(/webhook/i);
    expect(psp.notes).toMatch(/not mounted/i);
  });
  it('one missing credential keeps that channel sandbox and not ready', () => {
    for (const [channel, names] of Object.entries(LIVE_ADAPTER_ENV)) {
      const env = { ...FULL, [names[0]!]: '' };
      const cap = listProviderCapabilities(env).find((c) => c.channel === channel)!;
      expect(cap, channel).toMatchObject({ mode: 'sandbox', liveReady: false });
    }
  });

  it('full credentials without PROVIDER_MODE=live stay sandbox', () => {
    const { PROVIDER_MODE: _mode, ...sandboxEnv } = FULL;
    const caps = listProviderCapabilities({ ...sandboxEnv, PROVIDER_MODE: 'sandbox' });
    expect(caps.filter((c) => c.channel !== 'idp').every((c) => !c.liveReady)).toBe(true);
  });
});

describe('PR A T1.7 PSP readiness follows the mounted webhook (PRC-M326/M512)', () => {
  it('PSP is liveReady when the Razorpay webhook route is mounted', () => {
    const psp = listProviderCapabilities(FULL, { pspWebhookMounted: true }).find(
      (c) => c.channel === 'psp',
    )!;
    expect(psp).toMatchObject({ mode: 'live', adapter: 'RazorpayPaymentAdapter', liveReady: true });
    expect(psp.notes).not.toMatch(/not mounted/i);
  });

  it('PSP stays not ready with full credentials when the webhook is not mounted', () => {
    const psp = listProviderCapabilities(FULL, { pspWebhookMounted: false }).find(
      (c) => c.channel === 'psp',
    )!;
    expect(psp.liveReady).toBe(false);
    expect(psp.notes).toMatch(/not mounted/i);
  });

  it('PROVIDER_MODE_FEES=live alone makes only the PSP live', () => {
    const env = {
      ...FULL,
      PROVIDER_MODE: 'sandbox',
      PROVIDER_MODE_FEES: 'live',
    };
    const caps = listProviderCapabilities(env, { pspWebhookMounted: true });
    const byChannel = Object.fromEntries(caps.map((c) => [c.channel, c]));
    expect(byChannel.psp).toMatchObject({ mode: 'live', liveReady: true });
    for (const channel of ['sms', 'email', 'push']) {
      expect(byChannel[channel], channel).toMatchObject({ mode: 'sandbox', liveReady: false });
    }
  });

  it('PROVIDER_MODE_NOTIFICATION=live makes sms/email/push live but not the PSP', () => {
    const env = { ...FULL, PROVIDER_MODE: 'sandbox', PROVIDER_MODE_NOTIFICATION: 'live' };
    const byChannel = Object.fromEntries(
      listProviderCapabilities(env, { pspWebhookMounted: true }).map((c) => [c.channel, c]),
    );
    expect(byChannel.psp).toMatchObject({ mode: 'sandbox', liveReady: false });
    for (const channel of ['sms', 'email', 'push']) {
      expect(byChannel[channel], channel).toMatchObject({ mode: 'live', liveReady: true });
    }
  });

  it('notes name the emulator override variable and say it is not certified', () => {
    const env = {
      ...FULL,
      NODE_ENV: 'test',
      RAZORPAY_API_BASE_URL: 'http://razorpay-emulator:4000/v1',
      MSG91_API_BASE_URL: 'http://msg91-emulator:4000/api/v5',
      SES_API_BASE_URL: 'http://ses-emulator:4000',
      FCM_TOKEN_URL: 'http://fcm-emulator:4000/token',
    };
    const byChannel = Object.fromEntries(
      listProviderCapabilities(env, { pspWebhookMounted: true }).map((c) => [c.channel, c]),
    );
    expect(byChannel.psp!.notes).toMatch(/RAZORPAY_API_BASE_URL.*UAT emulator.*not certified/);
    expect(byChannel.sms!.notes).toMatch(/MSG91_API_BASE_URL/);
    expect(byChannel.email!.notes).toMatch(/SES_API_BASE_URL/);
    expect(byChannel.push!.notes).toMatch(/FCM_TOKEN_URL/);
    for (const cap of Object.values(byChannel)) {
      expect(cap.notes).not.toContain('emulator:4000');
    }
  });
});

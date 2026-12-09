/**
 * PR A T1.8 (D8) — live email/SMS delivery addresses the recipient by a resolved
 * contact, never by the user id. The recipient of a notification is a user UUID;
 * handing it to a live SMS provider sends to whatever digits the UUID contains.
 *
 * In live delivery mode:
 *   - email uses contactResolver.email(tenantId, userId); none -> failed,
 *     "No email address on file", sender never called;
 *   - sms uses contactResolver.phone(tenantId, userId); none -> failed,
 *     "No phone number on file", sender never called.
 * Sandbox mode is unchanged.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryNotificationRepository } from './in-memory-repository.js';
import {
  NotificationService,
  type EmailSender,
  type RecipientContactResolver,
  type SmsSender,
} from './notification-service.js';

const TENANT = '6f0b6c1e-3b7a-4c55-9d1e-2a4f8b9c0d11';
// Contains 13 digits once non-digits are stripped (a "valid" phone to a naive sender).
const USER = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

function capturingEmail() {
  const calls: Array<{ to: string }> = [];
  const sender: EmailSender = {
    send: async (params) => {
      calls.push({ to: params.to });
      return { success: true, messageId: 'ses-1', mode: 'live' };
    },
  };
  return { sender, calls };
}

function capturingSms() {
  const calls: Array<{ to: string }> = [];
  const sender: SmsSender = {
    send: async (params) => {
      calls.push({ to: params.to });
      return { success: true, messageId: 'msg91-1', mode: 'live' };
    },
  };
  return { sender, calls };
}

async function sendOne(
  channel: 'email' | 'sms',
  senders: { emailSender?: EmailSender; smsSender?: SmsSender },
  contactResolver?: RecipientContactResolver,
) {
  const repository = new InMemoryNotificationRepository();
  const service = new NotificationService(
    repository,
    senders.emailSender,
    undefined,
    undefined,
    senders.smsSender,
    undefined,
    contactResolver ? { contactResolver } : undefined,
  );
  const template = await service.createTemplate(TENANT, {
    name: `t-${channel}`,
    channel,
    subject: 'Hello',
    body: 'Hi {{name}}',
    variables: ['name'],
  });
  const [notification] = await service.send(TENANT, {
    channel,
    templateId: template.id,
    recipients: { userIds: [USER] },
    variables: { name: 'Asha' },
  });
  return notification!;
}

describe('PR A T1.8 live delivery uses resolved contacts', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('live email goes to the resolved address, not the user id', async () => {
    vi.stubEnv('PROVIDER_MODE_NOTIFICATION', 'live');
    const email = capturingEmail();
    const resolver: RecipientContactResolver = {
      email: vi.fn(async () => 'bursar@school.example'),
      phone: vi.fn(async () => null),
    };
    const n = await sendOne('email', { emailSender: email.sender }, resolver);
    expect(email.calls).toEqual([{ to: 'bursar@school.example' }]);
    expect(resolver.email).toHaveBeenCalledWith(TENANT, USER);
    expect(n.status).toBe('delivered');
  });

  it('live SMS without a phone on file fails closed and never calls the sender', async () => {
    vi.stubEnv('PROVIDER_MODE_NOTIFICATION', 'live');
    const sms = capturingSms();
    const n = await sendOne(
      'sms',
      { smsSender: sms.sender },
      { email: async () => null, phone: async () => null },
    );
    expect(sms.calls).toHaveLength(0);
    expect(n.status).toBe('failed');
    expect(n.failureReason).toBe('No phone number on file');
  });

  it('live SMS uses the resolved phone number', async () => {
    vi.stubEnv('PROVIDER_MODE_NOTIFICATION', 'live');
    const sms = capturingSms();
    const n = await sendOne(
      'sms',
      { smsSender: sms.sender },
      { email: async () => null, phone: async () => '+919876543210' },
    );
    expect(sms.calls).toEqual([{ to: '+919876543210' }]);
    expect(n.status).toBe('delivered');
  });

  it('live email/SMS with no resolver at all fail closed (no user id as address)', async () => {
    vi.stubEnv('PROVIDER_MODE_NOTIFICATION', 'live');
    const email = capturingEmail();
    const sms = capturingSms();
    const e = await sendOne('email', { emailSender: email.sender });
    const s = await sendOne('sms', { smsSender: sms.sender });
    expect(email.calls).toHaveLength(0);
    expect(sms.calls).toHaveLength(0);
    expect(e).toMatchObject({ status: 'failed', failureReason: 'No email address on file' });
    expect(s).toMatchObject({ status: 'failed', failureReason: 'No phone number on file' });
  });

  it('sandbox mode is unchanged (sender receives the recipient id as before)', async () => {
    vi.stubEnv('PROVIDER_MODE_NOTIFICATION', 'sandbox');
    const sms = capturingSms();
    await sendOne('sms', { smsSender: sms.sender });
    expect(sms.calls).toEqual([{ to: USER }]);
  });
});

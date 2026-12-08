/**
 * PRC-M310: preferences, mandatory channels and quiet hours are consulted when sending.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryNotificationRepository } from './in-memory-repository.js';
import type { NotificationEntity } from './notification-repository.js';
import {
  NotificationService,
  type EmailSender,
  type NotificationQueuePublisher,
  type NotificationServiceConfig,
} from './notification-service.js';
import { InMemoryNotificationPrefsStore } from './prefs-store.js';
import { localClock, msUntilQuietHoursEnd } from './quiet-hours.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
const emailTemplateId = '22222222-2222-4222-8222-222222222222';
const inAppTemplateId = '22222222-2222-4222-8222-222222222223';
const userId = '33333333-3333-4333-8333-333333333333';
const allOn = { email: true, in_app: true, push: true, webhook: false, sms: false };

// 2026-03-04 (Wednesday) 17:00Z = 22:30 in Asia/Kolkata.
const NOW = new Date('2026-03-04T17:00:00.000Z');

let repository: InMemoryNotificationRepository;
let prefs: InMemoryNotificationPrefsStore;
let emailSend: ReturnType<typeof vi.fn>;
let queued: Array<{ notification: NotificationEntity; delayMs: number }>;

function service(config: Partial<NotificationServiceConfig> = {}, withQueue = true) {
  const email: EmailSender = { send: emailSend as unknown as EmailSender['send'] };
  const queue: NotificationQueuePublisher = {
    queueForDelivery: async (notification, delayMs) => {
      queued.push({ notification, delayMs });
    },
  };
  return new NotificationService(
    repository,
    email,
    undefined,
    undefined,
    undefined,
    withQueue ? queue : undefined,
    { preferences: prefs, now: () => NOW, timeZone: async () => 'Asia/Kolkata', ...config },
  );
}

beforeEach(async () => {
  repository = new InMemoryNotificationRepository();
  repository.seedUsers([{ id: userId, roleIds: [], areaIds: [], institutionIds: [] }]);
  prefs = new InMemoryNotificationPrefsStore();
  emailSend = vi.fn(async () => ({ success: true, mode: 'live' as const }));
  queued = [];
  for (const [id, channel] of [
    [emailTemplateId, 'email'],
    [inAppTemplateId, 'in_app'],
  ] as const) {
    await repository.createTemplate({
      id,
      tenantId,
      name: channel,
      channel,
      subject: 'Notice',
      body: 'Hello',
      variables: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
});

const sendEmail = (svc: NotificationService, category?: 'academic' | 'system') =>
  svc.send(tenantId, {
    channel: 'email',
    templateId: emailTemplateId,
    recipients: { userIds: [userId] },
    variables: {},
    ...(category ? { category } : {}),
  });

describe('category opt-out (PRC-M310)', () => {
  it('skips a recipient who switched the category off on this channel', async () => {
    await prefs.updatePreferences(tenantId, userId, {
      categories: [{ category: 'academic', channels: { ...allOn, email: false } }],
    });
    const sent = await sendEmail(service({}, false), 'academic');
    expect(sent).toEqual([]);
    expect(emailSend).not.toHaveBeenCalled();
  });

  it('delivers when the category is still on', async () => {
    const sent = await sendEmail(service({}, false), 'academic');
    expect(sent).toHaveLength(1);
    expect(emailSend).toHaveBeenCalledTimes(1);
  });

  it('a mandatory channel (system in-app, PRC-L269) cannot be opted out of', async () => {
    await prefs.updatePreferences(tenantId, userId, {
      categories: [{ category: 'system', channels: { ...allOn, in_app: false } }],
    });
    const sent = await service({}, false).send(tenantId, {
      channel: 'in_app',
      templateId: inAppTemplateId,
      recipients: { userIds: [userId] },
      variables: {},
      category: 'system',
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.status).toBe('delivered');
  });
});

describe('quiet hours (PRC-M310)', () => {
  beforeEach(async () => {
    await prefs.updatePreferences(tenantId, userId, {
      quietHours: {
        enabled: true,
        startTime: '22:00',
        endTime: '07:00',
        days: [0, 1, 2, 3, 4, 5, 6],
      },
    });
  });

  it('defers email inside the tenant-local window until it ends', async () => {
    const sent = await sendEmail(service());
    expect(emailSend).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.status).toBe('sent');
    // 22:30 IST -> 07:00 IST is 8 h 30 min.
    expect(queued).toEqual([
      { notification: expect.objectContaining({ id: sent[0]!.id }), delayMs: 510 * 60_000 },
    ]);
  });

  it('a send carrying a sensitive variable is not deferred and renders the real value', async () => {
    const pinTemplateId = '22222222-2222-4222-8222-222222222224';
    await repository.createTemplate({
      id: pinTemplateId,
      tenantId,
      name: 'pin',
      channel: 'email',
      subject: 'Notice',
      body: 'Your pin {{pinCode}} for {{studentName}}',
      variables: ['pinCode', 'studentName'],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const sent = await service().send(tenantId, {
      channel: 'email',
      templateId: pinTemplateId,
      recipients: { userIds: [userId] },
      variables: { pinCode: '4821', studentName: 'Asha' },
    });
    expect(queued).toEqual([]);
    expect(emailSend).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(emailSend.mock.calls[0])).toContain('Your pin 4821 for Asha');
    expect(JSON.stringify(emailSend.mock.calls[0])).not.toContain('[REDACTED]');
    // The stored row still holds only the redacted copy.
    expect(sent[0]?.variables).toEqual({ pinCode: '[REDACTED]', studentName: 'Asha' });
  });

  it('in-app is never deferred', async () => {
    const sent = await service().send(tenantId, {
      channel: 'in_app',
      templateId: inAppTemplateId,
      recipients: { userIds: [userId] },
      variables: {},
    });
    expect(sent[0]?.status).toBe('delivered');
    expect(queued).toEqual([]);
  });

  it('a category on the bypass list is delivered during quiet hours', async () => {
    await sendEmail(service({ quietHoursBypassCategories: ['system'] }), 'system');
    expect(emailSend).toHaveBeenCalledTimes(1);
    expect(queued).toEqual([]);
  });

  it('outside the window the send goes out immediately', async () => {
    await sendEmail(service({ timeZone: async () => 'UTC' }));
    expect(emailSend).toHaveBeenCalledTimes(1);
  });
});

describe('quiet-hours window arithmetic (PRC-M310)', () => {
  const overnight = { enabled: true, startTime: '22:00', endTime: '07:00', days: [3] };

  it('reads the local clock in the tenant timezone', () => {
    expect(localClock(NOW, 'Asia/Kolkata')).toEqual({ weekday: 3, minutes: 22 * 60 + 30 });
  });

  it('an overnight window belongs to the evening it starts', () => {
    expect(msUntilQuietHoursEnd(NOW, overnight, 'Asia/Kolkata')).toBe(510 * 60_000);
    // Thursday 06:00 IST is still Wednesday's window.
    const thuMorning = new Date('2026-03-05T00:30:00.000Z');
    expect(msUntilQuietHoursEnd(thuMorning, overnight, 'Asia/Kolkata')).toBe(60 * 60_000);
    // Wednesday 06:00 IST belongs to Tuesday's window, which is not configured.
    const wedMorning = new Date('2026-03-04T00:30:00.000Z');
    expect(msUntilQuietHoursEnd(wedMorning, overnight, 'Asia/Kolkata')).toBe(0);
  });

  it('a same-day window, a disabled window and an empty window', () => {
    const lunch = { enabled: true, startTime: '12:00', endTime: '13:00', days: [3] };
    expect(msUntilQuietHoursEnd(new Date('2026-03-04T12:15:00.000Z'), lunch, 'UTC')).toBe(
      45 * 60_000,
    );
    expect(msUntilQuietHoursEnd(new Date('2026-03-04T13:00:00.000Z'), lunch, 'UTC')).toBe(0);
    expect(msUntilQuietHoursEnd(NOW, { ...overnight, enabled: false }, 'Asia/Kolkata')).toBe(0);
    expect(msUntilQuietHoursEnd(NOW, { ...overnight, endTime: '22:00' }, 'Asia/Kolkata')).toBe(0);
  });
});

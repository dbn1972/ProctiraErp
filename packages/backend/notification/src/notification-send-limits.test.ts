/**
 * PRC-M529: recipient cap, bounded send concurrency, and processEvent failures that are
 * reported instead of swallowed.
 */
import { BusinessRuleError } from '@proctira/common';
import { beforeEach, describe, expect, it } from 'vitest';
import { InMemoryNotificationRepository } from './in-memory-repository.js';
import {
  NotificationService,
  sendLimitsFromEnv,
  type EmailSender,
} from './notification-service.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
const templateId = '22222222-2222-4222-8222-222222222222';
const roleId = '55555555-5555-4555-8555-555555555555';
const users = [
  '33333333-3333-4333-8333-333333333331',
  '33333333-3333-4333-8333-333333333332',
  '33333333-3333-4333-8333-333333333333',
];

let repository: InMemoryNotificationRepository;

beforeEach(async () => {
  repository = new InMemoryNotificationRepository();
  repository.seedUsers(
    users.map((id) => ({ id, roleIds: [roleId], areaIds: [], institutionIds: [] })),
  );
  await repository.createTemplate({
    id: templateId,
    tenantId,
    name: 'Notice',
    channel: 'email',
    subject: 'Notice',
    body: 'Hello',
    variables: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  });
});

async function countRows(): Promise<number> {
  let total = 0;
  for (const userId of users) {
    total += (await repository.getUserNotifications(tenantId, userId, { page: 1, pageSize: 50 }))
      .total;
  }
  return total;
}

describe('recipient cap (PRC-M529)', () => {
  it('a send over the configured cap is rejected and writes no notification row', async () => {
    const service = new NotificationService(
      repository,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        maxRecipientsPerSend: 2,
      },
    );
    await expect(
      service.send(tenantId, {
        channel: 'email',
        templateId,
        recipients: { roleIds: [roleId] },
        variables: {},
      }),
    ).rejects.toThrow(BusinessRuleError);
    expect(await countRows()).toBe(0);
  });

  it('a send at the cap goes through', async () => {
    const service = new NotificationService(
      repository,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        maxRecipientsPerSend: 3,
      },
    );
    const sent = await service.send(tenantId, {
      channel: 'email',
      templateId,
      recipients: { roleIds: [roleId] },
      variables: {},
    });
    expect(sent).toHaveLength(3);
  });

  it('no cap by default (today’s behaviour)', async () => {
    const service = new NotificationService(repository);
    const sent = await service.send(tenantId, {
      channel: 'email',
      templateId,
      recipients: { roleIds: [roleId] },
      variables: {},
    });
    expect(sent).toHaveLength(3);
  });
});

describe('send concurrency (PRC-M529)', () => {
  function slowSender() {
    let inFlight = 0;
    let peak = 0;
    const sender: EmailSender = {
      async send() {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return { success: true, mode: 'live' };
      },
    };
    return { sender, peak: () => peak };
  }

  it('delivers in parallel up to the bound, keeps recipient order, drops nothing', async () => {
    const slow = slowSender();
    const service = new NotificationService(
      repository,
      slow.sender,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        sendConcurrency: 2,
      },
    );
    const sent = await service.send(tenantId, {
      channel: 'email',
      templateId,
      recipients: { userIds: users },
      variables: {},
    });
    expect(sent.map((n) => n.recipientUserId)).toEqual(users);
    expect(sent.every((n) => n.status === 'delivered')).toBe(true);
    expect(slow.peak()).toBe(2);
  });

  it('is sequential by default', async () => {
    const slow = slowSender();
    const service = new NotificationService(repository, slow.sender);
    await service.send(tenantId, {
      channel: 'email',
      templateId,
      recipients: { userIds: users },
      variables: {},
    });
    expect(slow.peak()).toBe(1);
  });
});

describe('processEvent failure report (PRC-M529)', () => {
  it('reports a failed rule send instead of swallowing it, and still runs other rules', async () => {
    const service = new NotificationService(
      repository,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        maxRecipientsPerSend: 1,
      },
    );
    const capped = await service.createRule(tenantId, {
      name: 'Everyone',
      entityType: 'student',
      event: 'create',
      conditions: {},
      templateId,
      channels: ['email'],
      recipientQuery: { roleIds: [roleId] },
    });
    await service.createRule(tenantId, {
      name: 'One user',
      entityType: 'student',
      event: 'create',
      conditions: {},
      templateId,
      channels: ['email'],
      recipientQuery: { userIds: [users[0]!] },
    });
    const report = await service.processEventWithReport(tenantId, 'student', 'create', {});
    expect(report.notifications).toHaveLength(1);
    expect(report.failures).toEqual([
      {
        ruleId: capped.id,
        channel: 'email',
        error: expect.stringContaining('limit per send is 1'),
      },
    ]);
  });
});

describe('sendLimitsFromEnv (PRC-M529)', () => {
  it('reads positive integers and ignores unset or invalid values', () => {
    expect(sendLimitsFromEnv({})).toEqual({});
    expect(
      sendLimitsFromEnv({
        NOTIFICATION_MAX_RECIPIENTS_PER_SEND: '500',
        NOTIFICATION_SEND_CONCURRENCY: '4',
      }),
    ).toEqual({ maxRecipientsPerSend: 500, sendConcurrency: 4 });
    expect(
      sendLimitsFromEnv({
        NOTIFICATION_MAX_RECIPIENTS_PER_SEND: '0',
        NOTIFICATION_SEND_CONCURRENCY: 'abc',
      }),
    ).toEqual({});
  });
});

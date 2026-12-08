/**
 * PRC-M600: the rule engine gets a caller, gated by an owner-approved event allow-list
 * that is empty by default.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryNotificationRepository } from './in-memory-repository.js';
import {
  createNotificationRuleConsumer,
  ruleEventAllowListFromEnv,
} from './notification-rule-consumer.js';
import { NotificationService } from './notification-service.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
const templateId = '22222222-2222-4222-8222-222222222222';
const userId = '33333333-3333-4333-8333-333333333333';

let repository: InMemoryNotificationRepository;
let service: NotificationService;

beforeEach(async () => {
  repository = new InMemoryNotificationRepository();
  repository.seedUsers([{ id: userId, roleIds: [], areaIds: [], institutionIds: [] }]);
  service = new NotificationService(repository);
  await repository.createTemplate({
    id: templateId,
    tenantId,
    name: 'New student',
    channel: 'in_app',
    subject: 'New student',
    body: 'Student {{entityId}} was created',
    variables: ['entityId'],
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await service.createRule(tenantId, {
    name: 'New student',
    entityType: 'student',
    event: 'create',
    conditions: {},
    templateId,
    channels: ['in_app'],
    recipientQuery: { userIds: [userId] },
  });
});

const inbox = async () =>
  (await repository.getUserNotifications(tenantId, userId, { page: 1, pageSize: 20 })).data;

describe('ruleEventAllowListFromEnv (PRC-M600)', () => {
  it('is empty by default', () => {
    expect([...ruleEventAllowListFromEnv({})]).toEqual([]);
  });

  it('parses entityType:event pairs and drops malformed entries', () => {
    expect([
      ...ruleEventAllowListFromEnv({
        NOTIFICATION_RULE_EVENTS: 'student:create, Attendance:threshold,bad,x:schedule,a:b:c',
      }),
    ]).toEqual(['student:create', 'attendance:threshold']);
  });
});

describe('notification rule consumer (PRC-M600)', () => {
  it('an allowed event runs the matching rule and creates the notification', async () => {
    const consumer = createNotificationRuleConsumer({
      service,
      allowedEvents: new Set(['student:create']),
    });
    const result = await consumer.handle({
      tenantId,
      entityType: 'student',
      event: 'create',
      payload: { entityId: 'stu-42' },
    });
    expect(result).toEqual({ status: 'processed', notifications: 1, failures: [] });
    const rows = await inbox();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.variables).toEqual({ entityId: 'stu-42' });
  });

  it('with the default (empty) list nothing reaches the rule engine', async () => {
    const processEventWithReport = vi.spyOn(service, 'processEventWithReport');
    const consumer = createNotificationRuleConsumer({
      service,
      allowedEvents: ruleEventAllowListFromEnv({}),
    });
    const result = await consumer.handle({
      tenantId,
      entityType: 'student',
      event: 'create',
      payload: {},
    });
    expect(result).toEqual({ status: 'skipped' });
    expect(processEventWithReport).not.toHaveBeenCalled();
    expect(await inbox()).toEqual([]);
  });

  it('an event not on the list is skipped', async () => {
    const consumer = createNotificationRuleConsumer({
      service,
      allowedEvents: new Set(['student:update']),
    });
    expect(
      await consumer.handle({ tenantId, entityType: 'student', event: 'create', payload: {} }),
    ).toEqual({ status: 'skipped' });
    expect(await inbox()).toEqual([]);
  });

  it('logs rule send failures', async () => {
    const warn = vi.fn();
    const capped = new NotificationService(
      repository,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { maxRecipientsPerSend: 0 },
    );
    const consumer = createNotificationRuleConsumer({
      service: capped,
      allowedEvents: new Set(['student:create']),
      logger: { warn },
    });
    const result = await consumer.handle({
      tenantId,
      entityType: 'student',
      event: 'create',
      payload: {},
    });
    expect(result.status).toBe('processed');
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ entityType: 'student', event: 'create' }),
      'notification rule sends failed',
    );
  });
});

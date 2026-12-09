/**
 * PRC-M600: the caller of {@link NotificationService.processEventWithReport}.
 *
 * Topic 14 Option A activates the rule engine "for an approved event list". The list is
 * configuration (`NOTIFICATION_RULE_EVENTS`, comma-separated `entityType:event`, e.g.
 * `student:create,attendance:threshold`) and ships EMPTY, so no event reaches the rule
 * engine until the owner approves the list: nothing new is sent by default.
 */
import type { NotificationService, RuleSendFailure } from './notification-service.js';

export type RuleTriggerEvent = 'create' | 'update' | 'delete' | 'threshold';

export interface NotificationRuleEventInput {
  tenantId: string;
  entityType: string;
  event: RuleTriggerEvent;
  payload: Record<string, unknown>;
}

export type RuleConsumerResult =
  | { status: 'skipped' }
  | { status: 'processed'; notifications: number; failures: RuleSendFailure[] };

export interface NotificationRuleConsumer {
  /** True when `entityType:event` is on the approved list. */
  accepts(entityType: string, event: RuleTriggerEvent): boolean;
  handle(input: NotificationRuleEventInput): Promise<RuleConsumerResult>;
}

export interface NotificationRuleConsumerLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

const TRIGGER_EVENTS: ReadonlySet<string> = new Set(['create', 'update', 'delete', 'threshold']);

function eventKey(entityType: string, event: string): string {
  return `${entityType.trim().toLowerCase()}:${event.trim().toLowerCase()}`;
}

/** Parses `NOTIFICATION_RULE_EVENTS`; malformed entries are ignored. Default: empty. */
export function ruleEventAllowListFromEnv(
  env: Record<string, string | undefined> = process.env,
): ReadonlySet<string> {
  const out = new Set<string>();
  for (const raw of (env['NOTIFICATION_RULE_EVENTS'] ?? '').split(',')) {
    const [entityType, event, extra] = raw.split(':');
    if (extra !== undefined || !entityType?.trim() || !event || !TRIGGER_EVENTS.has(event.trim()))
      continue;
    out.add(eventKey(entityType, event));
  }
  return out;
}

export function createNotificationRuleConsumer(options: {
  service: Pick<NotificationService, 'processEventWithReport'>;
  allowedEvents: ReadonlySet<string>;
  logger?: NotificationRuleConsumerLogger;
}): NotificationRuleConsumer {
  const allowed = new Set([...options.allowedEvents].map((key) => key.toLowerCase()));
  const accepts = (entityType: string, event: RuleTriggerEvent) =>
    allowed.has(eventKey(entityType, event));
  return {
    accepts,
    async handle(input) {
      if (!input.tenantId || !accepts(input.entityType, input.event)) return { status: 'skipped' };
      const report = await options.service.processEventWithReport(
        input.tenantId,
        input.entityType,
        input.event,
        input.payload,
      );
      if (report.failures.length > 0) {
        options.logger?.warn(
          {
            tenantId: input.tenantId,
            entityType: input.entityType,
            event: input.event,
            failures: report.failures,
          },
          'notification rule sends failed',
        );
      }
      return {
        status: 'processed',
        notifications: report.notifications.length,
        failures: report.failures,
      };
    },
  };
}

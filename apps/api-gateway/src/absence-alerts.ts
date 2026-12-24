/**
 * X2 (D-UFG-04/05): "student marked absent today" SMS to the student's linked guardians.
 *
 * Attendance (an encapsulated domain scope) publishes `StudentMarkedAbsent` events through
 * `createAbsenceAlertPublisher`, off the write path. The publisher reads the tenant's opt-in
 * (`absenceAlertSmsTemplateId` in the attendance settings document; null = off, the default)
 * and, only when it is set, puts one `AbsenceAlert` per event on the in-process bus. The
 * notification scope subscribes `createAbsenceAlertConsumer`, which sends the tenant's SMS
 * template to the guardian logins actively linked to the student
 * (`parent_child_links.status = 'active'`) with category `attendance`.
 *
 * Privacy and consent:
 *  - Events carry ids and the date only. The guardian's phone is resolved by the notification
 *    contact resolver (the #862 guardian contact phone, E.164, fail-closed); this module never
 *    reads, logs or throws a phone number, an email or a name.
 *  - `NotificationService.send` applies the guardian's category `attendance` SMS opt-out and
 *    quiet hours (PRC-M310): that per-recipient preference is the consent control.
 *  - Failures are logged as `{ tenantId, code }` only and never reach the attendance write.
 */
import type {
  AbsenceThresholdExceededEvent,
  AttendanceEventPublisher,
  AttendanceSettingsStore,
  StudentMarkedAbsentEvent,
} from '@proctira/backend-attendance';
import type { NotificationEntity, SendNotificationInput } from '@proctira/backend-notification';
import {
  getSharedPgPool,
  withPgTenant,
  type PgPoolWithConnect,
  type PgQueryable,
} from '@proctira/database';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One absence alert to send: the event plus the tenant's SMS template. */
export interface AbsenceAlert {
  event: StudentMarkedAbsentEvent;
  templateId: string;
}

export type AbsenceAlertSubscriber = (alert: AbsenceAlert) => Promise<unknown>;

export interface AbsenceAlertLog {
  warn(obj: Record<string, unknown>, msg: string): void;
  /** Outcome lines: tenant id, counts and outcome codes only. */
  info?(obj: Record<string, unknown>, msg: string): void;
}

/** In-process bus between the attendance scope and the notification scope. */
export class AbsenceAlertBus {
  /** F1: day markers the consumer claims (Redis-backed in deployed gateways). */
  readonly sentMarkers: AbsenceAlertSentMarkers;
  constructor(options: { sentMarkers?: AbsenceAlertSentMarkers } = {}) {
    this.sentMarkers = options.sentMarkers ?? new MemoryAbsenceAlertSentMarkers();
  }
  private readonly subscribers: AbsenceAlertSubscriber[] = [];
  private templateCheck: ((tenantId: string, templateId: string) => Promise<boolean>) | null = null;
  subscribe(subscriber: AbsenceAlertSubscriber): void {
    this.subscribers.push(subscriber);
  }
  get size(): number {
    return this.subscribers.length;
  }
  /** F2: the notification scope registers how a template id is checked (SMS, same tenant). */
  setTemplateCheck(check: (tenantId: string, templateId: string) => Promise<boolean>): void {
    this.templateCheck = check;
  }
  /** F2: false when no notification scope registered a check (alerts could not be sent). */
  async isSmsTemplate(tenantId: string, templateId: string): Promise<boolean> {
    return this.templateCheck ? this.templateCheck(tenantId, templateId) : false;
  }
  /** Runs every subscriber; resolves once all settle. Errors go to `onError`, never thrown. */
  async emit(alert: AbsenceAlert, onError: (err: unknown) => void): Promise<void> {
    await Promise.all(
      this.subscribers.map(async (subscriber) => {
        try {
          await subscriber(alert);
        } catch (err) {
          onError(err);
        }
      }),
    );
  }
}

/** A short, data-free failure code for logs (never the message, which may echo data). */
export function absenceAlertErrorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[0-9A-Z_]{1,40}$/.test(code)) return code;
  const name = (err as { name?: unknown } | null)?.name;
  if (typeof name === 'string' && /^[A-Za-z]{1,40}$/.test(name)) return name;
  return 'ABSENCE_ALERT_FAILED';
}

/**
 * The attendance event publisher. `publishAbsenceThresholdExceeded` stays a no-op (nothing
 * consumes it). `publishStudentsMarkedAbsent` emits only for tenants that opted in.
 */
export function createAbsenceAlertPublisher(options: {
  bus: AbsenceAlertBus;
  settings: Pick<AttendanceSettingsStore, 'get'>;
  log?: AbsenceAlertLog;
}): AttendanceEventPublisher {
  const { bus, settings, log } = options;
  const onError = (tenantId: string) => (err: unknown) =>
    log?.warn({ tenantId, code: absenceAlertErrorCode(err) }, 'absence alert failed (X2)');
  return {
    async publishAbsenceThresholdExceeded(_event: AbsenceThresholdExceededEvent) {
      // Unconsumed by design (D-UFG-04).
    },
    async publishStudentsMarkedAbsent(events: StudentMarkedAbsentEvent[]) {
      if (bus.size === 0 || events.length === 0) return;
      const templates = new Map<string, string | null>();
      const counts = new Map<string, number>();
      for (const event of events) {
        counts.set(event.tenantId, (counts.get(event.tenantId) ?? 0) + 1);
        if (!templates.has(event.tenantId)) {
          let templateId: string | null = null;
          try {
            templateId = (await settings.get(event.tenantId))?.absenceAlertSmsTemplateId ?? null;
          } catch (err) {
            onError(event.tenantId)(err);
          }
          templates.set(event.tenantId, templateId);
        }
        const templateId = templates.get(event.tenantId);
        if (!templateId) continue; // Tenant has not opted in (default off).
        await bus.emit({ event, templateId }, onError(event.tenantId));
      }
      for (const [tenantId, count] of counts) {
        log?.info?.(
          { tenantId, events: count, optedIn: Boolean(templates.get(tenantId)) },
          'absence alert events (X2)',
        );
      }
    },
  };
}

/** RLS-scoped reads the consumer needs. */
export interface AbsenceAlertSources {
  /** Guardian logins actively linked to the student. */
  guardianUserIds(tenantId: string, studentId: string): Promise<string[]>;
  /** The student's display name (first + last), or null. */
  studentName(tenantId: string, studentId: string): Promise<string | null>;
}

const GUARDIAN_USERS_SQL = `SELECT DISTINCT l.parent_user_id AS user_id
  FROM parent_child_links l
  JOIN students s ON s.tenant_id = l.tenant_id AND s.id = l.student_id AND s.deleted_at IS NULL
 WHERE l.tenant_id = $1::uuid AND l.student_id = $2::uuid AND l.status = 'active'
 LIMIT 20`;

const STUDENT_NAME_SQL = `SELECT trim(concat_ws(' ', first_name, last_name)) AS name
  FROM students
 WHERE tenant_id = $1::uuid AND id = $2::uuid AND deleted_at IS NULL
 LIMIT 1`;

/** Postgres-backed sources (withPgTenant + tenant_id predicate); null without a database. */
export function pgAbsenceAlertSources(
  pool: PgPoolWithConnect | PgQueryable | null = getSharedPgPool(),
): AbsenceAlertSources | null {
  if (!pool) return null;
  return {
    guardianUserIds: (tenantId, studentId) =>
      withPgTenant(pool, tenantId, async (client) =>
        (await client.query(GUARDIAN_USERS_SQL, [tenantId, studentId])).rows
          .map((row) => (row as { user_id?: unknown }).user_id)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    studentName: (tenantId, studentId) =>
      withPgTenant(pool, tenantId, async (client) => {
        const name = (
          (await client.query(STUDENT_NAME_SQL, [tenantId, studentId])).rows[0] as
            { name?: unknown } | undefined
        )?.name;
        return typeof name === 'string' && name.length > 0 ? name : null;
      }),
  };
}

export type AbsenceAlertSend = (
  tenantId: string,
  input: SendNotificationInput,
) => Promise<NotificationEntity[]>;

export type AbsenceAlertOutcome =
  | 'sent'
  | 'no_sources'
  | 'invalid_event'
  | 'no_guardians'
  | 'no_student'
  | 'already_alerted'
  | 'failed';

/**
 * F1 (D-UFG-N02): one absence SMS per (tenant, student, date), whatever the marks in between
 * (ABSENT, PRESENT, ABSENT sends once). Keys hold ids and the date only.
 */
export interface AbsenceAlertSentMarkers {
  /** True when this call claimed the day's marker (no alert sent yet for that student/day). */
  claim(tenantId: string, studentId: string, date: string): Promise<boolean>;
  /** Gives the marker back (the send failed before anything went out). */
  release(tenantId: string, studentId: string, date: string): Promise<void>;
}

/** Markers outlive the school day in any timezone. */
export const ABSENCE_ALERT_MARKER_TTL_MS = 48 * 60 * 60 * 1000;

const markerKey = (tenantId: string, studentId: string, date: string) =>
  `absence-alert:sent:${tenantId}:${studentId}:${date}`;

/** Process-local markers: single replica, dev/test. */
export class MemoryAbsenceAlertSentMarkers implements AbsenceAlertSentMarkers {
  private readonly markers = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}
  async claim(tenantId: string, studentId: string, date: string): Promise<boolean> {
    const key = markerKey(tenantId, studentId, date);
    const at = this.now();
    for (const [k, expires] of this.markers) if (expires <= at) this.markers.delete(k);
    if (this.markers.has(key)) return false;
    this.markers.set(key, at + ABSENCE_ALERT_MARKER_TTL_MS);
    return true;
  }
  async release(tenantId: string, studentId: string, date: string): Promise<void> {
    this.markers.delete(markerKey(tenantId, studentId, date));
  }
}

/** Minimal ioredis surface for {@link RedisAbsenceAlertSentMarkers}. */
export interface RedisLikeForAbsenceMarkers {
  set(key: string, value: string, px: 'PX', ttlMs: number, nx: 'NX'): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
}

/** Markers shared by every gateway replica (SET NX PX). */
export class RedisAbsenceAlertSentMarkers implements AbsenceAlertSentMarkers {
  constructor(private readonly redis: RedisLikeForAbsenceMarkers) {}
  async claim(tenantId: string, studentId: string, date: string): Promise<boolean> {
    const res = await this.redis.set(
      markerKey(tenantId, studentId, date),
      '1',
      'PX',
      ABSENCE_ALERT_MARKER_TTL_MS,
      'NX',
    );
    return res === 'OK';
  }
  async release(tenantId: string, studentId: string, date: string): Promise<void> {
    await this.redis.del(markerKey(tenantId, studentId, date));
  }
}

/**
 * The notification-side consumer. Resolves to an outcome code (also used by tests); errors are
 * logged with the tenant id and a code only and never rethrown. With `sentMarkers`, the day's
 * marker is claimed just before the send (F1); a marker store error sends nothing (fail closed).
 */
export function createAbsenceAlertConsumer(options: {
  send: AbsenceAlertSend;
  sources: AbsenceAlertSources | null;
  log?: AbsenceAlertLog;
  sentMarkers?: AbsenceAlertSentMarkers;
}): (alert: AbsenceAlert) => Promise<AbsenceAlertOutcome> {
  const { send, sources, log, sentMarkers } = options;
  const consume = async ({ event, templateId }: AbsenceAlert): Promise<AbsenceAlertOutcome> => {
    const { tenantId, studentId } = event;
    if (!sources) return 'no_sources';
    if (!UUID.test(tenantId) || !UUID.test(studentId) || !UUID.test(templateId)) {
      return 'invalid_event';
    }
    try {
      // Guardian user ids are UUIDs (the notification recipient contract); anything else is
      // not a deliverable login and is left out.
      const userIds = [...new Set(await sources.guardianUserIds(tenantId, studentId))].filter(
        (id) => UUID.test(id),
      );
      if (userIds.length === 0) return 'no_guardians';
      const studentName = await sources.studentName(tenantId, studentId);
      if (!studentName) return 'no_student';
      if (sentMarkers && !(await sentMarkers.claim(tenantId, studentId, event.date))) {
        return 'already_alerted';
      }
      try {
        await send(tenantId, {
          channel: 'sms',
          templateId,
          recipients: { userIds },
          category: 'attendance',
          variables: { student_name: studentName, attendance_date: event.date },
        });
      } catch (err) {
        // send throws on template, channel and preference-store errors (per-recipient provider
        // failures become `failed` rows instead). Free the day's marker so a corrected
        // configuration can still alert today.
        await sentMarkers?.release(tenantId, studentId, event.date).catch(() => undefined);
        throw err;
      }
      return 'sent';
    } catch (err) {
      log?.warn({ tenantId, code: absenceAlertErrorCode(err) }, 'absence alert send failed (X2)');
      return 'failed';
    }
  };
  return async (alert) => {
    const outcome = await consume(alert);
    log?.info?.({ tenantId: alert.event.tenantId, outcome }, 'absence alert processed (X2)');
    return outcome;
  };
}

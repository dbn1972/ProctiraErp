/**
 * X2 (D-UFG-04/05): attendance "marked absent today" events reach the absence-alert consumer,
 * which sends the tenant's SMS template to the actively linked guardians with category
 * `attendance`. Off by default; the attendance HTTP response is unchanged; failures are logged
 * with the tenant id and a code only.
 */
import {
  attendancePlugin,
  InMemoryAttendanceRepository,
  InMemoryAttendanceSettingsStore,
  type StudentMarkedAbsentEvent,
} from '@proctira/backend-attendance';
import {
  InMemoryNotificationPrefsStore,
  InMemoryNotificationRepository,
  NotificationService,
  type SendNotificationInput,
} from '@proctira/backend-notification';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import {
  ABSENCE_ALERT_MARKER_TTL_MS,
  AbsenceAlertBus,
  createAbsenceAlertConsumer,
  createAbsenceAlertPublisher,
  MemoryAbsenceAlertSentMarkers,
  RedisAbsenceAlertSentMarkers,
  type AbsenceAlertSources,
} from './absence-alerts.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '99999999-9999-4999-8999-999999999999';
const INSTITUTION = '22222222-2222-4222-8222-222222222222';
const CLASS_ID = '33333333-3333-4333-8333-333333333333';
const PERIOD = '55555555-5555-4555-8555-555555555555';
const STUDENT = '44444444-4444-4444-8444-444444444444';
const STUDENT_2 = '44444444-4444-4444-8444-444444444445';
const TEMPLATE = '77777777-7777-4777-8777-777777777777';
const GUARDIAN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GUARDIAN_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PHONE = '+919800000001';
const NOW = new Date('2026-11-10T20:00:00Z'); // 2026-11-11 in Asia/Kolkata
const TODAY = '2026-11-11';

function event(overrides: Partial<StudentMarkedAbsentEvent> = {}): StudentMarkedAbsentEvent {
  return {
    tenantId: TENANT,
    studentId: STUDENT,
    institutionId: INSTITUTION,
    classId: CLASS_ID,
    date: TODAY,
    attendanceId: '66666666-6666-4666-8666-666666666666',
    ...overrides,
  };
}

/** Sources with an active and a revoked link (the SQL keeps only `status = 'active'`). */
function sources(links: Record<string, string[]> = { [STUDENT]: [GUARDIAN_A, GUARDIAN_B] }) {
  return {
    guardianUserIds: vi.fn(async (_tenantId: string, studentId: string) => links[studentId] ?? []),
    studentName: vi.fn(async () => 'Asha Verma'),
  } satisfies AbsenceAlertSources;
}

async function settle() {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function recordingLog() {
  const entries: Array<{ obj: Record<string, unknown>; msg: string }> = [];
  return {
    entries,
    warn: (obj: Record<string, unknown>, msg: string) => entries.push({ obj, msg }),
  };
}

describe('absence-alert publisher (tenant opt-in)', () => {
  it('template off (default): nothing reaches the bus', async () => {
    const bus = new AbsenceAlertBus();
    const seen = vi.fn(async () => undefined);
    bus.subscribe(seen);
    const publisher = createAbsenceAlertPublisher({
      bus,
      settings: new InMemoryAttendanceSettingsStore(),
    });
    await publisher.publishStudentsMarkedAbsent!([event()]);
    expect(seen).not.toHaveBeenCalled();
  });

  it('template on: one alert per event with the tenant template', async () => {
    const bus = new AbsenceAlertBus();
    const seen = vi.fn(async () => undefined);
    bus.subscribe(seen);
    const settings = new InMemoryAttendanceSettingsStore();
    await settings.put({
      tenantId: TENANT,
      backdatingWindowDays: null,
      absenceAlertSmsTemplateId: TEMPLATE,
      updatedAt: NOW.toISOString(),
      updatedBy: null,
    });
    const publisher = createAbsenceAlertPublisher({ bus, settings });
    await publisher.publishStudentsMarkedAbsent!([
      event(),
      event({ studentId: STUDENT_2 }),
      event({ tenantId: OTHER_TENANT }),
    ]);
    // The other tenant has not opted in: its event is dropped.
    expect(seen).toHaveBeenCalledTimes(2);
    expect(seen).toHaveBeenCalledWith({ event: event(), templateId: TEMPLATE });
  });

  it('a settings read error is logged with tenant id and code only, and sends nothing', async () => {
    const bus = new AbsenceAlertBus();
    const seen = vi.fn(async () => undefined);
    bus.subscribe(seen);
    const log = recordingLog();
    const publisher = createAbsenceAlertPublisher({
      bus,
      settings: {
        get: async () => Promise.reject(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })),
      },
      log,
    });
    await expect(publisher.publishStudentsMarkedAbsent!([event()])).resolves.toBeUndefined();
    expect(seen).not.toHaveBeenCalled();
    expect(log.entries).toEqual([
      { obj: { tenantId: TENANT, code: 'ECONNREFUSED' }, msg: expect.any(String) },
    ]);
  });

  it('a subscriber error never throws into the publisher', async () => {
    const bus = new AbsenceAlertBus();
    bus.subscribe(async () => {
      throw new Error(`boom ${PHONE}`);
    });
    const log = recordingLog();
    const settings = new InMemoryAttendanceSettingsStore();
    await settings.put({
      tenantId: TENANT,
      backdatingWindowDays: null,
      absenceAlertSmsTemplateId: TEMPLATE,
      updatedAt: NOW.toISOString(),
      updatedBy: null,
    });
    const publisher = createAbsenceAlertPublisher({ bus, settings, log });
    await expect(publisher.publishStudentsMarkedAbsent!([event()])).resolves.toBeUndefined();
    expect(JSON.stringify(log.entries)).not.toContain(PHONE);
    expect(log.entries[0]?.obj).toEqual({ tenantId: TENANT, code: 'Error' });
  });
});

describe('absence-alert consumer', () => {
  it('sends one SMS to both linked guardians with category attendance', async () => {
    const send = vi.fn(async () => []);
    const consumer = createAbsenceAlertConsumer({ send, sources: sources() });
    await expect(consumer({ event: event(), templateId: TEMPLATE })).resolves.toBe('sent');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(TENANT, {
      channel: 'sms',
      templateId: TEMPLATE,
      recipients: { userIds: [GUARDIAN_A, GUARDIAN_B] },
      category: 'attendance',
      variables: { student_name: 'Asha Verma', attendance_date: TODAY },
    } satisfies SendNotificationInput);
  });

  it('reads guardians for the event tenant and student only', async () => {
    const src = sources();
    const consumer = createAbsenceAlertConsumer({ send: vi.fn(async () => []), sources: src });
    await consumer({ event: event(), templateId: TEMPLATE });
    expect(src.guardianUserIds).toHaveBeenCalledWith(TENANT, STUDENT);
    expect(src.studentName).toHaveBeenCalledWith(TENANT, STUDENT);
  });

  it('no actively linked guardian (revoked links are not returned): no send', async () => {
    const send = vi.fn(async () => []);
    const consumer = createAbsenceAlertConsumer({ send, sources: sources({}) });
    await expect(consumer({ event: event(), templateId: TEMPLATE })).resolves.toBe('no_guardians');
    expect(send).not.toHaveBeenCalled();
  });

  it('non-UUID guardian ids are not recipients', async () => {
    const send = vi.fn(async () => []);
    const consumer = createAbsenceAlertConsumer({
      send,
      sources: sources({ [STUDENT]: ['legacy-parent-1', GUARDIAN_A] }),
    });
    await consumer({ event: event(), templateId: TEMPLATE });
    expect(send).toHaveBeenCalledWith(
      TENANT,
      expect.objectContaining({ recipients: { userIds: [GUARDIAN_A] } }),
    );
  });

  it('without a database (no sources) nothing is sent', async () => {
    const send = vi.fn(async () => []);
    const consumer = createAbsenceAlertConsumer({ send, sources: null });
    await expect(consumer({ event: event(), templateId: TEMPLATE })).resolves.toBe('no_sources');
    expect(send).not.toHaveBeenCalled();
  });

  it('F1: one SMS per student per day; another day or another student still sends', async () => {
    const send = vi.fn(async () => []);
    const consumer = createAbsenceAlertConsumer({
      send,
      sources: sources({ [STUDENT]: [GUARDIAN_A], [STUDENT_2]: [GUARDIAN_B] }),
      sentMarkers: new MemoryAbsenceAlertSentMarkers(),
    });
    await expect(consumer({ event: event(), templateId: TEMPLATE })).resolves.toBe('sent');
    await expect(consumer({ event: event(), templateId: TEMPLATE })).resolves.toBe(
      'already_alerted',
    );
    await expect(
      consumer({ event: event({ date: '2026-11-12' }), templateId: TEMPLATE }),
    ).resolves.toBe('sent');
    await expect(
      consumer({ event: event({ studentId: STUDENT_2 }), templateId: TEMPLATE }),
    ).resolves.toBe('sent');
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('F1: a send that throws frees the day marker; a marker store error sends nothing', async () => {
    const markers = new MemoryAbsenceAlertSentMarkers();
    let fail = true;
    const send = vi.fn(async () => {
      if (fail) throw Object.assign(new Error('template'), { code: 'NOT_FOUND' });
      return [];
    });
    const consumer = createAbsenceAlertConsumer({ send, sources: sources(), sentMarkers: markers });
    await expect(consumer({ event: event(), templateId: TEMPLATE })).resolves.toBe('failed');
    fail = false;
    await expect(consumer({ event: event(), templateId: TEMPLATE })).resolves.toBe('sent');

    const brokenSend = vi.fn(async () => []);
    const broken = createAbsenceAlertConsumer({
      send: brokenSend,
      sources: sources(),
      sentMarkers: {
        claim: async () =>
          Promise.reject(Object.assign(new Error('down'), { code: 'ECONNREFUSED' })),
        release: async () => undefined,
      },
    });
    await expect(broken({ event: event(), templateId: TEMPLATE })).resolves.toBe('failed');
    expect(brokenSend).not.toHaveBeenCalled();
  });

  it('F1: Redis markers use SET NX PX with ids and the date only', async () => {
    const calls: unknown[][] = [];
    const taken = new Set<string>();
    const markers = new RedisAbsenceAlertSentMarkers({
      set: async (...args) => {
        calls.push(args);
        if (taken.has(args[0])) return null;
        taken.add(args[0]);
        return 'OK';
      },
      del: async (...keys) => keys.forEach((k) => taken.delete(k)),
    });
    await expect(markers.claim(TENANT, STUDENT, TODAY)).resolves.toBe(true);
    await expect(markers.claim(TENANT, STUDENT, TODAY)).resolves.toBe(false);
    await markers.release(TENANT, STUDENT, TODAY);
    await expect(markers.claim(TENANT, STUDENT, TODAY)).resolves.toBe(true);
    expect(calls[0]).toEqual([
      `absence-alert:sent:${TENANT}:${STUDENT}:${TODAY}`,
      '1',
      'PX',
      ABSENCE_ALERT_MARKER_TTL_MS,
      'NX',
    ]);
  });

  it('F2: the bus answers false until the notification scope registers its template check', async () => {
    const bus = new AbsenceAlertBus();
    await expect(bus.isSmsTemplate(TENANT, TEMPLATE)).resolves.toBe(false);
    const check = vi.fn(async (_tenantId: string, templateId: string) => templateId === TEMPLATE);
    bus.setTemplateCheck(check);
    await expect(bus.isSmsTemplate(TENANT, TEMPLATE)).resolves.toBe(true);
    await expect(bus.isSmsTemplate(TENANT, STUDENT)).resolves.toBe(false);
    expect(check).toHaveBeenCalledWith(TENANT, TEMPLATE);
  });

  it('a send error is logged with tenant id and code only (no phone, email or name)', async () => {
    const log = recordingLog();
    const send = vi.fn(async () => {
      throw Object.assign(new Error(`No phone on file for Asha Verma ${PHONE} a@b.test`), {
        code: 'NOT_FOUND',
      });
    });
    const consumer = createAbsenceAlertConsumer({ send, sources: sources(), log });
    await expect(consumer({ event: event(), templateId: TEMPLATE })).resolves.toBe('failed');
    expect(log.entries).toHaveLength(1);
    expect(log.entries[0]!.obj).toEqual({ tenantId: TENANT, code: 'NOT_FOUND' });
    const logged = JSON.stringify(log.entries);
    for (const secret of [PHONE, 'Asha', 'a@b.test', GUARDIAN_A]) {
      expect(logged).not.toContain(secret);
    }
  });

  it('phone fail-closed: a guardian without a phone on file gets a failed row, the number is never logged', async () => {
    vi.stubEnv('PROVIDER_MODE_NOTIFICATION', 'live');
    try {
      const repository = new InMemoryNotificationRepository();
      await repository.createTemplate({
        id: TEMPLATE,
        tenantId: TENANT,
        name: 'UAT absence alert',
        channel: 'sms',
        subject: null,
        body: '{{student_name}} was absent on {{attendance_date}}',
        variables: ['student_name', 'attendance_date'],
        createdAt: new Date(),
        updatedAt: new Date(),
      } as Parameters<InMemoryNotificationRepository['createTemplate']>[0]);
      const smsSend = vi.fn(async (_params: { to: string; body: string; tenantId: string }) => ({
        success: true,
        mode: 'live' as const,
      }));
      const service = new NotificationService(
        repository,
        undefined,
        undefined,
        undefined,
        { send: smsSend },
        undefined,
        {
          contactResolver: {
            email: async () => null,
            // GUARDIAN_A has a number on file; GUARDIAN_B has none (fail closed).
            phone: async (_tenantId: string, userId: string) =>
              userId === GUARDIAN_A ? PHONE : null,
          },
        },
      );
      const log = recordingLog();
      const consumer = createAbsenceAlertConsumer({
        send: (tenantId, input) => service.send(tenantId, input),
        sources: sources(),
        log,
      });
      await expect(consumer({ event: event(), templateId: TEMPLATE })).resolves.toBe('sent');
      // Only the guardian with a number on file is texted, at that number.
      expect(smsSend).toHaveBeenCalledTimes(1);
      expect(smsSend.mock.calls[0]![0]).toMatchObject({
        to: PHONE,
        body: `Asha Verma was absent on ${TODAY}`,
      });
      const statusOf = async (userId: string) =>
        (await repository.getUserNotifications(TENANT, userId, { page: 1, pageSize: 10 } as never))
          .data[0]?.status;
      expect(await statusOf(GUARDIAN_A)).toBe('delivered');
      expect(await statusOf(GUARDIAN_B)).toBe('failed');
      expect(JSON.stringify(log.entries)).not.toContain(PHONE);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('absence-alert consent (guardian notification preferences, PRC-M310)', () => {
  async function serviceWith(prefs: InMemoryNotificationPrefsStore) {
    const repository = new InMemoryNotificationRepository();
    await repository.createTemplate({
      id: TEMPLATE,
      tenantId: TENANT,
      name: 'UAT absence alert',
      channel: 'sms',
      subject: null,
      body: '{{student_name}} was absent on {{attendance_date}}',
      variables: ['student_name', 'attendance_date'],
      createdAt: new Date(),
      updatedAt: new Date(),
    } as Parameters<InMemoryNotificationRepository['createTemplate']>[0]);
    const smsSend = vi.fn(async (_params: { to: string; body: string; tenantId: string }) => ({
      success: true,
      mode: 'live' as const,
    }));
    const service = new NotificationService(
      repository,
      undefined,
      undefined,
      undefined,
      { send: smsSend },
      undefined,
      {
        preferences: prefs,
        contactResolver: { email: async () => null, phone: async () => PHONE },
      },
    );
    const consumer = createAbsenceAlertConsumer({
      send: (tenantId, input) => service.send(tenantId, input),
      sources: sources({ [STUDENT]: [GUARDIAN_A] }),
    });
    return { consumer, smsSend, repository };
  }
  const attendanceSms = (sms: boolean) => [
    {
      category: 'attendance' as const,
      channels: { email: true, in_app: true, push: true, webhook: false, sms },
    },
  ];

  it('SMS is off by default: a guardian who never opted in gets no SMS and no row', async () => {
    vi.stubEnv('PROVIDER_MODE_NOTIFICATION', 'live');
    try {
      const { consumer, smsSend, repository } = await serviceWith(
        new InMemoryNotificationPrefsStore(),
      );
      await consumer({ event: event(), templateId: TEMPLATE });
      expect(smsSend).not.toHaveBeenCalled();
      const rows = await repository.getUserNotifications(TENANT, GUARDIAN_A, {
        page: 1,
        pageSize: 10,
      } as never);
      expect(rows.data).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a guardian who turned on attendance SMS gets the alert; turning it off again stops it', async () => {
    vi.stubEnv('PROVIDER_MODE_NOTIFICATION', 'live');
    try {
      const prefs = new InMemoryNotificationPrefsStore();
      await prefs.updatePreferences(TENANT, GUARDIAN_A, { categories: attendanceSms(true) });
      const { consumer, smsSend } = await serviceWith(prefs);
      await consumer({ event: event(), templateId: TEMPLATE });
      expect(smsSend).toHaveBeenCalledTimes(1);
      await prefs.updatePreferences(TENANT, GUARDIAN_A, { categories: attendanceSms(false) });
      await consumer({ event: event(), templateId: TEMPLATE });
      expect(smsSend).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('attendance write -> bus -> consumer (chain)', () => {
  async function buildChain(options: { optIn: boolean; send?: ReturnType<typeof vi.fn> }) {
    const repository = new InMemoryAttendanceRepository();
    repository.addAcademicPeriod({
      id: PERIOD,
      tenantId: TENANT,
      name: 'AY 2026-27',
      startDate: new Date('2026-04-01'),
      endDate: new Date('2027-03-31'),
      status: 'active',
    });
    for (const studentId of [STUDENT, STUDENT_2]) {
      repository.addRosterEntry({
        studentId,
        studentName: 'Student',
        enrollmentId: `enr-${studentId}`,
        classId: CLASS_ID,
        gradeId: 'grade-1',
      });
    }
    const settingsStore = new InMemoryAttendanceSettingsStore();
    if (options.optIn) {
      await settingsStore.put({
        tenantId: TENANT,
        backdatingWindowDays: null,
        absenceAlertSmsTemplateId: TEMPLATE,
        updatedAt: NOW.toISOString(),
        updatedBy: null,
      });
    }
    const bus = new AbsenceAlertBus();
    const send = options.send ?? vi.fn(async () => []);
    const consumer = createAbsenceAlertConsumer({
      send,
      sources: sources(),
      sentMarkers: bus.sentMarkers,
    });
    bus.subscribe((alert) => consumer(alert));
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    const app = Fastify();
    app.decorateRequest('tenantId', '');
    app.decorateRequest('user', undefined);
    app.addHook('onRequest', async (request) => {
      const scoped = request as typeof request & {
        tenantId: string;
        user: { sub: string; roles: string[] };
      };
      scoped.tenantId = TENANT;
      scoped.user = { sub: 'principal-1', roles: ['principal'] };
    });
    await app.register(attendancePlugin, {
      repository,
      timeZone: 'Asia/Kolkata',
      settingsStore,
      eventPublisher: createAbsenceAlertPublisher({ bus, settings: settingsStore }),
    });
    await app.ready();
    return { app, send };
  }

  const bulkBody = {
    institutionId: INSTITUTION,
    classId: CLASS_ID,
    academicPeriodId: PERIOD,
    date: TODAY,
    records: [
      { studentId: STUDENT, status: 'ABSENT' },
      { studentId: STUDENT_2, status: 'PRESENT' },
    ],
  };

  it('a bulk save with one ABSENT row for today sends once; the response is unchanged', async () => {
    const { app, send } = await buildChain({ optIn: true });
    const { app: baseline } = await buildChain({ optIn: false });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/attendance/student/bulk',
        payload: bulkBody,
      });
      const off = await baseline.inject({
        method: 'POST',
        url: '/attendance/student/bulk',
        payload: bulkBody,
      });
      await settle();
      expect(res.statusCode).toBe(off.statusCode);
      const strip = (body: unknown) =>
        JSON.parse(JSON.stringify(body), (key, value) =>
          ['id', 'createdAt', 'updatedAt'].includes(key) ? undefined : value,
        );
      expect(strip(res.json())).toEqual(strip(off.json()));
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]![1]).toMatchObject({
        channel: 'sms',
        category: 'attendance',
        recipients: { userIds: [GUARDIAN_A, GUARDIAN_B] },
        variables: { attendance_date: TODAY },
      });
    } finally {
      vi.useRealTimers();
      await app.close();
      await baseline.close();
    }
  });

  it('F1: ABSENT, then PRESENT, then ABSENT again on the same day texts the guardians once', async () => {
    const { app, send } = await buildChain({ optIn: true });
    const mark = (status: string) =>
      app.inject({
        method: 'POST',
        url: '/attendance/student/bulk',
        payload: { ...bulkBody, records: [{ studentId: STUDENT, status }] },
      });
    try {
      for (const status of ['ABSENT', 'PRESENT', 'ABSENT']) {
        expect((await mark(status)).statusCode).toBeLessThan(300);
        await settle();
      }
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      await app.close();
    }
  });

  it('tenant not opted in: the same save sends nothing', async () => {
    const { app, send } = await buildChain({ optIn: false });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/attendance/student/bulk',
        payload: bulkBody,
      });
      await settle();
      expect(res.statusCode).toBeLessThan(300);
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await app.close();
    }
  });

  it('a failing send never changes the attendance response', async () => {
    const send = vi.fn(async () => {
      throw new Error('provider down');
    });
    const { app } = await buildChain({ optIn: true, send });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/attendance/student/bulk',
        payload: bulkBody,
      });
      await settle();
      expect(res.statusCode).toBeLessThan(300);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      await app.close();
    }
  });
});

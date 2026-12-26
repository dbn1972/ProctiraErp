/**
 * Fastify Attendance Plugin
 *
 * Registers attendance routes and service on a Fastify instance.
 * Provides the attendance service as a decorator for other plugins to use.
 *
 * Requirements:
 * - 9.1: Student attendance recording with configurable mode
 * - 9.2: Staff attendance with leave types
 * - 9.3: Pre-populate roster from enrollment
 * - 9.7: Date validation (no future dates)
 */
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';

import type {
  AttendanceClassMembershipCheck,
  AttendanceRepository,
} from './attendance-repository.js';
import { AttendanceService } from './attendance-service.js';
import type {
  AbsenceAlertTemplateCheck,
  AttendanceEventPublisher,
  AttendanceTimeZoneResolver,
} from './attendance-service.js';
import {
  createAttendanceSettingsStore,
  type AttendanceSettingsStore,
} from './attendance-settings.js';
import { registerAttendanceOpsRoutes } from './ops-routes.js';
import { AttendanceOpsService, type AttendanceHolidayLookup } from './ops-service.js';
import type { AttendanceOpsStore } from './ops-store.js';
import { createAttendanceOpsStore } from './repository-factory.js';
import { registerAttendanceRoutes } from './routes.js';

/**
 * Options for the attendance plugin.
 */
export interface AttendancePluginOptions {
  /** Attendance repository implementation */
  repository: AttendanceRepository;
  /** G-919 ops store (optional — factory default) */
  opsStore?: AttendanceOpsStore;
  /**
   * PRC-H041: timezone + dismissal config for device-punch classification.
   * Defaults to Asia/Kolkata / 15:00 when omitted.
   */
  punchConfig?: {
    resolveTimeZone?: (tenantId: string, institutionId: string) => Promise<string> | string;
    defaultTimeZone?: string;
    dismissalHour?: number;
  };
  /**
   * PRC-M496: institution/tenant IANA timezone for "today" date-validation
   * comparisons in AttendanceService (validateAttendanceDate,
   * recordStaffAttendance's future-date check). Defaults to UTC when
   * omitted. The gateway reuses the SAME resolver instance already
   * constructed for `punchConfig` rather than building a second one.
   */
  timeZone?: string | AttendanceTimeZoneResolver;
  /** Route prefix for attendance (default: '/attendance') */
  prefix?: string;
  /**
   * PRC-M172 (Charter §32): teacher-class assignment lookup for attendance writes, injected by
   * the gateway composition root (`@proctira/backend-staff`'s `listActiveStaffIdsForClass`,
   * mirroring gradebook's `staffHasActiveAssignmentAt` wiring). When none is available,
   * production-like envs fail closed (503) on attendance writes made with an actor.
   */
  classMembership?: AttendanceClassMembershipCheck | null;
  /**
   * PRC-M173: holiday-calendar lookup used by leave approval to skip EXCUSED writes on
   * non-school days. Omitted: every weekday in the bounded range is marked (unchanged).
   */
  holidayLookup?: AttendanceHolidayLookup;
  /**
   * PRC-M496: tenant attendance settings (back-dating window). Default: the
   * `attendance.settings` document collection (Postgres when DATABASE_URL is set).
   */
  settingsStore?: AttendanceSettingsStore;
  /**
   * X2 (D-UFG-04): domain event publisher (the gateway's absence-alert bus). Omitted: no events
   * are published (unchanged behaviour).
   */
  eventPublisher?: AttendanceEventPublisher;
  /** X2 (F2): checks a new absence-alert template id is an SMS template of the tenant. */
  validateAbsenceAlertTemplate?: AbsenceAlertTemplateCheck;
}

// Extend Fastify types
declare module 'fastify' {
  interface FastifyInstance {
    attendanceService: AttendanceService;
  }
}

/**
 * Fastify plugin that registers the attendance service and routes.
 */
export const attendancePlugin = fp(
  async function attendancePluginImpl(fastify: FastifyInstance, options: AttendancePluginOptions) {
    const { repository, prefix = '/attendance' } = options;

    // Create attendance service instance
    const attendanceService = new AttendanceService(repository, options.eventPublisher, {
      timeZone: options.timeZone,
      classMembership: options.classMembership ?? null,
      // AIT-T06-008: the same calendar lookup refuses attendance on holidays/breaks.
      holidayLookup: options.holidayLookup,
      settingsStore: options.settingsStore ?? createAttendanceSettingsStore(),
      validateAbsenceAlertTemplate: options.validateAbsenceAlertTemplate,
    });
    const opsStore = options.opsStore ?? createAttendanceOpsStore();
    const opsService = new AttendanceOpsService(opsStore, repository, options.punchConfig ?? {}, {
      holidayLookup: options.holidayLookup,
    });

    // Decorate fastify with the attendance service
    fastify.decorate('attendanceService', attendanceService);

    // Register attendance routes
    await registerAttendanceRoutes(fastify, {
      attendanceService,
      prefix,
    });
    await registerAttendanceOpsRoutes(fastify, { opsService, prefix });
  },
  {
    name: '@proctira/backend-attendance',
    fastify: '5.x',
    dependencies: [],
  },
);

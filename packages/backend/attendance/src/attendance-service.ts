/**
 * Attendance Service
 *
 * Business logic for student and staff attendance recording.
 *
 * Requirements:
 * - 9.1: Record student attendance per date by class, subject, or period
 *         with statuses (present, absent, late, excused). Recording mode
 *         (class-level, subject-level, period-level) is configurable per institution.
 * - 9.2: Record staff attendance per date with configurable leave type categories.
 * - 9.3: Pre-populate student list from current enrollment for the active
 *         academic period, excluding students whose enrollment ended before
 *         the attendance date.
 * - 9.7: Accept only current date or past dates within the active academic period.
 *         Reject future dates with an error message.
 */
import {
  AppError,
  BusinessRuleError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  AttendanceStatus,
  attendanceMarkCredit,
  attendanceRatePercent,
  isProductionLike,
} from '@proctira/common';
import type { AttendanceDayTotals, FieldError } from '@proctira/common';
import { v4 as uuidv4 } from 'uuid';

import { hasInstitutionWideAttendanceWriteRole } from './attendance-access.js';
import {
  DEFAULT_ATTENDANCE_RECORDING_MODE,
  MAX_ATTENDANCE_RANGE_DAYS,
} from './attendance-repository.js';
import type {
  AttendanceClassMembershipCheck,
  AttendanceRepository,
  AttendanceWriteOp,
  AttendanceWriteResult,
  StudentAttendanceEntity,
  StaffAttendanceEntity,
  InstitutionAttendanceConfig,
  RecordingMode,
  AttendancePercentageQuery,
  AttendancePercentageResult,
  ThresholdCheckResult,
} from './attendance-repository.js';
import {
  effectiveAttendanceSettings,
  type AttendanceSettingsStore,
} from './attendance-settings.js';
import type { AttendanceHolidayLookup } from './ops-service.js';
import type {
  RecordStudentAttendanceInput,
  RecordBulkStudentAttendanceInput,
  RecordStaffAttendanceInput,
} from './schemas.js';

/**
 * PRC-M174: reject report ranges wider than MAX_ATTENDANCE_RANGE_DAYS (400).
 */
function assertRangeWithinCap(startDate: string, endDate: string): void {
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  if (Number.isNaN(start) || Number.isNaN(end)) {
    throw new ValidationError('Invalid date range', [
      { field: 'startDate', rule: 'format', message: 'startDate/endDate must be YYYY-MM-DD' },
    ]);
  }
  const days = Math.floor((end - start) / 86_400_000) + 1;
  if (days > MAX_ATTENDANCE_RANGE_DAYS) {
    throw new ValidationError(`Date range must not exceed ${MAX_ATTENDANCE_RANGE_DAYS} days`, [
      {
        field: 'endDate',
        rule: 'maxRange',
        message: `Date range must not exceed ${MAX_ATTENDANCE_RANGE_DAYS} days`,
      },
    ]);
  }
}

/** PRC-M496: calendar date (YYYY-MM-DD) of `instant` in an IANA timezone. */
export function calendarDateInZone(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Resolves the institution/tenant IANA timezone used for attendance 'today' comparisons. */
export type AttendanceTimeZoneResolver = (
  tenantId: string,
  institutionId?: string,
) => string | Promise<string>;

/**
 * Result of recording bulk attendance.
 */
export interface BulkAttendanceResult {
  recorded: StudentAttendanceEntity[];
  updated: StudentAttendanceEntity[];
  errors: Array<{ studentId: string; message: string }>;
}

/**
 * Roster entry with optional existing attendance data.
 */
export interface RosterWithAttendance {
  studentId: string;
  studentName: string;
  enrollmentId: string;
  classId: string;
  gradeId: string;
  attendance?: {
    id: string;
    status: AttendanceStatus;
    comment: string | null;
  };
}

/**
 * Interface for publishing domain events (e.g., to Kafka).
 * Allows the service to be decoupled from the event infrastructure.
 */
export interface AttendanceEventPublisher {
  /**
   * Publish an absence threshold exceeded event.
   */
  publishAbsenceThresholdExceeded(event: AbsenceThresholdExceededEvent): Promise<void>;
  /**
   * X2 (D-UFG-04): students newly saved as ABSENT for the school's current local day.
   * Called off the write path (fire-and-forget); a failure never fails the write.
   */
  publishStudentsMarkedAbsent?(events: StudentMarkedAbsentEvent[]): Promise<void>;
}

/**
 * X2: payload for "student marked absent today". Ids and the date only (no names, no contacts).
 */
export interface StudentMarkedAbsentEvent {
  tenantId: string;
  studentId: string;
  institutionId: string;
  classId: string;
  date: string;
  attendanceId: string;
}

/**
 * Payload for the absence threshold exceeded event.
 */
export interface AbsenceThresholdExceededEvent {
  tenantId: string;
  studentId: string;
  institutionId: string;
  absenceCount: number;
  threshold: number;
  evaluationPeriodDays: number;
  evaluationStartDate: string;
  evaluationEndDate: string;
  recipientRoleIds: string[];
}

/**
 * PRC-M172: the authenticated caller of an attendance write. Routes pass `request.user`; the
 * class-ownership check runs whenever an actor is supplied. Internal/system callers that pass
 * no actor (tests, workers) keep the legacy unscoped behaviour.
 */
export type AttendanceWriteActor = {
  id?: string;
  sub?: string;
  roles?: unknown;
};

export interface AttendanceServiceOptions {
  /** Default 'UTC' (or ATTENDANCE_DEFAULT_TIMEZONE). */
  timeZone?: string | AttendanceTimeZoneResolver;
  /** Injectable clock for tests. */
  now?: () => Date;
  /**
   * PRC-M172: teacher-class assignment lookup for attendance writes. An injectable function
   * (Charter §32 — attendance does not own `staff_assignments`/`staff`, so it cannot query them
   * itself), mirroring gradebook's `StaffActiveAssignmentCheck` pattern.
   */
  classMembership?: AttendanceClassMembershipCheck | null;
  /** Defaults to `process.env.NODE_ENV`; production-like envs fail closed without membership. */
  nodeEnv?: string;
  /**
   * AIT-T06-008: academic-calendar holiday/break days (the PRC-M173 lookup). Student
   * attendance on such a day is refused (422 NON_SCHOOL_DAY) and percentages leave
   * rows on those days out. Omitted: every date is a school day (unchanged).
   */
  holidayLookup?: AttendanceHolidayLookup;
  /**
   * PRC-M496 (topic 12): tenant attendance settings (back-dating window). Omitted: no window
   * (unchanged behaviour).
   */
  settingsStore?: AttendanceSettingsStore;
  /**
   * X2 (F2): checks that a new `absenceAlertSmsTemplateId` names an SMS template of this tenant
   * (attendance does not own notification templates, so the check is injected). Omitted: any
   * UUID is accepted (unchanged behaviour).
   */
  validateAbsenceAlertTemplate?: AbsenceAlertTemplateCheck;
}

/** X2 (F2): true when `templateId` is an SMS template owned by `tenantId`. */
export type AbsenceAlertTemplateCheck = (tenantId: string, templateId: string) => Promise<boolean>;

/**
 * Service handling attendance business logic.
 */
export class AttendanceService {
  private readonly classMembership: AttendanceClassMembershipCheck | null;
  private readonly nodeEnv: string | undefined;

  constructor(
    private readonly repository: AttendanceRepository,
    private readonly eventPublisher?: AttendanceEventPublisher,
    private readonly options: AttendanceServiceOptions = {},
  ) {
    this.classMembership = options.classMembership ?? null;
    this.nodeEnv = 'nodeEnv' in options ? options.nodeEnv : process.env.NODE_ENV;
  }

  /**
   * PRC-M172: authorise an attendance write against `classId`.
   *  - Institution-wide roles (admin/principal/registrar/attendance_officer/...) bypass.
   *  - Otherwise the actor must be linked (`staff.user_id`) to a staff row with an active
   *    `staff_assignments` row for `classId`; no match -> 403 FORBIDDEN.
   *  - No membership lookup configured: fail closed (503) in production-like envs, no-op
   *    otherwise (dev/test convenience, mirrors gradebook's documented behaviour).
   */
  private async assertClassWriteScope(
    tenantId: string,
    actor: AttendanceWriteActor,
    classId: string,
  ): Promise<void> {
    if (hasInstitutionWideAttendanceWriteRole(actor.roles)) return;

    const membership = this.classMembership;
    if (!membership) {
      if (isProductionLike(this.nodeEnv)) {
        throw new AppError(
          'Attendance class-write scope lookup is not configured; attendance writes are unavailable',
          'SERVICE_UNAVAILABLE',
          503,
        );
      }
      return;
    }

    const principalIds = [actor.id, actor.sub].filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    );
    const staffIds = principalIds.length ? await membership(tenantId, classId, principalIds) : [];
    if (staffIds.length === 0) {
      throw new ForbiddenError('Forbidden: you are not an assigned teacher of this class');
    }
  }

  /**
   * PRC-M496: institution-local calendar date for "today" comparisons,
   * mirroring TimetableServiceOptions/ExaminationServiceOptions's
   * `localDate()` pattern exactly. Falls back to UTC on an invalid/unresolved
   * timezone.
   */
  private async localDate(tenantId: string, institutionId?: string): Promise<string> {
    const configured = this.options.timeZone;
    let zone =
      typeof configured === 'function'
        ? await configured(tenantId, institutionId)
        : (configured ?? process.env.ATTENDANCE_DEFAULT_TIMEZONE ?? 'UTC');
    try {
      Intl.DateTimeFormat('en-CA', { timeZone: zone });
    } catch {
      zone = 'UTC';
    }
    return calendarDateInZone(this.options.now?.() ?? new Date(), zone);
  }

  /** AIT-T06-008: holiday/break days in [fromDate, toDate]; empty without a lookup or institution. */
  private async nonSchoolDays(
    tenantId: string,
    institutionId: string | null | undefined,
    fromDate: string,
    toDate: string,
  ): Promise<Set<string>> {
    const lookup = this.options.holidayLookup;
    if (!lookup || !institutionId) return new Set();
    return lookup(tenantId, institutionId, fromDate, toDate);
  }

  /** AIT-T06-008: refuse student attendance for a holiday or break of the academic calendar. */
  private async assertSchoolDay(
    tenantId: string,
    institutionId: string,
    date: string,
  ): Promise<void> {
    const days = await this.nonSchoolDays(tenantId, institutionId, date, date);
    if (days.has(date)) {
      throw new AppError(
        `Attendance cannot be recorded for ${date}: the academic calendar marks it as a holiday or break.`,
        'NON_SCHOOL_DAY',
        422,
      );
    }
  }

  /**
   * X2: the tenant-local "today" used to decide which ABSENT marks publish an alert event, or
   * null when no absent-event publisher is wired (nothing to compute, behaviour unchanged).
   */
  private async absentAlertDay(tenantId: string, institutionId: string): Promise<string | null> {
    if (!this.eventPublisher?.publishStudentsMarkedAbsent) return null;
    return this.localDate(tenantId, institutionId);
  }

  /** X2: true when this save newly marks the student ABSENT for tenant-today. */
  private isNewAbsenceToday(
    today: string | null,
    date: string,
    saved: StudentAttendanceEntity,
    previousStatus: AttendanceStatus | null,
  ): boolean {
    return (
      today !== null &&
      date === today &&
      saved.status === AttendanceStatus.ABSENT &&
      previousStatus !== AttendanceStatus.ABSENT
    );
  }

  private absentEvent(
    tenantId: string,
    input: { institutionId: string; classId: string; date: string },
    saved: StudentAttendanceEntity,
  ): StudentMarkedAbsentEvent {
    return {
      tenantId,
      studentId: saved.studentId,
      institutionId: input.institutionId,
      classId: input.classId,
      date: input.date,
      attendanceId: saved.id,
    };
  }

  /**
   * X2: fire-and-forget publish; never awaited by the write and never throws into it. In
   * subject/period recording modes a student has several rows per day, so a student who already
   * had another ABSENT row that day is dropped (one alert per student per day).
   */
  private emitStudentsMarkedAbsent(events: StudentMarkedAbsentEvent[]): void {
    const publisher = this.eventPublisher;
    if (!publisher?.publishStudentsMarkedAbsent || events.length === 0) return;
    const run = async () => {
      const firstAbsences: StudentMarkedAbsentEvent[] = [];
      for (const event of events) {
        const sameDay = await this.repository.listStudentAttendanceByStudentDateRange(
          event.tenantId,
          event.studentId,
          event.date,
          event.date,
        );
        const alreadyAbsent = sameDay.some(
          (row) => row.id !== event.attendanceId && row.status === AttendanceStatus.ABSENT,
        );
        if (!alreadyAbsent) firstAbsences.push(event);
      }
      if (firstAbsences.length > 0) {
        await publisher.publishStudentsMarkedAbsent?.(firstAbsences);
      }
    };
    void Promise.resolve()
      .then(run)
      .catch(() => undefined);
  }

  /** Update op whose audit row is written only when the status changes (PRC-M168). */
  private auditedUpdateOp(
    id: string,
    status: AttendanceStatus,
    comment: string | null | undefined,
    recordedBy: string,
  ): AttendanceWriteOp {
    return {
      kind: 'update',
      id,
      data: { status, comment: comment ?? null, recordedBy },
      audit: {
        id: uuidv4(),
        previousStatus: null,
        newStatus: status,
        changedBy: recordedBy,
        changedAt: new Date(),
      },
      auditOnlyOnStatusChange: true,
    };
  }

  /**
   * Record attendance for a single student.
   *
   * Validates:
   * - Date is current or past within active academic period (Req 9.7)
   * - Recording mode matches institution configuration (Req 9.1)
   * - If a record already exists for the same student/date/period/subject,
   *   updates it and creates an audit trail (Req 9.6)
   */
  async recordStudentAttendance(
    tenantId: string,
    input: RecordStudentAttendanceInput,
    recordedBy: string,
    actor?: AttendanceWriteActor,
  ): Promise<StudentAttendanceEntity> {
    // PRC-M172: teacher must own the class, unless institution-wide or no actor supplied.
    if (actor) {
      await this.assertClassWriteScope(tenantId, actor, input.classId);
    }

    // Validate academic period is active
    const period = await this.repository.getAcademicPeriodById(tenantId, input.academicPeriodId);
    if (!period) {
      throw new NotFoundError(`Academic period '${input.academicPeriodId}' not found`);
    }
    if (period.status !== 'active') {
      throw new BusinessRuleError(
        `The referenced academic period is not currently active. ` +
          `Only active periods allow attendance operations.`,
      );
    }

    // Validate attendance date (Req 9.7)
    await this.validateAttendanceDate(
      input.date,
      period.startDate,
      period.endDate,
      tenantId,
      input.institutionId,
    );
    await this.assertSchoolDay(tenantId, input.institutionId, input.date);

    // Validate recording mode
    const config = await this.repository.getInstitutionAttendanceConfig(
      tenantId,
      input.institutionId,
    );
    // PRC-M169: an unconfigured institution records in the explicit default mode.
    this.validateRecordingMode(
      config?.recordingMode ?? DEFAULT_ATTENDANCE_RECORDING_MODE,
      input.subjectId,
      input.periodId,
    );

    // Check for existing record (Req 9.6 - update existing, maintain audit trail)
    const existing = await this.repository.findStudentAttendance(
      tenantId,
      input.studentId,
      input.classId,
      input.date,
      input.subjectId ?? null,
      input.periodId ?? null,
    );

    const absentDay = await this.absentAlertDay(tenantId, input.institutionId);

    if (existing) {
      // PRC-M168: update + audit row commit in one tenant transaction.
      const [updated] = await this.repository.applyStudentAttendanceWrites(tenantId, [
        this.auditedUpdateOp(
          existing.id,
          input.status as AttendanceStatus,
          input.comment,
          recordedBy,
        ),
      ]);
      if (updated && this.isNewAbsenceToday(absentDay, input.date, updated, existing.status)) {
        this.emitStudentsMarkedAbsent([this.absentEvent(tenantId, input, updated)]);
      }
      return updated!;
    }

    // Create new record
    const record = await this.repository.createStudentAttendance({
      id: uuidv4(),
      tenantId,
      studentId: input.studentId,
      institutionId: input.institutionId,
      classId: input.classId,
      academicPeriodId: input.academicPeriodId,
      date: input.date,
      subjectId: input.subjectId ?? null,
      periodId: input.periodId ?? null,
      status: input.status as AttendanceStatus,
      comment: input.comment ?? null,
      recordedBy,
    });

    if (this.isNewAbsenceToday(absentDay, input.date, record, null)) {
      this.emitStudentsMarkedAbsent([this.absentEvent(tenantId, input, record)]);
    }
    return record;
  }

  /**
   * Record attendance for an entire class (bulk operation).
   *
   * Validates date and recording mode once, then processes all records.
   */
  async recordBulkStudentAttendance(
    tenantId: string,
    input: RecordBulkStudentAttendanceInput,
    recordedBy: string,
    actor?: AttendanceWriteActor,
  ): Promise<BulkAttendanceResult> {
    // PRC-M172: teacher must own the class, unless institution-wide or no actor supplied.
    if (actor) {
      await this.assertClassWriteScope(tenantId, actor, input.classId);
    }

    // Validate academic period is active
    const period = await this.repository.getAcademicPeriodById(tenantId, input.academicPeriodId);
    if (!period) {
      throw new NotFoundError(`Academic period '${input.academicPeriodId}' not found`);
    }
    if (period.status !== 'active') {
      throw new BusinessRuleError(
        `The referenced academic period is not currently active. ` +
          `Only active periods allow attendance operations.`,
      );
    }

    // Validate attendance date (Req 9.7)
    await this.validateAttendanceDate(
      input.date,
      period.startDate,
      period.endDate,
      tenantId,
      input.institutionId,
    );
    await this.assertSchoolDay(tenantId, input.institutionId, input.date);

    // Validate recording mode
    const config = await this.repository.getInstitutionAttendanceConfig(
      tenantId,
      input.institutionId,
    );
    // PRC-M169: an unconfigured institution records in the explicit default mode.
    this.validateRecordingMode(
      config?.recordingMode ?? DEFAULT_ATTENDANCE_RECORDING_MODE,
      input.subjectId,
      input.periodId,
    );

    const result: BulkAttendanceResult = {
      recorded: [],
      updated: [],
      errors: [],
    };

    // PRC-M574: every record must belong to the class roster for this period and
    // date, so a client cannot post one class's students under another classId.
    const enrolled = new Set(
      (
        await this.repository.getClassRoster(
          tenantId,
          input.classId,
          input.academicPeriodId,
          input.date,
        )
      ).map((entry) => entry.studentId),
    );

    const absentDay = await this.absentAlertDay(tenantId, input.institutionId);
    const absentEvents: StudentMarkedAbsentEvent[] = [];

    // PRT-T01-3: read the class/date rows once and write every record in one
    // call (one transaction, a savepoint per record) instead of a lookup and a
    // write transaction per student. PRC-M168: a failing record is reported and
    // left unchanged. A student listed twice is written in a later round, so it
    // sees the earlier write, as the old one-at-a-time loop did.
    type Slot =
      | { kind: 'error'; studentId: string; message: string }
      | {
          kind: 'write';
          studentId: string;
          existing: StudentAttendanceEntity | null;
          op: AttendanceWriteOp;
          result?: AttendanceWriteResult;
        };
    let pending = input.records.map((record, index) => ({ record, index }));
    const slotAt: Slot[] = new Array<Slot>(input.records.length);
    while (pending.length > 0) {
      const seen = new Set<string>();
      const round: typeof pending = [];
      const later: typeof pending = [];
      for (const item of pending) {
        if (seen.has(item.record.studentId)) later.push(item);
        else {
          seen.add(item.record.studentId);
          round.push(item);
        }
      }
      const existingByStudent = new Map<string, StudentAttendanceEntity>();
      for (const row of await this.repository.listStudentAttendance(
        tenantId,
        input.classId,
        input.date,
      )) {
        if (
          (row.subjectId ?? null) === (input.subjectId ?? null) &&
          (row.periodId ?? null) === (input.periodId ?? null)
        ) {
          existingByStudent.set(row.studentId, row);
        }
      }
      const writes: Array<Extract<Slot, { kind: 'write' }>> = [];
      for (const { record, index } of round) {
        if (!enrolled.has(record.studentId)) {
          slotAt[index] = {
            kind: 'error',
            studentId: record.studentId,
            message: `Student is not enrolled in class '${input.classId}' for this period and date`,
          };
          continue;
        }
        const existing = existingByStudent.get(record.studentId) ?? null;
        const op: AttendanceWriteOp = existing
          ? this.auditedUpdateOp(
              existing.id,
              record.status as AttendanceStatus,
              record.comment,
              recordedBy,
            )
          : {
              kind: 'create',
              data: {
                id: uuidv4(),
                tenantId,
                studentId: record.studentId,
                institutionId: input.institutionId,
                classId: input.classId,
                academicPeriodId: input.academicPeriodId,
                date: input.date,
                subjectId: input.subjectId ?? null,
                periodId: input.periodId ?? null,
                status: record.status as AttendanceStatus,
                comment: record.comment ?? null,
                recordedBy,
              },
              audit: null,
            };
        const slot: Extract<Slot, { kind: 'write' }> = {
          kind: 'write',
          studentId: record.studentId,
          existing,
          op,
        };
        slotAt[index] = slot;
        writes.push(slot);
      }
      if (writes.length > 0) {
        let results: AttendanceWriteResult[];
        try {
          results = await this.repository.applyStudentAttendanceWritesEach(
            tenantId,
            writes.map((w) => w.op),
          );
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          results = writes.map(() => ({ error: new Error(message) }));
        }
        writes.forEach((w, i) => {
          w.result = results[i] ?? { error: new Error('Unknown error') };
        });
      }
      pending = later;
    }
    for (const slot of slotAt) {
      if (slot.kind === 'error') {
        result.errors.push({ studentId: slot.studentId, message: slot.message });
        continue;
      }
      const outcome = slot.result!;
      if ('error' in outcome) {
        result.errors.push({ studentId: slot.studentId, message: outcome.error.message });
        continue;
      }
      const saved = outcome.row;
      if (slot.existing) result.updated.push(saved);
      else result.recorded.push(saved);
      if (this.isNewAbsenceToday(absentDay, input.date, saved, slot.existing?.status ?? null)) {
        absentEvents.push(this.absentEvent(tenantId, input, saved));
      }
    }
    this.emitStudentsMarkedAbsent(absentEvents);
    return result;
  }

  /**
   * Record staff attendance.
   *
   * Validates:
   * - Date is valid (not future)
   * - If status is ON_LEAVE, leaveTypeId must be provided and valid
   * - If a record already exists for the same staff/date, updates it
   *
   * Requirement 9.2: Record staff attendance per date with configurable leave type categories.
   */
  async recordStaffAttendance(
    tenantId: string,
    input: RecordStaffAttendanceInput,
    recordedBy: string,
  ): Promise<StaffAttendanceEntity> {
    // Validate leave type if status is ON_LEAVE
    if (input.status === 'ON_LEAVE') {
      if (!input.leaveTypeId) {
        throw new ValidationError('Leave type is required when status is ON_LEAVE', [
          {
            field: 'leaveTypeId',
            rule: 'required',
            message: 'Leave type is required when status is ON_LEAVE',
          },
        ]);
      }

      // Validate leave type exists and is active
      const config = await this.repository.getInstitutionAttendanceConfig(
        tenantId,
        input.institutionId,
      );
      if (config) {
        const leaveType = config.leaveTypes.find(
          (lt) => lt.id === input.leaveTypeId && lt.isActive,
        );
        if (!leaveType) {
          throw new ValidationError('Invalid or inactive leave type', [
            {
              field: 'leaveTypeId',
              rule: 'invalid',
              message: 'The specified leave type does not exist or is inactive',
            },
          ]);
        }
      }
    }

    // Validate date is not in the future (PRC-M496: institution-local "today").
    const today = await this.localDate(tenantId, input.institutionId);
    if (input.date > today) {
      throw new BusinessRuleError(
        'Future attendance cannot be recorded. Please select the current date or a past date.',
      );
    }

    // Check for existing record
    const existing = await this.repository.findStaffAttendance(tenantId, input.staffId, input.date);

    if (existing) {
      const updated = await this.repository.updateStaffAttendance(existing.id, tenantId, {
        status: input.status,
        leaveTypeId: input.leaveTypeId ?? null,
        comment: input.comment ?? null,
        recordedBy,
      });
      return updated!;
    }

    // Create new record
    const record = await this.repository.createStaffAttendance({
      id: uuidv4(),
      tenantId,
      staffId: input.staffId,
      institutionId: input.institutionId,
      date: input.date,
      status: input.status,
      leaveTypeId: input.leaveTypeId ?? null,
      comment: input.comment ?? null,
      recordedBy,
    });

    return record;
  }

  /**
   * Get class roster with existing attendance data for a given date.
   *
   * Requirement 9.3: Pre-populate student list from current enrollment for
   * the active academic period, excluding students whose enrollment ended
   * before the attendance date.
   *
   * PRC-L275: with `slot` (subject/period-level recording) only that slot's marks are merged,
   * so another period's mark never pre-fills this one. Without `slot` the behaviour is unchanged.
   */
  async getClassRoster(
    tenantId: string,
    classId: string,
    academicPeriodId: string,
    date: string,
    slot?: { subjectId: string | null; periodId: string | null },
  ): Promise<RosterWithAttendance[]> {
    // Get enrolled students for the class
    const roster = await this.repository.getClassRoster(tenantId, classId, academicPeriodId, date);

    // Get existing attendance records for the date (only the requested slot's, when given)
    const existingRecords = (
      await this.repository.listStudentAttendance(tenantId, classId, date)
    ).filter(
      (r) =>
        !slot ||
        ((r.subjectId ?? null) === slot.subjectId && (r.periodId ?? null) === slot.periodId),
    );

    // Merge roster with existing attendance (indexed by studentId — PRC-M174)
    const byStudentId = new Map(existingRecords.map((r) => [r.studentId, r] as const));
    return roster.map((entry) => {
      const attendanceRecord = byStudentId.get(entry.studentId);
      return {
        ...entry,
        attendance: attendanceRecord
          ? {
              id: attendanceRecord.id,
              status: attendanceRecord.status,
              comment: attendanceRecord.comment,
            }
          : undefined,
      };
    });
  }

  /**
   * Get institution attendance configuration.
   */
  async getAttendanceConfig(
    tenantId: string,
    institutionId: string,
  ): Promise<InstitutionAttendanceConfig> {
    const config = await this.repository.getInstitutionAttendanceConfig(tenantId, institutionId);
    if (!config) {
      // PRC-M169 (topic 12): explicit defaults, flagged as not configured (no 501).
      return {
        institutionId,
        tenantId,
        recordingMode: DEFAULT_ATTENDANCE_RECORDING_MODE,
        leaveTypes: [],
        configured: false,
      };
    }
    return { ...config, configured: true };
  }

  /** PRC-M496: the tenant's attendance settings, or the explicit defaults (no window). */
  async getAttendanceSettings(tenantId: string) {
    const stored = this.options.settingsStore
      ? await this.options.settingsStore.get(tenantId)
      : null;
    return effectiveAttendanceSettings(tenantId, stored);
  }

  /**
   * PRC-M496: set (or clear with null) the tenant's back-dating window.
   * PRC-L054: and/or its on-track attendance threshold.
   */
  async updateAttendanceSettings(
    tenantId: string,
    input: {
      backdatingWindowDays?: number | null;
      onTrackAttendancePercent?: number;
      absenceAlertSmsTemplateId?: string | null;
    },
    actorId: string | null,
  ) {
    if (!this.options.settingsStore) {
      throw new AppError('Attendance settings are not available', 'SERVICE_UNAVAILABLE', 503);
    }
    // Fields left out of the request keep their stored value.
    const current = await this.options.settingsStore.get(tenantId);
    const onTrack = input.onTrackAttendancePercent ?? current?.onTrackAttendancePercent;
    // X2 (F2): a newly set template must be an SMS template of this tenant.
    const check = this.options.validateAbsenceAlertTemplate;
    if (typeof input.absenceAlertSmsTemplateId === 'string' && check) {
      if (!(await check(tenantId, input.absenceAlertSmsTemplateId))) {
        throw new ValidationError(
          'absenceAlertSmsTemplateId must name an SMS template of this tenant',
          [
            {
              field: 'absenceAlertSmsTemplateId',
              rule: 'sms_template',
              message: 'Not an SMS notification template of this tenant',
            },
          ],
        );
      }
    }
    // X2: undefined keeps the stored template, null clears it (alerts off).
    const absenceTemplate =
      input.absenceAlertSmsTemplateId === undefined
        ? (current?.absenceAlertSmsTemplateId ?? null)
        : input.absenceAlertSmsTemplateId;
    const saved = await this.options.settingsStore.put({
      tenantId,
      backdatingWindowDays:
        input.backdatingWindowDays === undefined
          ? (current?.backdatingWindowDays ?? null)
          : input.backdatingWindowDays,
      ...(onTrack === undefined ? {} : { onTrackAttendancePercent: onTrack }),
      absenceAlertSmsTemplateId: absenceTemplate,
      updatedAt: (this.options.now?.() ?? new Date()).toISOString(),
      updatedBy: actorId,
    });
    return effectiveAttendanceSettings(tenantId, saved);
  }

  /**
   * Validate that the attendance date is current or past within the active academic period.
   *
   * Requirement 9.7: Accept only the current date or past dates within the active
   * academic period. Reject future dates with an error message.
   *
   * PRC-M496: "current date" is evaluated in the institution's local
   * timezone (via `tenantId`/`institutionId`), not naive UTC — e.g. a
   * 23:30 UTC instant on `2026-09-13` is already `2026-09-14` in
   * `Asia/Kolkata` and must be accepted as "today" for that institution.
   * `tenantId`/`institutionId` are optional so existing direct unit-test
   * call sites that pass only (date, periodStart, periodEnd) keep working
   * against the UTC default.
   *
   * @throws BusinessRuleError if date is in the future or outside the academic period
   */
  async validateAttendanceDate(
    date: string,
    periodStart: Date,
    periodEnd: Date,
    tenantId?: string,
    institutionId?: string,
  ): Promise<void> {
    const today = tenantId
      ? await this.localDate(tenantId, institutionId)
      : calendarDateInZone(this.options.now?.() ?? new Date(), 'UTC');

    // Reject future dates
    if (date > today) {
      throw new BusinessRuleError(
        'Future attendance cannot be recorded. Please select the current date or a past date.',
      );
    }

    // PRC-M496 (topic 12): the tenant's back-dating window, counted back from its today.
    if (tenantId && this.options.settingsStore) {
      const settings = await this.options.settingsStore.get(tenantId);
      const window = settings?.backdatingWindowDays;
      if (typeof window === 'number') {
        const earliest = new Date(`${today}T00:00:00Z`);
        earliest.setUTCDate(earliest.getUTCDate() - window);
        const earliestDate = earliest.toISOString().slice(0, 10);
        if (date < earliestDate) {
          throw new BusinessRuleError(
            `Attendance older than ${window} day(s) cannot be recorded. ` +
              `The earliest date allowed today is ${earliestDate}.`,
          );
        }
      }
    }

    // Validate date is within academic period bounds
    const attendanceDate = new Date(date + 'T00:00:00Z');
    const periodStartDate = new Date(periodStart);
    periodStartDate.setUTCHours(0, 0, 0, 0);
    const periodEndDate = new Date(periodEnd);
    periodEndDate.setUTCHours(0, 0, 0, 0);

    if (attendanceDate < periodStartDate) {
      throw new BusinessRuleError(
        `Attendance date ${date} is before the academic period start date. ` +
          `The active period starts on ${periodStartDate.toISOString().slice(0, 10)}.`,
      );
    }

    if (attendanceDate > periodEndDate) {
      throw new BusinessRuleError(
        `Attendance date ${date} is after the academic period end date. ` +
          `The active period ends on ${periodEndDate.toISOString().slice(0, 10)}.`,
      );
    }
  }

  /**
   * Validate that the recording mode matches the institution configuration.
   *
   * - class-level: no subjectId or periodId required
   * - subject-level: subjectId required
   * - period-level: periodId required
   */
  validateRecordingMode(mode: RecordingMode, subjectId?: string, periodId?: string): void {
    const errors: FieldError[] = [];

    switch (mode) {
      case 'subject':
        if (!subjectId) {
          errors.push({
            field: 'subjectId',
            rule: 'required',
            message: 'Subject is required for subject-level attendance recording',
          });
        }
        break;
      case 'period':
        if (!periodId) {
          errors.push({
            field: 'periodId',
            rule: 'required',
            message: 'Period is required for period-level attendance recording',
          });
        }
        break;
      case 'class':
        // No additional fields required for class-level recording
        break;
    }

    if (errors.length > 0) {
      throw new ValidationError(`Recording mode '${mode}' requires additional fields`, errors);
    }
  }

  /**
   * Calculate attendance percentage for a student, class, or institution
   * within a configurable date range.
   *
   * Requirement 9.4: Calculate attendance percentages per student, class, and
   * institution for configurable date ranges, rounded to two decimal places.
   *
   * @param tenantId - Tenant context
   * @param query - Query parameters specifying scope and date range
   * @returns Attendance percentage result rounded to 2 decimal places
   */
  async calculateAttendancePercentage(
    tenantId: string,
    query: AttendancePercentageQuery,
  ): Promise<AttendancePercentageResult> {
    // Validate query parameters
    if (query.scope === 'student' && (!query.studentId || !query.classId)) {
      throw new ValidationError('Student scope requires studentId and classId', [
        ...(!query.studentId
          ? [
              {
                field: 'studentId',
                rule: 'required',
                message: 'studentId is required for student scope',
              },
            ]
          : []),
        ...(!query.classId
          ? [
              {
                field: 'classId',
                rule: 'required',
                message: 'classId is required for student scope',
              },
            ]
          : []),
      ]);
    }
    if (query.scope === 'class' && !query.classId) {
      throw new ValidationError('Class scope requires classId', [
        { field: 'classId', rule: 'required', message: 'classId is required for class scope' },
      ]);
    }
    if (query.scope === 'institution' && !query.institutionId) {
      throw new ValidationError('Institution scope requires institutionId', [
        {
          field: 'institutionId',
          rule: 'required',
          message: 'institutionId is required for institution scope',
        },
      ]);
    }

    if (query.startDate > query.endDate) {
      throw new ValidationError('startDate must be before or equal to endDate', [
        {
          field: 'startDate',
          rule: 'range',
          message: 'startDate must be before or equal to endDate',
        },
      ]);
    }

    assertRangeWithinCap(query.startDate, query.endDate);

    // AIT-T06-008: rows on holiday/break days of the academic calendar do not count.
    let excludeDates: string[] = [];
    if (this.options.holidayLookup) {
      const institutionId =
        query.institutionId ??
        (query.classId
          ? await this.repository.findClassInstitutionId(tenantId, query.classId)
          : null);
      excludeDates = [
        ...(await this.nonSchoolDays(tenantId, institutionId, query.startDate, query.endDate)),
      ];
    }

    // PRC-M174: aggregated in SQL (GROUP BY student, status); no raw rows in memory.
    const buckets = await this.repository.countStudentAttendanceByStatus(tenantId, {
      ...query,
      excludeDates,
    });

    type Tally = {
      p: number;
      a: number;
      e: number;
      l: number;
      ed: number;
      total: number;
      /** PRC-L275 / topic 12: day credits and counted student-days. */
      days: AttendanceDayTotals;
    };
    const empty = (): Tally => ({
      p: 0,
      a: 0,
      e: 0,
      l: 0,
      ed: 0,
      total: 0,
      days: { attendedDays: 0, countedDays: 0 },
    });
    const overall = empty();
    const byStudent = new Map<string, Tally>();
    // Per student-day: credit sum and count of non-excused marks.
    const dayMarks = new Map<string, { studentId: string; credit: number; marks: number }>();
    for (const b of buckets) {
      const t = byStudent.get(b.studentId) ?? empty();
      for (const target of [t, overall]) {
        target.total += b.count;
        if (b.status === AttendanceStatus.PRESENT) target.p += b.count;
        else if (b.status === AttendanceStatus.ABSENT) target.a += b.count;
        else if (b.status === AttendanceStatus.EXCUSED) target.e += b.count;
        else if (b.status === AttendanceStatus.LATE) target.l += b.count;
        else if (b.status === AttendanceStatus.EARLY_DEPARTURE) target.ed += b.count;
      }
      byStudent.set(b.studentId, t);
      const credit = attendanceMarkCredit(b.status);
      if (credit === null) continue;
      const key = `${b.studentId}\u0000${b.date}`;
      const day = dayMarks.get(key) ?? { studentId: b.studentId, credit: 0, marks: 0 };
      day.credit += credit * b.count;
      day.marks += b.count;
      dayMarks.set(key, day);
    }
    for (const day of dayMarks.values()) {
      if (day.marks === 0) continue;
      const dayCredit = day.credit / day.marks;
      for (const target of [byStudent.get(day.studentId)!, overall]) {
        target.days.attendedDays += dayCredit;
        target.days.countedDays += 1;
      }
    }

    const totalRecords = overall.total;

    if (totalRecords === 0) {
      return {
        scope: query.scope,
        totalRecords: 0,
        presentCount: 0,
        absentCount: 0,
        excusedCount: 0,
        lateCount: 0,
        earlyDepartureCount: 0,
        attendancePercentage: 0,
        absencePercentage: 0,
        studentRows: [],
      };
    }

    const presentCount = overall.p;
    const absentCount = overall.a;
    const excusedCount = overall.e;
    const lateCount = overall.l;
    const earlyDepartureCount = overall.ed;

    // PRC-L275: the topic 12 rate (day level, EXCUSED out of the denominator, EARLY_DEPARTURE
    // 0.5 per G-919); 0 when no day counts. The counts above stay counts of marks, and the
    // absence percentage stays the share of ABSENT marks.
    const attendancePercentage = attendanceRatePercent(overall.days) ?? 0;
    const absencePercentage = Math.round((absentCount / totalRecords) * 10000) / 100;

    const studentRows = [...byStudent.entries()].map(([studentId, t]) => ({
      studentId,
      totalRecords: t.total,
      presentCount: t.p,
      absentCount: t.a,
      lateCount: t.l,
      excusedCount: t.e,
      earlyDepartureCount: t.ed,
      attendancePercentage: attendanceRatePercent(t.days) ?? 0,
    }));

    return {
      scope: query.scope,
      totalRecords,
      presentCount,
      absentCount,
      excusedCount,
      lateCount,
      earlyDepartureCount,
      attendancePercentage,
      absencePercentage,
      studentRows,
    };
  }

  /**
   * Daily attendance rows for one student in a date range (G-914 heatmap).
   * Does not require classId — unlike {@link calculateAttendancePercentage}.
   */
  async listStudentAttendanceInRange(
    tenantId: string,
    studentId: string,
    startDate: string,
    endDate: string,
  ): Promise<StudentAttendanceEntity[]> {
    assertRangeWithinCap(startDate, endDate);
    return this.repository.listStudentAttendanceByStudentDateRange(
      tenantId,
      studentId,
      startDate,
      endDate,
    );
  }

  /**
   * Check if a student's absence count exceeds the configured threshold
   * within the evaluation period.
   *
   * Requirement 9.5: IF a student's absence count exceeds a configurable threshold
   * within a configurable evaluation period, THEN trigger an alert notification
   * via the Notification_Service to recipients designated by role assignment.
   *
   * @param tenantId - Tenant context
   * @param studentId - Student to check
   * @param institutionId - Institution context
   * @returns Threshold check result indicating whether threshold was exceeded
   */
  async checkAbsenceThreshold(
    tenantId: string,
    studentId: string,
    institutionId: string,
  ): Promise<ThresholdCheckResult> {
    const config = await this.repository.getAbsenceThresholdConfig(tenantId, institutionId);

    if (!config) {
      // No threshold configured — return not exceeded with defaults
      return {
        exceeded: false,
        absenceCount: 0,
        threshold: 0,
        evaluationPeriodDays: 0,
        studentId,
        institutionId,
        configured: false,
      };
    }

    // Calculate the evaluation period date range
    const endDate = new Date();
    endDate.setUTCHours(0, 0, 0, 0);
    const startDate = new Date(endDate);
    startDate.setUTCDate(startDate.getUTCDate() - config.evaluationPeriodDays);

    const startDateStr = startDate.toISOString().split('T')[0]!;
    const endDateStr = endDate.toISOString().split('T')[0]!;

    const absenceCount = await this.repository.countStudentAbsences(
      tenantId,
      studentId,
      institutionId,
      startDateStr,
      endDateStr,
    );

    const exceeded = absenceCount > config.threshold;

    // If threshold exceeded, publish Kafka event for notification
    if (exceeded && this.eventPublisher) {
      await this.eventPublisher.publishAbsenceThresholdExceeded({
        tenantId,
        studentId,
        institutionId,
        absenceCount,
        threshold: config.threshold,
        evaluationPeriodDays: config.evaluationPeriodDays,
        evaluationStartDate: startDateStr,
        evaluationEndDate: endDateStr,
        recipientRoleIds: config.recipientRoleIds,
      });
    }

    return {
      exceeded,
      absenceCount,
      threshold: config.threshold,
      evaluationPeriodDays: config.evaluationPeriodDays,
      studentId,
      institutionId,
      configured: true,
    };
  }

  /**
   * Get audit trail entries for a specific attendance record.
   *
   * Requirement 9.6: Maintain an audit trail of changes with previous status value.
   */
  async getAttendanceAuditTrail(
    attendanceId: string,
    tenantId?: string,
  ): Promise<
    Array<{ previousStatus: string | null; newStatus: string; changedBy: string; changedAt: Date }>
  > {
    const entries = await this.repository.getAuditEntriesForAttendance(attendanceId, tenantId);
    return entries.map((e) => ({
      previousStatus: e.previousStatus,
      newStatus: e.newStatus,
      changedBy: e.changedBy,
      changedAt: e.changedAt,
    }));
  }
}

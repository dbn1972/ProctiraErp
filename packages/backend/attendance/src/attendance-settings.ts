/**
 * PRC-M496 (topic 12, Option A): tenant attendance settings, starting with the back-dating
 * window. Stored in the tenant-scoped `control_plane_documents` store (collection
 * `attendance.settings`, FORCE RLS on tenant_id) through PgDocumentCollection; no new table.
 *
 * Default: no window (`backdatingWindowDays: null`), which is the behaviour before the setting
 * existed. With a window of N days, a mark dated before (tenant today − N days) is refused.
 */
import {
  assertInMemoryFallbackAllowed,
  assertPostgresRepositoryAvailable,
  getSharedPgPool,
  PgDocumentCollection,
  type PgPoolWithConnect,
  type PgQueryable,
} from '@proctira/database';

/** Upper bound for the window (one year, the same cap as attendance range reports). */
export const MAX_BACKDATING_WINDOW_DAYS = 366;

/**
 * PRC-L054: attendance % at or above which a student reads "on track". Default 90, the value
 * the student profile used before the setting existed.
 */
export const DEFAULT_ON_TRACK_ATTENDANCE_PERCENT = 90;

export interface AttendanceSettingsRecord {
  tenantId: string;
  /** Days before the tenant's today that a mark may still be recorded; null = no window. */
  backdatingWindowDays: number | null;
  /** PRC-L054: on-track attendance threshold (0-100); absent = the default. */
  onTrackAttendancePercent?: number;
  /**
   * X2 (D-UFG-05): SMS template (owned by the tenant) for "student marked absent today"
   * alerts to linked guardians. Absent or null = alerts off (the default).
   */
  absenceAlertSmsTemplateId?: string | null;
  updatedAt: string;
  updatedBy: string | null;
}

export interface AttendanceSettingsStore {
  get(tenantId: string): Promise<AttendanceSettingsRecord | null>;
  put(record: AttendanceSettingsRecord): Promise<AttendanceSettingsRecord>;
}

export class InMemoryAttendanceSettingsStore implements AttendanceSettingsStore {
  private readonly records = new Map<string, AttendanceSettingsRecord>();
  async get(tenantId: string): Promise<AttendanceSettingsRecord | null> {
    return this.records.get(tenantId) ?? null;
  }
  async put(record: AttendanceSettingsRecord): Promise<AttendanceSettingsRecord> {
    this.records.set(record.tenantId, { ...record });
    return record;
  }
}

export class PgAttendanceSettingsStore implements AttendanceSettingsStore {
  private readonly docs: PgDocumentCollection<AttendanceSettingsRecord>;
  constructor(pool: PgPoolWithConnect | PgQueryable) {
    this.docs = new PgDocumentCollection<AttendanceSettingsRecord>(pool, 'attendance.settings', {
      reviveDates: false,
    });
  }
  async get(tenantId: string): Promise<AttendanceSettingsRecord | null> {
    const doc = await this.docs.get(tenantId, { tenantId });
    return doc && doc.tenantId === tenantId ? doc : null;
  }
  async put(record: AttendanceSettingsRecord): Promise<AttendanceSettingsRecord> {
    return this.docs.put(record.tenantId, record, record.tenantId);
  }
}

/** The stored settings, or the explicit defaults (no window). */
export function effectiveAttendanceSettings(
  tenantId: string,
  stored: AttendanceSettingsRecord | null,
): AttendanceSettingsRecord & {
  configured: boolean;
  onTrackAttendancePercent: number;
  absenceAlertSmsTemplateId: string | null;
} {
  if (stored) {
    return {
      ...stored,
      onTrackAttendancePercent:
        stored.onTrackAttendancePercent ?? DEFAULT_ON_TRACK_ATTENDANCE_PERCENT,
      absenceAlertSmsTemplateId: stored.absenceAlertSmsTemplateId ?? null,
      configured: true,
    };
  }
  return {
    tenantId,
    backdatingWindowDays: null,
    onTrackAttendancePercent: DEFAULT_ON_TRACK_ATTENDANCE_PERCENT,
    absenceAlertSmsTemplateId: null,
    updatedAt: new Date(0).toISOString(),
    updatedBy: null,
    configured: false,
  };
}

/** Postgres when DATABASE_URL is set (shared pool), else in-memory (dev / tests). */
export function createAttendanceSettingsStore(
  databaseUrl: string | undefined = process.env['DATABASE_URL'],
): AttendanceSettingsStore {
  if (databaseUrl?.trim()) {
    const pool = getSharedPgPool(databaseUrl);
    assertPostgresRepositoryAvailable('attendance.settings', pool);
    return new PgAttendanceSettingsStore(pool);
  }
  assertInMemoryFallbackAllowed('attendance');
  return new InMemoryAttendanceSettingsStore();
}

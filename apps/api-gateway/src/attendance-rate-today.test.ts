/**
 * PRC-M008: one attendance-rate definition (topic 12) and the tenant's 'today' on every
 * gateway rollup. Before the fix the directory and overview used the database CURRENT_DATE
 * (UTC) and a per-row PRESENT/LATE share with EXCUSED in the denominator.
 */
import { describe, expect, it } from 'vitest';

import { loadInstitutionDirectoryContext } from './institution-directory.js';
import { loadInstitutionOverview } from './institution-overview.js';
import { tenantAttendanceWindow } from './tenant-timezone.js';

const TENANT = '00000000-0000-4000-8000-00000000a601';
const SCHOOL = '00000000-0000-4000-8000-00000000a651';

function recordingDb(attendanceRow: Record<string, unknown>) {
  const calls: { sql: string; params: unknown[] }[] = [];
  return {
    calls,
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      if (sql.includes('to_regclass')) return { rows: [{ reg: String(params[0] ?? '') }] };
      if (sql.includes('FROM institutions')) return { rows: [{ custom_data: {} }] };
      if (sql.includes('FROM student_attendance') && sql.includes('day_credit')) {
        return { rows: [attendanceRow] };
      }
      return { rows: [] };
    },
  };
}

describe('PRC-M008 tenant attendance window', () => {
  it("uses the tenant's calendar day, not UTC", async () => {
    // 20:00 UTC on 30 Nov is already 1 Dec in India.
    const window = await tenantAttendanceWindow(
      async () => 'Asia/Kolkata',
      TENANT,
      new Date('2026-11-30T20:00:00Z'),
    );
    expect(window).toEqual({ today: '2026-12-01', windowStart: '2026-11-02' });
  });
});

describe('PRC-M008 directory and overview share the topic 12 formula', () => {
  it('directory: per-school rate is day level with EXCUSED excluded, on the tenant day', async () => {
    const db = recordingDb({ id: SCHOOL, attended_days: 3, counted_days: 4 });
    const context = await loadInstitutionDirectoryContext(TENANT, db, '2026-12-01');
    expect(context.schools[SCHOOL]?.attendancePercent).toBe(75);
    const attendanceCalls = db.calls.filter((c) => c.sql.includes('student_attendance'));
    expect(attendanceCalls.length).toBeGreaterThan(0);
    for (const call of db.calls) {
      expect(call.sql).not.toContain('CURRENT_DATE');
    }
    for (const call of attendanceCalls.filter((c) => !c.sql.includes('to_regclass'))) {
      expect(call.params).toContain('2026-12-01');
    }
    const rate = attendanceCalls.find((c) => c.sql.includes('day_credit'));
    expect(rate?.sql).toContain("WHEN 'EXCUSED' THEN NULL");
    expect(rate?.sql).toMatch(/GROUP BY s\.id, s\.student_id, s\.date/);
  });

  it('overview: 30-day window ending on the tenant day, same formula', async () => {
    const db = recordingDb({ attended_days: 18, counted_days: 20 });
    const overview = await loadInstitutionOverview(TENANT, SCHOOL, db, {
      today: '2026-12-01',
      windowStart: '2026-11-02',
    });
    expect(overview?.attendancePercent).toBe(90);
    for (const call of db.calls) {
      expect(call.sql).not.toContain('CURRENT_DATE');
    }
    const rate = db.calls.find((c) => c.sql.includes('day_credit'));
    expect(rate?.params).toEqual([TENANT, SCHOOL, '2026-11-02', '2026-12-01']);
    expect(rate?.sql).toContain("WHEN 'EXCUSED' THEN NULL");
    expect(rate?.sql).toMatch(/GROUP BY s\.student_id, s\.date/);
  });
});

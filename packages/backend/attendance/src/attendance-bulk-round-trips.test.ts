/**
 * PRT-T01-3 — bulk class attendance must not do sequential per-student round
 * trips and transactions. A 25-student class took 537-733 ms at idle and p95
 * ~2 s at 0.3x load in the T1 lane (SLO: p95 <= 1 s). The existing rows are read
 * once and the writes go in one call; PRC-M168 per-student failure semantics
 * stay: a failing record is reported and left unchanged, the others persist.
 */
import { describe, expect, it } from 'vitest';
import type { AttendanceWriteOp, StudentAttendanceEntity } from './attendance-repository.js';
import { AttendanceService } from './attendance-service.js';
import { InMemoryAttendanceRepository } from './in-memory-repository.js';
const TENANT_ID = '00000000-0000-4000-8000-0000000000aa';
const INSTITUTION_ID = '11111111-1111-4111-8111-111111111111';
const CLASS_ID = '22222222-2222-4222-8222-222222222222';
const PERIOD_ID = '55555555-5555-4555-8555-555555555555';
const NOW = new Date('2026-11-10T06:00:00Z');
const TODAY = '2026-11-10';
const student = (i: number) => `33333333-3333-4333-8333-${String(i).padStart(12, '0')}`;
/** Counts per-record repository calls; can fail the write of one student. */
class CountingRepository extends InMemoryAttendanceRepository {
  finds = 0;
  singleCreates = 0;
  singleWriteBatches = 0;
  eachBatches: AttendanceWriteOp[][] = [];
  failStudentId: string | null = null;
  override async findStudentAttendance(
    ...args: Parameters<InMemoryAttendanceRepository['findStudentAttendance']>
  ) {
    this.finds += 1;
    return super.findStudentAttendance(...args);
  }
  override async createStudentAttendance(
    data: Omit<StudentAttendanceEntity, 'createdAt' | 'updatedAt'>,
  ) {
    this.singleCreates += 1;
    return super.createStudentAttendance(data);
  }
  override async applyStudentAttendanceWrites(tenantId: string, ops: AttendanceWriteOp[]) {
    this.singleWriteBatches += 1;
    return super.applyStudentAttendanceWrites(tenantId, ops);
  }
  override async applyStudentAttendanceWritesEach(tenantId: string, ops: AttendanceWriteOp[]) {
    this.eachBatches.push(ops);
    return super.applyStudentAttendanceWritesEach(tenantId, ops, (op) => {
      const studentId = op.kind === 'create' ? op.data.studentId : this.studentOf(op.id);
      if (studentId === this.failStudentId) throw new Error('injected write failure');
    });
  }
  private studentOf(id: string): string | undefined {
    return (
      this as unknown as { studentAttendance: StudentAttendanceEntity[] }
    ).studentAttendance.find((r) => r.id === id)?.studentId;
  }
}
function setup() {
  const repository = new CountingRepository();
  repository.addAcademicPeriod({
    id: PERIOD_ID,
    tenantId: TENANT_ID,
    name: 'AY 2026-27',
    startDate: new Date('2026-04-01'),
    endDate: new Date('2027-03-31'),
    status: 'active',
  });
  for (let i = 0; i < 25; i += 1) {
    repository.addRosterEntry({
      studentId: student(i),
      studentName: `Student ${i}`,
      enrollmentId: `enr-${i}`,
      classId: CLASS_ID,
      gradeId: 'grade-1',
    });
  }
  const service = new AttendanceService(repository, undefined, {
    timeZone: 'Asia/Kolkata',
    now: () => NOW,
  });
  return { service, repository };
}
function bulk(records: Array<{ studentId: string; status: string }>) {
  return {
    institutionId: INSTITUTION_ID,
    classId: CLASS_ID,
    academicPeriodId: PERIOD_ID,
    date: TODAY,
    records,
  } as Parameters<AttendanceService['recordBulkStudentAttendance']>[1];
}
describe('PRT-T01-3 bulk attendance round trips', () => {
  it('a 25-student class: no per-student lookup or write; one batched write call', async () => {
    const { service, repository } = setup();
    const first = await service.recordBulkStudentAttendance(
      TENANT_ID,
      bulk(Array.from({ length: 25 }, (_, i) => ({ studentId: student(i), status: 'PRESENT' }))),
      'teacher-1',
    );
    expect(first.recorded).toHaveLength(25);
    expect(first.errors).toEqual([]);
    // Re-submit: 10 change to ABSENT, all 25 are updates.
    const second = await service.recordBulkStudentAttendance(
      TENANT_ID,
      bulk(
        Array.from({ length: 25 }, (_, i) => ({
          studentId: student(i),
          status: i < 10 ? 'ABSENT' : 'PRESENT',
        })),
      ),
      'teacher-1',
    );
    expect(second.updated).toHaveLength(25);
    expect(second.recorded).toEqual([]);
    expect(repository.finds).toBe(0);
    expect(repository.singleCreates).toBe(0);
    expect(repository.singleWriteBatches).toBe(0);
    expect(repository.eachBatches.map((b) => b.length)).toEqual([25, 25]);
    expect(repository.eachBatches[1]!.every((op) => op.kind === 'update' && op.audit)).toBe(true);
    const rows = await repository.listStudentAttendance(TENANT_ID, CLASS_ID, TODAY);
    expect(rows.filter((r) => r.status === 'ABSENT')).toHaveLength(10);
  });
  it('PRC-M168: one failing record is reported and unchanged; the rest persist', async () => {
    const { service, repository } = setup();
    await service.recordBulkStudentAttendance(
      TENANT_ID,
      bulk([0, 1, 2].map((i) => ({ studentId: student(i), status: 'PRESENT' }))),
      'teacher-1',
    );
    repository.failStudentId = student(1);
    const result = await service.recordBulkStudentAttendance(
      TENANT_ID,
      bulk([0, 1, 2, 3].map((i) => ({ studentId: student(i), status: 'ABSENT' }))),
      'teacher-1',
    );
    expect(result.errors).toEqual([{ studentId: student(1), message: 'injected write failure' }]);
    expect(result.updated.map((r) => r.studentId)).toEqual([student(0), student(2)]);
    expect(result.recorded.map((r) => r.studentId)).toEqual([student(3)]);
    const rows = await repository.listStudentAttendance(TENANT_ID, CLASS_ID, TODAY);
    const byStudent = new Map(rows.map((r) => [r.studentId, r.status]));
    expect(byStudent.get(student(1))).toBe('PRESENT');
    expect(byStudent.get(student(0))).toBe('ABSENT');
    expect(byStudent.get(student(3))).toBe('ABSENT');
  });
});

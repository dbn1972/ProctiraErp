/**
 * PRC-M231 — exam sessions are tied to the shared rooms table, on a real,
 * migrated Postgres (runtime app role, RLS enforced).
 *
 * exam_sessions.room_id is free text, so one room typed as its code in one
 * session and as its rooms.id in another was two rooms to the clash check and
 * to 267's exclusion. db/sql/377 adds room_ref_id (tenant FK to rooms) and an
 * exclusion on it; PgExamOpsStore resolves room_id to the room by id or code.
 *
 * Fails closed when CI=true or REQUIRE_LIVE_TESTS=1 and DATABASE_URL is unset (W3-TEST-03).
 */
import { randomUUID } from 'node:crypto';
import {
  closeSharedPgPools,
  getSharedPgPool,
  withPgTenant,
  type PgPoolWithConnect,
} from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgExamOpsStore, type ExamSessionRecord } from './ops-store.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'exam-session-room-ref.live.test' });

describe.skipIf(!DATABASE_URL)('PRC-M231 exam session room reference (live)', () => {
  let pool: PgPoolWithConnect;
  let store: PgExamOpsStore;

  beforeAll(() => {
    pool = getSharedPgPool(DATABASE_URL) as PgPoolWithConnect;
    store = new PgExamOpsStore(pool);
  });

  afterAll(async () => {
    await closeSharedPgPools();
  });

  /** A tenant with one institution and one room; returns the room id and code. */
  async function seedRoom() {
    const tenantId = randomUUID();
    const areaId = randomUUID();
    const institutionId = randomUUID();
    const roomId = randomUUID();
    const suffix = randomUUID().slice(0, 8);
    const code = `HALL-${suffix}`;
    await ensurePgTestTenant(pool, tenantId);
    await withPgTenant(pool, tenantId, async (client) => {
      await client.query(
        `INSERT INTO geographic_areas (id, tenant_id, name, code, level, parent_id, path, lft, rgt)
         VALUES ($1, $2, 'Root', $3, 0, NULL, '/', 1, 2)`,
        [areaId, tenantId, `R-${suffix}`],
      );
      await client.query(
        `INSERT INTO institutions (id, tenant_id, name, code, area_id, type, sector, ownership)
         VALUES ($1, $2, 'M231 School', $3, $4, 'SCHOOL', 'PUBLIC', 'GOVERNMENT')`,
        [institutionId, tenantId, `I-${suffix}`, areaId],
      );
      await client.query(
        `INSERT INTO rooms (id, tenant_id, institution_id, code, name) VALUES ($1, $2, $3, $4, 'Hall')`,
        [roomId, tenantId, institutionId, code],
      );
    });
    return { tenantId, roomId, code };
  }

  function session(tenantId: string, roomId: string, start: string, end: string) {
    const now = new Date();
    return {
      id: randomUUID(),
      tenantId,
      examinationId: randomUUID(),
      subjectId: randomUUID(),
      date: '2026-11-03',
      startTime: start,
      endTime: end,
      roomId,
      centerId: null,
      createdAt: now,
      updatedAt: now,
    } satisfies ExamSessionRecord;
  }

  it('a session booked by room code is linked to the rooms row', async () => {
    const { tenantId, roomId, code } = await seedRoom();
    const outcome = await store.createSessionGuarded(session(tenantId, code, '09:00', '10:00'));
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.session.roomId).toBe(code);
      expect(outcome.session.roomRefId).toBe(roomId);
    }
  });

  it('the same room by id and by code clashes (guarded path)', async () => {
    const { tenantId, roomId, code } = await seedRoom();
    const first = await store.createSessionGuarded(session(tenantId, code, '09:00', '11:00'));
    expect(first.ok).toBe(true);
    const second = await store.createSessionGuarded(session(tenantId, roomId, '10:00', '12:00'));
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.conflicts[0]).toMatchObject({ kind: 'room_overlap', roomId });
    }
  });

  it('a writer that skips the lock cannot book one room under two spellings (23P01)', async () => {
    const { tenantId, roomId, code } = await seedRoom();
    const insert = (s: ExamSessionRecord, ref: string) =>
      withPgTenant(pool, tenantId, (client) =>
        client.query(
          `INSERT INTO exam_sessions
             (id, tenant_id, examination_id, subject_id, session_date, start_time, end_time, room_id, room_ref_id)
           VALUES ($1, $2, $3, $4, $5::date, $6::time, $7::time, $8, $9)`,
          [
            s.id,
            s.tenantId,
            s.examinationId,
            s.subjectId,
            s.date,
            s.startTime,
            s.endTime,
            s.roomId,
            ref,
          ],
        ),
      );
    await insert(session(tenantId, code, '09:00', '11:00'), roomId);
    await expect(insert(session(tenantId, roomId, '10:30', '12:00'), roomId)).rejects.toMatchObject(
      { code: '23P01' },
    );
  });

  it("room_ref_id cannot name another tenant's room (23503)", async () => {
    const a = await seedRoom();
    const b = await seedRoom();
    const s = session(a.tenantId, 'anything', '09:00', '10:00');
    await expect(
      withPgTenant(pool, a.tenantId, (client) =>
        client.query(
          `INSERT INTO exam_sessions
             (id, tenant_id, examination_id, subject_id, session_date, start_time, end_time, room_id, room_ref_id)
           VALUES ($1, $2, $3, $4, $5::date, $6::time, $7::time, $8, $9)`,
          [
            s.id,
            s.tenantId,
            s.examinationId,
            s.subjectId,
            s.date,
            s.startTime,
            s.endTime,
            s.roomId,
            b.roomId,
          ],
        ),
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('free text that names no room is still accepted, unlinked', async () => {
    const { tenantId } = await seedRoom();
    const outcome = await store.createSessionGuarded(
      session(tenantId, 'Main gym (not in rooms)', '09:00', '10:00'),
    );
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.session.roomRefId).toBeNull();
  });
});

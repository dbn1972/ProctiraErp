/**
 * PRC-L373 (owner decision 2026-11-21, topic 5 extended to timetable): a timetable mutation and
 * its durable audit row share ONE Postgres transaction. A fake pg pool records every query
 * with the client it ran on and proves (a) the bell-schedule INSERT and the
 * audit_chain_append run on the same client inside one BEGIN…COMMIT, and (b) a failing audit
 * append ROLLBACKs that transaction (no COMMIT), so the domain write never commits unaudited.
 *
 * Failing-first: on origin/main 5d891bf2 the repository write and the audit append each open
 * their own withPgTenant transaction (two clients, two COMMITs), and a failing append leaves
 * the bell-schedule transaction committed.
 */
import { describe, expect, it, vi } from 'vitest';
import { PgTimetableRepository } from './pg-timetable-repository.js';
import { TIMETABLE_AUDITED_MUTATIONS, TimetableService } from './timetable-service.js';

const TENANT = '550e8400-e29b-41d4-a716-446655440000';

type QueryCall = { sql: string; client: object };

function createFakePool(options: { failAudit?: boolean } = {}) {
  const calls: QueryCall[] = [];
  const now = new Date().toISOString();
  const pool = {
    connect: vi.fn(async () => {
      const client: {
        query: (sql: string, values?: unknown[]) => Promise<unknown>;
        release: () => void;
      } = {
        query: async (sql: string, values: unknown[] = []) => {
          calls.push({ sql: sql.trim(), client });
          if (/FROM audit_chain_lock_head\(/.test(sql)) {
            return { rows: [{ head_seq: 0, head_hash: null }] };
          }
          if (/FROM audit_chain_append\(/.test(sql)) {
            if (options.failAudit) throw new Error('forced audit failure');
            return { rows: [{ chain_seq: 1, prev_hash: null }] };
          }
          if (/INSERT INTO bell_schedules/.test(sql)) {
            return {
              rows: [
                {
                  id: values[0],
                  tenant_id: values[1],
                  institution_id: values[2],
                  academic_period_id: values[3],
                  code: values[4],
                  name: values[5],
                  day_pattern: JSON.parse(String(values[6])),
                  status: values[7],
                  created_at: now,
                  updated_at: now,
                },
              ],
            };
          }
          return { rows: [] };
        },
        release: () => undefined,
      };
      return client;
    }),
    query: vi.fn(async () => ({ rows: [] })),
  };
  return { pool, calls };
}

function service(pool: unknown) {
  return new TimetableService(new PgTimetableRepository(pool as never), undefined, {
    auditPool: pool as never,
  });
}

const BELL = {
  name: 'Main bell',
  institutionId: '11111111-1111-4111-8111-111111111111',
  academicPeriodId: '22222222-2222-4222-8222-222222222222',
} as never;

describe('PRC-L373 timetable mutation + audit in one transaction', () => {
  it('writes the bell schedule and its audit row on one client inside one BEGIN…COMMIT', async () => {
    const { pool, calls } = createFakePool();
    await service(pool).createBellSchedule(TENANT, BELL, 'admin-user');

    expect(pool.connect).toHaveBeenCalledTimes(1);
    const insert = calls.find((c) => /INSERT INTO bell_schedules/.test(c.sql))!;
    const append = calls.find((c) => /FROM audit_chain_append\(/.test(c.sql))!;
    expect(append.client).toBe(insert.client);
    const verbs = calls.filter((c) => c.client === insert.client).map((c) => c.sql.split(/\s/)[0]);
    expect(verbs[0]).toBe('BEGIN');
    expect(verbs.filter((v) => v === 'COMMIT')).toHaveLength(1);
    expect(verbs.at(-1)).toBe('COMMIT');
  });

  it('rolls the bell schedule back when the audit append fails', async () => {
    const { pool, calls } = createFakePool({ failAudit: true });
    await expect(service(pool).createBellSchedule(TENANT, BELL, 'admin-user')).rejects.toThrow(
      /forced audit failure/,
    );
    const insert = calls.find((c) => /INSERT INTO bell_schedules/.test(c.sql))!;
    const verbs = calls.filter((c) => c.client === insert.client).map((c) => c.sql.split(/\s/)[0]);
    expect(verbs).toContain('ROLLBACK');
    expect(verbs).not.toContain('COMMIT');
  });

  it('runs without a transaction wrapper when no auditPool is configured', async () => {
    const { pool, calls } = createFakePool();
    const plain = new TimetableService(new PgTimetableRepository(pool as never));
    await plain.createBellSchedule(TENANT, BELL, 'admin-user');
    expect(calls.some((c) => /audit_chain_/.test(c.sql))).toBe(false);
  });

  it('wraps every listed mutation and only methods that exist', () => {
    for (const name of TIMETABLE_AUDITED_MUTATIONS) {
      expect(typeof TimetableService.prototype[name]).toBe('function');
      expect(TimetableService.prototype[name].name).toBe('auditedMutation');
    }
  });
});

/**
 * PRC-L376: every identifier the pipeline splices into SQL is checked and
 * quoted at the call site (quoteIdent, the pg-format %I step), and a
 * sourceFilter outside the reviewed allowlist never reaches a query.
 * Before this, the guard ran only on TABLE_MAPPINGS at import, so a mapping,
 * column name or CDC payload key built at runtime went into SQL verbatim.
 */
import type { Pool, PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { CDCConsumer, type CDCEvent, type CDCSyncConfig } from './cdc-sync.js';
import { applyUuidsToTable, generateUuidsForTable, remapForeignKeys } from './generate-uuids.js';
import { identifyUnmigratedRows } from './migration-report.js';
import { filterSql, quoteIdent } from './sql-safety.js';
import type { MigrationConfig, TableMapping } from './types.js';

const PAYLOAD = 'x"; DROP TABLE students; --';

function recordingClient(rows: Record<string, unknown>[] = []) {
  const sql: string[] = [];
  const client = {
    query: vi.fn(async (text: string) => {
      sql.push(text);
      if (/information_schema\.columns/.test(text)) return { rows: [{ data_type: 'text' }] };
      if (/INSERT INTO .*migration_uuid_map/s.test(text)) {
        return { rows: [{ new_uuid: '00000000-0000-4000-8000-000000000001' }] };
      }
      return { rows, rowCount: 0 };
    }),
    release: vi.fn(),
  };
  return { client: client as unknown as PoolClient, sql };
}

const injected = (sql: string[]) => sql.filter((s) => s.includes('DROP TABLE students'));

describe('quoteIdent / filterSql (PRC-L376)', () => {
  it('quotes a safe identifier and refuses anything else', () => {
    expect(quoteIdent('students')).toBe('"students"');
    expect(() => quoteIdent(PAYLOAD)).toThrow(/not a safe SQL identifier/);
    expect(() => quoteIdent('Students')).toThrow(/not a safe SQL identifier/);
    expect(() => quoteIdent('')).toThrow(/not a safe SQL identifier/);
  });
  it('emits only allowlisted filters', () => {
    expect(filterSql(undefined, 'WHERE')).toBe('');
    expect(filterSql('is_student = 1', 'AND')).toBe('AND is_student = 1');
    expect(() => filterSql('1=1; DELETE FROM students', 'WHERE')).toThrow(/allowlist/);
  });
});

describe('call sites refuse unsafe fragments before querying (PRC-L376)', () => {
  it('generateUuidsForTable: injected table, pk column or filter', async () => {
    for (const args of [
      ['migration_staging', PAYLOAD, 'id', undefined],
      ['migration_staging', 'users', PAYLOAD, undefined],
      [PAYLOAD, 'users', 'id', undefined],
      ['migration_staging', 'users', 'id', '1=1) OR (1=1'],
    ] as const) {
      const { client, sql } = recordingClient([{ total: '0' }]);
      await expect(
        generateUuidsForTable(client, args[0], args[1], args[2], 100, args[3]),
      ).rejects.toThrow(/safe SQL identifier|allowlist/);
      expect(sql).toEqual([]);
    }
  });

  it('applyUuidsToTable: injected target table', async () => {
    const { client, sql } = recordingClient();
    await expect(applyUuidsToTable(client, 'public', PAYLOAD, 'users')).rejects.toThrow(
      /safe SQL identifier/,
    );
    expect(injected(sql)).toEqual([]);
  });

  it('remapForeignKeys: injected FK column', async () => {
    const { client, sql } = recordingClient();
    await expect(remapForeignKeys(client, 'public', 'students', PAYLOAD, 'users')).rejects.toThrow(
      /safe SQL identifier/,
    );
    expect(injected(sql)).toEqual([]);
  });

  it('identifyUnmigratedRows: injected mapping never reaches SQL', async () => {
    const { client, sql } = recordingClient();
    const mapping = {
      sourceTable: PAYLOAD,
      targetTable: 'students',
      legacyPkColumn: 'id',
      columns: [],
      foreignKeys: [],
    } as unknown as TableMapping;
    const config = {
      stagingSchema: 'migration_staging',
      pg: { schema: 'public' },
    } as unknown as MigrationConfig;
    await identifyUnmigratedRows(client, mapping, config).catch(() => undefined);
    expect(injected(sql)).toEqual([]);
  });

  it('CDC apply: a payload column name is refused, the event errors', async () => {
    const { client, sql } = recordingClient();
    const pool = { connect: async () => client } as unknown as Pool;
    const consumer = new CDCConsumer(
      { tenantId: '00000000-0000-4000-8000-0000000000aa' } as CDCSyncConfig,
      { pg: { schema: 'public' } } as unknown as MigrationConfig,
    );
    const event = {
      id: 'evt-1',
      tenantId: '00000000-0000-4000-8000-0000000000aa',
      operation: 'INSERT',
      sourceTable: 'users',
      targetTable: 'students',
      legacyId: 7,
      data: { first_name: 'A', [PAYLOAD]: 'b' },
      timestamp: new Date().toISOString(),
    } as unknown as CDCEvent;
    const result = await consumer.processBatch(pool, [event]);
    expect(result.errors).toBe(1);
    expect(result.results[0]?.error).toMatch(/safe SQL identifier/);
    expect(injected(sql)).toEqual([]);
  });
});

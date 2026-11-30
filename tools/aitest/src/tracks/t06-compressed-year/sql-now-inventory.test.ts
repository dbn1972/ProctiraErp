import { describe, expect, it } from 'vitest';
import { repoRootFromHere } from '../../foundation/index.js';
import { buildNowInventory, moduleOf, scanText } from './sql-now-inventory.js';

describe('sql-now-inventory', () => {
  it('classifies defaults and queries', () => {
    const sql = [
      'CREATE TABLE t (',
      '  created_at timestamptz NOT NULL DEFAULT now(),',
      '  valid_from date NOT NULL DEFAULT CURRENT_DATE,',
      '  -- a comment mentioning now() is ignored',
      ');',
      "UPDATE invoices SET status = 'overdue' WHERE due_at < now();",
      '',
      'SELECT CURRENT_TIMESTAMP;',
    ].join('\n');
    const uses = scanText('db/sql/999_x.sql', sql, true);
    expect(uses.map((u) => [u.line, u.fn, u.kind, u.decides])).toEqual([
      [2, 'now()', 'default', false],
      [3, 'current_date', 'default', true],
      [6, 'now()', 'query', true],
      [8, 'current_timestamp', 'query', false],
    ]);
  });

  it('scans TypeScript repositories and ignores line comments', () => {
    const ts =
      "// now() here is a comment\nawait c.query('UPDATE x SET expires_at = now() + interval 1 day');\n";
    const uses = scanText('packages/backend/fees/src/pg-x.ts', ts, false);
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatchObject({ line: 2, kind: 'query', decides: true });
    expect(moduleOf('packages/backend/fees/src/pg-x.ts')).toBe('fees');
    expect(moduleOf('db/sql/001.sql')).toBe('db/sql');
  });

  it('builds the inventory for the repository', () => {
    const inv = buildNowInventory(repoRootFromHere());
    expect(inv.files).toBeGreaterThan(100);
    expect(inv.uses.length).toBe(inv.summary.default + inv.summary.query);
    expect(inv.summary.byModule['db/sql']).toBeGreaterThan(0);
    expect(inv.uses.every((u) => !u.file.endsWith('.test.ts'))).toBe(true);
  });
});

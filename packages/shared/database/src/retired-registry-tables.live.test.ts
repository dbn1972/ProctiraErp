/**
 * PRC-L463 — the forward-provisioned registry tables with no application
 * consumer (student_merges 063, search_index_documents 065,
 * transcript_signing_keys 076) are retired by db/sql/362: the runtime role
 * holds no privilege on them, they carry a RETIRED comment, and no runtime
 * source (apps/**, packages/backend/**) names them.
 *
 * Before 362: proctira_app had SELECT/INSERT/UPDATE/DELETE (`dml`) on all three.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'retired-registry-tables.live.test' });
const RETIRED = ['student_merges', 'search_index_documents', 'transcript_signing_keys'] as const;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === '.next' || name === 'build') {
      continue;
    }
    const abs = path.join(dir, name);
    const st = statSync(abs);
    if (st.isDirectory()) out.push(...sourceFiles(abs));
    else if (/\.(ts|tsx|mjs|js|sql)$/.test(name) && !/\.test\.(ts|tsx|mjs|js)$/.test(name)) {
      out.push(abs);
    }
  }
  return out;
}

describe('PRC-L463 retired registry tables have no runtime consumer (static)', () => {
  it('no apps/** or packages/backend/** source names a retired table', () => {
    const hits: string[] = [];
    for (const dir of ['apps', 'packages/backend']) {
      for (const file of sourceFiles(path.join(ROOT, dir))) {
        const text = readFileSync(file, 'utf8');
        for (const table of RETIRED) {
          // The privacy registry classifies every catalogue table by name; that is
          // not a consumer.
          if (file.endsWith(path.join('privacy', 'src', 'tenant-data-registry.ts'))) continue;
          if (new RegExp(`\\b${table}\\b`).test(text)) {
            hits.push(`${path.relative(ROOT, file)}: ${table}`);
          }
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it('the privilege catalogue classifies every retired table as denied', () => {
    const catalog = JSON.parse(
      readFileSync(path.join(ROOT, 'db/runtime-table-privileges.json'), 'utf8'),
    ) as { tables: Record<string, string> };
    for (const table of RETIRED) expect(catalog.tables[table], table).toBe('denied');
  });
});

describe.skipIf(!DATABASE_URL)('PRC-L463 retired registry tables (live)', () => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: DATABASE_URL });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('the runtime role holds no privilege on a retired table', async () => {
    const { rows } = await pool.query<{ t: string; priv: string }>(
      `SELECT t, priv
         FROM unnest($1::text[]) AS t,
              unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS priv
        WHERE has_table_privilege(current_user, format('public.%I', t), priv)`,
      [[...RETIRED]],
    );
    expect(rows).toEqual([]);
  });

  it.each(RETIRED)('runtime INSERT and SELECT on %s are denied', async (table) => {
    await expect(pool.query(`INSERT INTO ${table} DEFAULT VALUES`)).rejects.toThrow(
      /permission denied/i,
    );
    await expect(pool.query(`SELECT 1 FROM ${table} LIMIT 1`)).rejects.toThrow(
      /permission denied/i,
    );
  });

  it('each retired table carries the RETIRED comment', async () => {
    const { rows } = await pool.query<{ t: string; c: string | null }>(
      `SELECT t, obj_description(format('public.%I', t)::regclass, 'pg_class') AS c
         FROM unnest($1::text[]) AS t`,
      [[...RETIRED]],
    );
    for (const row of rows) expect(row.c ?? '', row.t).toMatch(/^RETIRED \(PRC-L463, 362\)/);
  });
});

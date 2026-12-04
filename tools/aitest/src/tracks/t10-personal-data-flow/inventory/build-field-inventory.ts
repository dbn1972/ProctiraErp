/**
 * t10 field inventory: every column of the migrated schema (Prisma
 * migrations + db/sql/*.sql, read back from information_schema of a stack
 * built by the CI e2e schema path) tagged personal / child / health /
 * financial / contact / identifier, joined with the privacy registries
 * (packages/backend/privacy/src/tenant-data-registry.ts), the columns the
 * domain anonymizers rewrite (domain-anonymizers.ts) and the retention rules
 * (tools/scripts/phi-retention-job.mjs, docs/DATA_RETENTION.md).
 *
 * Tags come from tagger.ts heuristics and inventory/tag-overrides.json
 * (reviewed corrections); each entry says which.
 *
 * CLI (needs a stack, e.g. `aitest stack up --unit t10-personal-data-flow --profile db`):
 *   AITEST_STACK_STATE=<state.json> pnpm exec tsx \
 *     src/tracks/t10-personal-data-flow/inventory/build-field-inventory.ts [--out <file>]
 * Default output: field-inventory.json next to this file.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  SUBJECT_LINK_REGISTRY,
  TENANT_WIPE_REGISTRY,
  type SubjectKind,
} from '@proctira/backend-privacy';
import type pg from 'pg';

import type { FieldClass } from '../canary.js';

import { tagColumn, type ColumnInfo } from './tagger.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const INVENTORY_FILE = join(HERE, 'field-inventory.json');
export const OVERRIDES_FILE = join(HERE, 'tag-overrides.json');

export interface InventoryEntry {
  table: string;
  column: string;
  dataType: string;
  classes: FieldClass[];
  /** `heuristic` = tagger only; `reviewed` = set or confirmed in tag-overrides.json. */
  tags: 'heuristic' | 'reviewed';
  reasons: string[];
  /** Migration file that creates the table (repo-relative). */
  source: string;
  /** Tenant offboard disposition (tenant-data-registry.ts), if the table is tenant-scoped. */
  offboard?: string;
  /** Subject erasure handling per subject kind (SUBJECT_LINK_REGISTRY), e.g. `student:retained`. */
  erasure?: string[];
  /** True when a domain anonymizer rewrites this column. */
  anonymised?: boolean;
  /** Retention rule that deletes or keeps this column's rows. */
  retention?: string;
  note?: string;
}

export interface FieldInventory {
  $comment: string;
  generatedFrom: string;
  counts: Record<string, number>;
  entries: InventoryEntry[];
  /** Text/json columns of person tables that no heuristic tagged (review list). */
  untaggedPersonColumns: string[];
}

export interface TagOverrides {
  $comment?: string;
  columns: Record<string, { classes: FieldClass[]; note?: string }>;
}

export async function collectColumns(client: pg.ClientBase): Promise<ColumnInfo[]> {
  const r = await client.query<{ table_name: string; column_name: string; data_type: string }>(
    `SELECT c.table_name, c.column_name, c.data_type
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
        AND c.table_name NOT IN ('spatial_ref_sys', '_prisma_migrations', 'schema_migrations',
                                 'schema_migration_phases')
      ORDER BY c.table_name, c.ordinal_position`,
  );
  return r.rows.map((x) => ({ table: x.table_name, column: x.column_name, dataType: x.data_type }));
}

/** table → first migration file that creates it. */
export function tableSources(repoRoot: string): Map<string, string> {
  const files: string[] = [];
  const prismaDir = join(repoRoot, 'packages/shared/database/prisma/migrations');
  if (existsSync(prismaDir)) {
    for (const d of readdirSync(prismaDir).sort()) {
      const f = join(prismaDir, d, 'migration.sql');
      if (existsSync(f)) files.push(f);
    }
  }
  const sqlDir = join(repoRoot, 'db/sql');
  for (const f of readdirSync(sqlDir).sort()) if (f.endsWith('.sql')) files.push(join(sqlDir, f));
  const out = new Map<string, string>();
  const re = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?public"?\.)?"?([a-z_][a-z0-9_]*)"?/gi;
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    for (const m of text.matchAll(re)) {
      const t = (m[1] ?? '').toLowerCase();
      if (t && !out.has(t)) out.set(t, relative(repoRoot, f));
    }
  }
  return out;
}

/** `table.column` literals in the domain anonymizers (columns they rewrite). */
export function anonymisedColumns(repoRoot: string): Set<string> {
  const text = readFileSync(
    join(repoRoot, 'packages/backend/privacy/src/domain-anonymizers.ts'),
    'utf8',
  );
  return new Set([...text.matchAll(/'([a-z_]+\.[a-z_]+)'/g)].map((m) => m[1] ?? ''));
}

/** Tables the PHI retention job sweeps (PHI_RETENTION_TABLES). */
export function phiRetentionTables(repoRoot: string): Set<string> {
  const text = readFileSync(join(repoRoot, 'tools/scripts/phi-retention-job.mjs'), 'utf8');
  const block = text.slice(text.indexOf('PHI_RETENTION_TABLES'));
  const end = block.indexOf('];');
  return new Set([...block.slice(0, end).matchAll(/table:\s*'([a-z_]+)'/g)].map((m) => m[1] ?? ''));
}

function erasureFor(table: string): string[] | undefined {
  const out: string[] = [];
  for (const kind of ['student', 'staff'] as SubjectKind[]) {
    for (const l of SUBJECT_LINK_REGISTRY[kind]) {
      if (l.table === table) out.push(`${kind}:${l.handling}`);
    }
  }
  return out.length ? [...new Set(out)] : undefined;
}

export function buildInventory(
  columns: readonly ColumnInfo[],
  repoRoot: string,
  overrides: TagOverrides = { columns: {} },
): FieldInventory {
  const sources = tableSources(repoRoot);
  const anon = anonymisedColumns(repoRoot);
  const phi = phiRetentionTables(repoRoot);
  const entries: InventoryEntry[] = [];
  const untagged: string[] = [];
  for (const c of columns) {
    const key = `${c.table}.${c.column}`;
    const tag = tagColumn(c);
    const ov = overrides.columns[key];
    const classes = ov ? ov.classes : tag.classes;
    if (classes.length === 0) {
      if (!ov && /^(text|character varying|jsonb|json)$/.test(c.dataType) && isPersonish(c.table)) {
        if (!/(_id|_at|_by)$|^(id|status)$/.test(c.column)) untagged.push(key);
      }
      continue;
    }
    const d = TENANT_WIPE_REGISTRY.get(c.table);
    const e: InventoryEntry = {
      table: c.table,
      column: c.column,
      dataType: c.dataType,
      classes,
      tags: ov ? 'reviewed' : 'heuristic',
      reasons: ov ? [`override: ${ov.note ?? 'reviewed'}`] : tag.reasons,
      source: sources.get(c.table) ?? 'unknown (no CREATE TABLE found)',
    };
    if (d) e.offboard = `${d.action}:${d.domain}`;
    const er = erasureFor(c.table);
    if (er) e.erasure = er;
    if (anon.has(key)) e.anonymised = true;
    if (phi.has(c.table)) {
      e.retention =
        'phi-retention-job: PHI_RETENTION_DAYS (adult) / MINOR_PHI_RETENTION_DAYS (minor-linked)';
    } else if (d?.action === 'retain') e.retention = `statutory retain (${d.domain}): ${d.basis}`;
    else if (c.table.startsWith('audit_log'))
      e.retention = 'audit retention scheduler (D5: 24 months)';
    if (ov?.note) e.note = ov.note;
    entries.push(e);
  }
  const counts: Record<string, number> = { columns: columns.length, tagged: entries.length };
  for (const e of entries) for (const k of e.classes) counts[k] = (counts[k] ?? 0) + 1;
  counts['reviewed'] = entries.filter((e) => e.tags === 'reviewed').length;
  counts['tables'] = new Set(columns.map((c) => c.table)).size;
  return {
    $comment:
      'Generated by build-field-inventory.ts from a migrated throwaway stack. Tags are heuristic unless tags=reviewed (tag-overrides.json). Not legal advice.',
    generatedFrom:
      'information_schema of prisma migrate deploy + db/sql (apply-sql.sh); tenant-data-registry.ts; domain-anonymizers.ts; phi-retention-job.mjs',
    counts,
    entries,
    untaggedPersonColumns: untagged,
  };
}

function isPersonish(table: string): boolean {
  return /^(students|staff|student_|staff_|guardian_|parent_|admission_|health_|counselling|hr_)/.test(
    table,
  );
}

export function readOverrides(file = OVERRIDES_FILE): TagOverrides {
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, 'utf8')) as TagOverrides)
    : { columns: {} };
}

export function readInventory(file = INVENTORY_FILE): FieldInventory {
  return JSON.parse(readFileSync(file, 'utf8')) as FieldInventory;
}

/** Tagged columns present in `fresh` but not in `committed`, and the reverse. */
export function diffInventory(
  committed: FieldInventory,
  fresh: FieldInventory,
): { added: string[]; removed: string[]; reclassified: string[] } {
  const key = (e: InventoryEntry) => `${e.table}.${e.column}`;
  const a = new Map(committed.entries.map((e) => [key(e), e.classes.join('+')]));
  const b = new Map(fresh.entries.map((e) => [key(e), e.classes.join('+')]));
  return {
    added: [...b.keys()].filter((k) => !a.has(k)).sort(),
    removed: [...a.keys()].filter((k) => !b.has(k)).sort(),
    reclassified: [...b.keys()].filter((k) => a.has(k) && a.get(k) !== b.get(k)).sort(),
  };
}

async function main(): Promise<void> {
  const { loadStackContext, withPg, repoRootFromHere } =
    await import('../../../foundation/index.js');
  const outIdx = process.argv.indexOf('--out');
  const out = outIdx > 0 ? (process.argv[outIdx + 1] ?? INVENTORY_FILE) : INVENTORY_FILE;
  const ctx = loadStackContext();
  const repoRoot = repoRootFromHere();
  const columns = await withPg(ctx.db.bootstrapUrl(), (c) => collectColumns(c));
  const inv = buildInventory(columns, repoRoot, readOverrides());
  writeFileSync(out, `${JSON.stringify(inv, null, 2)}\n`);
  process.stdout.write(`field inventory: ${JSON.stringify(inv.counts)} -> ${out}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    process.stderr.write(`${String(err instanceof Error ? err.stack : String(err))}\n`);
    process.exit(1);
  });
}

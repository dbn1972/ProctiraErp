/**
 * Database sinks: a read-only scan of every text/json column of every table
 * for this run's canary tokens (bootstrap superuser of the throwaway DB, so
 * RLS does not hide rows). Each hit is located as table.column → fields and
 * grouped by sink: audit, outbox/events, analytics, search, communication,
 * privacy evidence, health (PHI at rest) and domain tables.
 */
import { ident, withPg, type StackContext } from '../../../foundation/index.js';
import { findCanaries, type Canary } from '../canary.js';

export type DbSink =
  | 'audit'
  | 'outbox'
  | 'analytics'
  | 'search'
  | 'communication'
  | 'privacy'
  | 'health'
  | 'control-plane'
  | 'domain';

export function sinkOfTable(table: string): DbSink {
  if (
    /^audit_|_audit$|_audits$|access_log|grade_change_audit|workflow_transition_audit/.test(table)
  ) {
    return 'audit';
  }
  if (/outbox/.test(table)) return 'outbox';
  if (
    /^(insights_ui_|etl_|developer_portal_analytics|examination_result_analyses|class_rank_snapshots|gpa_snapshots|report_runs|report_artifacts)/.test(
      table,
    )
  ) {
    return 'analytics';
  }
  if (/^search_index/.test(table)) return 'search';
  if (/^(notification|comms_|parent_message)/.test(table)) return 'communication';
  if (/^privacy_/.test(table)) return 'privacy';
  if (/^(health_|counselling_)/.test(table)) return 'health';
  if (table === 'control_plane_documents') return 'control-plane';
  return 'domain';
}

export interface DbHit {
  table: string;
  column: string;
  sink: DbSink;
  fields: string[];
  rows: number;
  /** True when every hit value in this column starts with an `enc:` PHI ciphertext marker. */
  encrypted: boolean;
}

/** Scans all public tables; returns one hit per table.column holding a canary of this run. */
export async function scanDatabase(
  ctx: StackContext,
  run: string,
  canaries: readonly Canary[],
): Promise<{ hits: DbHit[]; tablesScanned: number; columnsScanned: number }> {
  const like = `%AITCANARY-${run.toUpperCase()}-%`;
  return withPg(ctx.db.bootstrapUrl(), async (c) => {
    await c.query('SET default_transaction_read_only = on');
    const cols = await c.query<{ table_name: string; column_name: string; data_type: string }>(
      `SELECT c.table_name, c.column_name, c.data_type
         FROM information_schema.columns c
         JOIN information_schema.tables t
           ON t.table_schema = c.table_schema AND t.table_name = c.table_name
        WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
          AND c.data_type IN ('text', 'character varying', 'character', 'json', 'jsonb', 'ARRAY', 'bytea')
          AND c.table_name <> 'spatial_ref_sys'
        ORDER BY 1, 2`,
    );
    const byTable = new Map<string, string[]>();
    const bytea = new Set<string>();
    for (const r of cols.rows) {
      const list = byTable.get(r.table_name) ?? [];
      list.push(r.column_name);
      byTable.set(r.table_name, list);
      if (r.data_type === 'bytea') bytea.add(`${r.table_name}.${r.column_name}`);
    }
    const hits: DbHit[] = [];
    for (const [table, columns] of byTable) {
      // bytea: escape-encoded so ASCII tokens stay searchable.
      const asText = (col: string) =>
        bytea.has(`${table}.${col}`) ? `encode(${ident(col)}, 'escape')` : `${ident(col)}::text`;
      const where = columns.map((col) => `upper(${asText(col)}) LIKE $1`).join(' OR ');
      const select = columns.map((col) => `${asText(col)} AS ${ident(col)}`).join(', ');
      const res = await c.query<Record<string, string | null>>(
        `SELECT ${select} FROM ${ident(table)} WHERE ${where} LIMIT 500`,
        [like],
      );
      if (res.rows.length === 0) continue;
      for (const col of columns) {
        const fields = new Set<string>();
        let rows = 0;
        let allEnc = true;
        for (const row of res.rows) {
          const val = row[col];
          if (!val) continue;
          const f = findCanaries(val, canaries);
          if (f.length === 0) continue;
          rows++;
          if (!val.startsWith('enc:')) allEnc = false;
          for (const x of f) fields.add(x);
        }
        if (fields.size > 0) {
          hits.push({
            table,
            column: col,
            sink: sinkOfTable(table),
            fields: [...fields].sort(),
            rows,
            encrypted: allEnc,
          });
        }
      }
    }
    return { hits, tablesScanned: byTable.size, columnsScanned: cols.rows.length };
  });
}

/** Number of rows per audit-like table (export audit check). */
export async function auditRowCounts(ctx: StackContext): Promise<Record<string, number>> {
  return withPg(ctx.db.bootstrapUrl(), async (c) => {
    const t = await c.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
          AND (table_name LIKE 'audit_%' OR table_name LIKE '%access_log%' OR table_name LIKE '%_audit')`,
    );
    const out: Record<string, number> = {};
    for (const { table_name } of t.rows) {
      const r = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ${ident(table_name)}`,
      );
      out[table_name] = Number(r.rows[0]?.n ?? 0);
    }
    return out;
  });
}

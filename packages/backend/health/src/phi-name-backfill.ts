/**
 * AIT-T10-002: operator-run backfill that moves legacy plaintext condition names
 * (health_conditions.condition_name) and diagnosis conditions (health_diagnoses.condition)
 * under the PHI envelope. New writes are encrypted by the stores; reads accept both forms,
 * so the backfill can run at any time after the deploy and never runs automatically.
 *
 * Dry run unless `apply` is set: it then counts the plaintext rows only. Each update is a
 * compare-and-set on the old value, so a row edited meanwhile is skipped, and updated_at is
 * left alone (storage change, not a content change). Reports counts only, no values.
 */
import { withPgTenant, withPlatformScope } from '@proctira/database';

import type { PgPoolLike } from './pg-counselling-store.js';
import { findStudentInstitutionId } from './pg-student-institution-lookup.js';
import { encryptPhi, isPhiCiphertext, phiScopeForStudent } from './phi-crypto.js';

export const PHI_NAME_BACKFILL_COLUMNS = [
  { table: 'health_conditions', column: 'condition_name' },
  { table: 'health_diagnoses', column: 'condition' },
] as const;

export interface PhiNameBackfillCount {
  table: string;
  column: string;
  plaintext: number;
  encrypted: number;
  skipped: number;
}

export async function backfillPhiNameColumns(
  pool: PgPoolLike,
  options: { apply: boolean },
): Promise<PhiNameBackfillCount[]> {
  const tenants = await withPlatformScope(pool, async (client) => {
    const res = await client.query(`SELECT id::text AS id FROM tenants ORDER BY id`);
    return (res.rows as Array<{ id: string }>).map((r) => r.id);
  });
  const out: PhiNameBackfillCount[] = [];
  for (const { table, column } of PHI_NAME_BACKFILL_COLUMNS) {
    const count: PhiNameBackfillCount = { table, column, plaintext: 0, encrypted: 0, skipped: 0 };
    for (const tenantId of tenants) {
      const rows = await withPgTenant(pool, tenantId, async (client) => {
        const res = await client.query(
          `SELECT id::text AS id, student_id::text AS student_id, ${column} AS value
             FROM ${table}
            WHERE tenant_id::text = $1 AND ${column} NOT LIKE 'enc:v%'`,
          [tenantId],
        );
        return res.rows as Array<{ id: string; student_id: string; value: string }>;
      });
      count.plaintext += rows.length;
      if (!options.apply) continue;
      for (const row of rows) {
        const institutionId = await findStudentInstitutionId(pool, tenantId, row.student_id);
        const ciphertext = encryptPhi(
          row.value,
          phiScopeForStudent(tenantId, row.student_id, institutionId),
        );
        if (!isPhiCiphertext(ciphertext)) {
          throw new Error('PHI backfill refused: no PHI encryption key or envelope is configured');
        }
        const updated = await withPgTenant(pool, tenantId, async (client) => {
          const res = await client.query(
            `UPDATE ${table} SET ${column} = $3
              WHERE id::text = $1 AND tenant_id::text = $2 AND ${column} = $4`,
            [row.id, tenantId, ciphertext, row.value],
          );
          return Number((res as { rowCount?: number }).rowCount ?? 0);
        });
        if (updated === 1) count.encrypted += 1;
        else count.skipped += 1;
      }
    }
    out.push(count);
  }
  return out;
}

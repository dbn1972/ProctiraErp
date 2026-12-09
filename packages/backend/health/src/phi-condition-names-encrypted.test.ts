/**
 * AIT-T10-002: condition names (health_conditions.condition_name) and diagnosis conditions
 * (health_diagnoses.condition) are PHI free text, written through the PHI envelope like the
 * other health free text; rows written before the change stay readable as plaintext, and an
 * operator-run backfill moves them under the envelope.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgPhiStore } from './pg-phi-store.js';
import { PgSpecialNeedsStore } from './pg-special-needs-store.js';
import { isPhiCiphertext, resetPhiEnvelopeProviderForTests } from './phi-crypto.js';
import { backfillPhiNameColumns } from './phi-name-backfill.js';

const TENANT = '00000000-0000-4000-8000-0000000000aa';
const COLUMNS: Record<string, string[]> = {
  health_conditions: [
    'id',
    'tenant_id',
    'student_id',
    'condition_name',
    'condition_type',
    'diagnosed_date',
    'status',
    'treatment',
    'medication',
    'notes',
    'created_at',
    'updated_at',
  ],
  health_diagnoses: [
    'id',
    'tenant_id',
    'student_id',
    'assessment_id',
    'diagnosis_date',
    'diagnosed_by',
    'condition',
    'category',
    'severity',
    'notes',
  ],
};

/** Fake pool: echoes an INSERT ... RETURNING * row from the bound values; `stored` for reads. */
function fakePool(stored: Record<string, unknown> | null = null) {
  const inserts: Array<{ table: string; row: Record<string, unknown> }> = [];
  const client = {
    async query(sql: string, values: unknown[] = []) {
      const m = /INSERT INTO (health_conditions|health_diagnoses)/.exec(sql);
      if (m) {
        const cols = COLUMNS[m[1]!]!;
        const row: Record<string, unknown> = { created_at: new Date(), updated_at: new Date() };
        cols.forEach((c, i) => (row[c] = values[i]));
        inserts.push({ table: m[1]!, row });
        return { rows: [row] };
      }
      if (/SELECT \* FROM (health_conditions|health_diagnoses)/.test(sql)) {
        return { rows: stored ? [stored] : [] };
      }
      return { rows: [] };
    },
    release() {},
  };
  return { pool: { connect: async () => client, query: client.query }, inserts };
}

describe('condition and diagnosis names under the PHI envelope (AIT-T10-002)', () => {
  const previousKey = process.env.PHI_ENCRYPTION_KEY;
  beforeEach(() => {
    process.env.PHI_ENCRYPTION_KEY = 'ait-t10-002-test-key';
    resetPhiEnvelopeProviderForTests();
    vi.spyOn(PgPhiStore.prototype, 'ensureSchema').mockResolvedValue();
    vi.spyOn(PgSpecialNeedsStore.prototype, 'ensureSchema').mockResolvedValue();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (previousKey === undefined) delete process.env.PHI_ENCRYPTION_KEY;
    else process.env.PHI_ENCRYPTION_KEY = previousKey;
    resetPhiEnvelopeProviderForTests();
  });

  it('stores health_conditions.condition_name as ciphertext and reads it back', async () => {
    const { pool, inserts } = fakePool();
    const store = new PgPhiStore(pool as never);
    const created = await store.createCondition({
      id: randomUUID(),
      tenantId: TENANT,
      studentId: randomUUID(),
      conditionName: 'Type 1 diabetes',
      conditionType: 'chronic',
      diagnosedDate: '2026-01-01',
      status: 'active',
      treatment: null,
      medication: null,
      notes: null,
    });
    const stored = String(inserts[0]?.row['condition_name']);
    expect(isPhiCiphertext(stored)).toBe(true);
    expect(stored).not.toContain('diabetes');
    expect(created.conditionName).toBe('Type 1 diabetes');
  });

  it('stores health_diagnoses.condition as ciphertext and reads it back', async () => {
    const { pool, inserts } = fakePool();
    const store = new PgSpecialNeedsStore(pool as never);
    const created = await store.createDiagnosis({
      id: randomUUID(),
      tenantId: TENANT,
      studentId: randomUUID(),
      assessmentId: null,
      diagnosisDate: '2026-02-01',
      diagnosedBy: 'Dr. Rao',
      condition: 'Dyslexia',
      category: 'learning',
      severity: 'moderate',
      notes: null,
    });
    const stored = String(inserts[0]?.row['condition']);
    expect(isPhiCiphertext(stored)).toBe(true);
    expect(stored).not.toContain('Dyslexia');
    expect(created.condition).toBe('Dyslexia');
  });

  it('reads a legacy plaintext condition name unchanged', async () => {
    const id = randomUUID();
    const { pool } = fakePool({
      id,
      tenant_id: TENANT,
      student_id: randomUUID(),
      condition_name: 'Asthma',
      condition_type: 'chronic',
      diagnosed_date: null,
      status: 'active',
      treatment: null,
      medication: null,
      notes: null,
      created_at: new Date(),
      updated_at: new Date(),
    });
    const found = await new PgPhiStore(pool as never).findConditionById(id, TENANT);
    expect(found?.conditionName).toBe('Asthma');
  });
});

describe('backfillPhiNameColumns (AIT-T10-002)', () => {
  const previousKey = process.env.PHI_ENCRYPTION_KEY;
  afterEach(() => {
    if (previousKey === undefined) delete process.env.PHI_ENCRYPTION_KEY;
    else process.env.PHI_ENCRYPTION_KEY = previousKey;
    resetPhiEnvelopeProviderForTests();
  });

  function legacyPool() {
    const updates: unknown[][] = [];
    const client = {
      async query(sql: string, values: unknown[] = []) {
        if (sql.includes('FROM tenants')) return { rows: [{ id: TENANT }] };
        if (sql.includes("NOT LIKE 'enc:v%'")) {
          return { rows: [{ id: 'row-1', student_id: randomUUID(), value: 'Epilepsy' }] };
        }
        if (sql.startsWith('UPDATE')) {
          updates.push([sql, ...values]);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [] };
      },
      release() {},
    };
    return { pool: { connect: async () => client, query: client.query }, updates };
  }

  it('counts plaintext rows and writes nothing on a dry run', async () => {
    const { pool, updates } = legacyPool();
    const out = await backfillPhiNameColumns(pool as never, { apply: false });
    expect(out.map((c) => [c.table, c.plaintext, c.encrypted])).toEqual([
      ['health_conditions', 1, 0],
      ['health_diagnoses', 1, 0],
    ]);
    expect(updates).toEqual([]);
  });

  it('encrypts each plaintext row by compare-and-set when applied', async () => {
    process.env.PHI_ENCRYPTION_KEY = 'ait-t10-002-test-key';
    resetPhiEnvelopeProviderForTests();
    const { pool, updates } = legacyPool();
    const out = await backfillPhiNameColumns(pool as never, { apply: true });
    expect(out.map((c) => c.encrypted)).toEqual([1, 1]);
    expect(updates).toHaveLength(2);
    for (const [sql, id, tenant, ciphertext, old] of updates) {
      expect(String(sql)).toMatch(/WHERE id::text = \$1 AND tenant_id::text = \$2 AND \w+ = \$4/);
      expect([id, tenant, old]).toEqual(['row-1', TENANT, 'Epilepsy']);
      expect(isPhiCiphertext(String(ciphertext))).toBe(true);
    }
  });

  it('refuses to apply without an encryption key', async () => {
    delete process.env.PHI_ENCRYPTION_KEY;
    resetPhiEnvelopeProviderForTests();
    const { pool, updates } = legacyPool();
    await expect(backfillPhiNameColumns(pool as never, { apply: true })).rejects.toThrow(
      /no PHI encryption key/,
    );
    expect(updates).toEqual([]);
  });
});

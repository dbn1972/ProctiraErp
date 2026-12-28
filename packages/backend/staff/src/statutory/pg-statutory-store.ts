/**
 * PR-B6 Postgres statutory store (db/sql/384, 385). Every statement runs inside
 * withPgTenant (RLS on app_tenant_uuid()) and also filters tenant_id explicitly.
 */
import {
  createDatabaseSchemaReadinessCheck,
  withPgTenant,
  type PgQueryable,
} from '@proctira/database';

import {
  StatutorySettingsConflictError,
  type AppendSettingsInput,
  type DeclaredDeductions,
  type PayrollStatutorySettings,
  type StaffStatutoryProfile,
  type StaffTaxDeclaration,
  type StatutorySettingsVersion,
  type StatutoryStore,
} from './statutory-store.js';

export type PgStatutoryPool = PgQueryable & { connect?: unknown };

const ensureStatutorySchemaReady = createDatabaseSchemaReadinessCheck(
  'payroll statutory engine',
  'staffStatutory',
);

const SETTINGS_COLUMNS = `id, tenant_id, version, effective_from::text AS effective_from, settings,
  note, created_by, created_at`;
const PROFILE_COLUMNS = `tenant_id, staff_id, uan, esi_ip_number, pan, pf_enrolled, eps_eligible,
  is_pwd, gender, pt_state_code, tax_regime, updated_by, created_at, updated_at`;
const DECLARATION_COLUMNS = `tenant_id, staff_id, tax_year, declared,
  previous_employer_income_cents, previous_employer_tds_cents, updated_by, created_at, updated_at`;

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

function str(value: unknown): string | null {
  return value == null ? null : String(value);
}

function mapSettings(row: Record<string, unknown>): StatutorySettingsVersion {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    version: Number(row.version),
    effectiveFrom: String(row.effective_from).slice(0, 10),
    settings: (row.settings ?? {}) as PayrollStatutorySettings,
    note: str(row.note),
    createdBy: str(row.created_by),
    createdAt: toDate(row.created_at),
  };
}

function mapProfile(row: Record<string, unknown>): StaffStatutoryProfile {
  return {
    tenantId: String(row.tenant_id),
    staffId: String(row.staff_id),
    uan: str(row.uan),
    esiIpNumber: str(row.esi_ip_number),
    pan: str(row.pan),
    pfEnrolled: Boolean(row.pf_enrolled),
    epsEligible: Boolean(row.eps_eligible),
    isPwd: Boolean(row.is_pwd),
    gender: str(row.gender) as StaffStatutoryProfile['gender'],
    ptStateCode: str(row.pt_state_code),
    taxRegime: String(row.tax_regime) === 'old' ? 'old' : 'new',
    updatedBy: str(row.updated_by),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function mapDeclaration(row: Record<string, unknown>): StaffTaxDeclaration {
  const d = (row.declared ?? {}) as Partial<DeclaredDeductions>;
  return {
    tenantId: String(row.tenant_id),
    staffId: String(row.staff_id),
    taxYear: String(row.tax_year),
    declared: {
      sec80cCents: Number(d.sec80cCents ?? 0),
      sec80dCents: Number(d.sec80dCents ?? 0),
      hraExemptCents: Number(d.hraExemptCents ?? 0),
      otherCents: Number(d.otherCents ?? 0),
    },
    previousEmployerIncomeCents: Number(row.previous_employer_income_cents ?? 0),
    previousEmployerTdsCents: Number(row.previous_employer_tds_cents ?? 0),
    updatedBy: str(row.updated_by),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

const SETTINGS_UNIQUE = new Set([
  'payroll_statutory_settings_tenant_version_key',
  'payroll_statutory_settings_tenant_effective_key',
]);

export class PgStatutoryStore implements StatutoryStore {
  constructor(private readonly pool: PgStatutoryPool) {}

  private async run<T>(tenantId: string, fn: (client: PgQueryable) => Promise<T>): Promise<T> {
    await ensureStatutorySchemaReady(this.pool);
    return withPgTenant(this.pool as never, tenantId, fn);
  }

  async listSettingsVersions(tenantId: string): Promise<StatutorySettingsVersion[]> {
    return this.run(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${SETTINGS_COLUMNS} FROM payroll_statutory_settings
          WHERE tenant_id = $1::uuid ORDER BY version DESC`,
        [tenantId],
      );
      return rows.map((r) => mapSettings(r as Record<string, unknown>));
    });
  }

  async appendSettingsVersion(input: AppendSettingsInput): Promise<StatutorySettingsVersion> {
    try {
      return await this.run(input.tenantId, async (client) => {
        const { rows } = await client.query(
          `INSERT INTO payroll_statutory_settings
             (id, tenant_id, version, effective_from, settings, note, created_by)
           SELECT $1::uuid, $2::uuid, COALESCE(MAX(version), 0) + 1, $3::date, $4::jsonb, $5, $6
             FROM payroll_statutory_settings WHERE tenant_id = $2::uuid
           RETURNING ${SETTINGS_COLUMNS}`,
          [
            input.id,
            input.tenantId,
            input.effectiveFrom,
            JSON.stringify(input.settings),
            input.note,
            input.createdBy,
          ],
        );
        return mapSettings(rows[0] as Record<string, unknown>);
      });
    } catch (err) {
      const pg = err as { code?: string; constraint?: string } | null;
      if (pg?.code === '23505' && pg.constraint && SETTINGS_UNIQUE.has(pg.constraint)) {
        throw new StatutorySettingsConflictError(
          pg.constraint.endsWith('effective_key')
            ? `A statutory settings version effective from ${input.effectiveFrom} already exists`
            : 'A concurrent statutory settings change was saved first; retry',
        );
      }
      throw err;
    }
  }

  async settingsFor(tenantId: string, date: string): Promise<StatutorySettingsVersion | null> {
    return this.run(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${SETTINGS_COLUMNS} FROM payroll_statutory_settings
          WHERE tenant_id = $1::uuid AND effective_from <= $2::date
          ORDER BY effective_from DESC LIMIT 1`,
        [tenantId, date],
      );
      return rows[0] ? mapSettings(rows[0] as Record<string, unknown>) : null;
    });
  }

  async getProfile(tenantId: string, staffId: string): Promise<StaffStatutoryProfile | null> {
    return this.run(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${PROFILE_COLUMNS} FROM staff_statutory_profiles
          WHERE tenant_id = $1::uuid AND staff_id = $2::uuid`,
        [tenantId, staffId],
      );
      return rows[0] ? mapProfile(rows[0] as Record<string, unknown>) : null;
    });
  }

  async listProfiles(tenantId: string): Promise<StaffStatutoryProfile[]> {
    return this.run(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${PROFILE_COLUMNS} FROM staff_statutory_profiles WHERE tenant_id = $1::uuid`,
        [tenantId],
      );
      return rows.map((r) => mapProfile(r as Record<string, unknown>));
    });
  }

  async upsertProfile(p: StaffStatutoryProfile): Promise<StaffStatutoryProfile> {
    return this.run(p.tenantId, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO staff_statutory_profiles
           (tenant_id, staff_id, uan, esi_ip_number, pan, pf_enrolled, eps_eligible, is_pwd,
            gender, pt_state_code, tax_regime, updated_by)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (tenant_id, staff_id) DO UPDATE SET
           uan = EXCLUDED.uan, esi_ip_number = EXCLUDED.esi_ip_number, pan = EXCLUDED.pan,
           pf_enrolled = EXCLUDED.pf_enrolled, eps_eligible = EXCLUDED.eps_eligible,
           is_pwd = EXCLUDED.is_pwd, gender = EXCLUDED.gender,
           pt_state_code = EXCLUDED.pt_state_code, tax_regime = EXCLUDED.tax_regime,
           updated_by = EXCLUDED.updated_by, updated_at = now()
         RETURNING ${PROFILE_COLUMNS}`,
        [
          p.tenantId,
          p.staffId,
          p.uan,
          p.esiIpNumber,
          p.pan,
          p.pfEnrolled,
          p.epsEligible,
          p.isPwd,
          p.gender,
          p.ptStateCode,
          p.taxRegime,
          p.updatedBy,
        ],
      );
      return mapProfile(rows[0] as Record<string, unknown>);
    });
  }

  async getDeclaration(
    tenantId: string,
    staffId: string,
    taxYear: string,
  ): Promise<StaffTaxDeclaration | null> {
    return this.run(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${DECLARATION_COLUMNS} FROM staff_tax_declarations
          WHERE tenant_id = $1::uuid AND staff_id = $2::uuid AND tax_year = $3`,
        [tenantId, staffId, taxYear],
      );
      return rows[0] ? mapDeclaration(rows[0] as Record<string, unknown>) : null;
    });
  }

  async listDeclarations(tenantId: string, taxYear: string): Promise<StaffTaxDeclaration[]> {
    return this.run(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${DECLARATION_COLUMNS} FROM staff_tax_declarations
          WHERE tenant_id = $1::uuid AND tax_year = $2`,
        [tenantId, taxYear],
      );
      return rows.map((r) => mapDeclaration(r as Record<string, unknown>));
    });
  }

  async upsertDeclaration(d: StaffTaxDeclaration): Promise<StaffTaxDeclaration> {
    return this.run(d.tenantId, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO staff_tax_declarations
           (tenant_id, staff_id, tax_year, declared, previous_employer_income_cents,
            previous_employer_tds_cents, updated_by)
         VALUES ($1::uuid, $2::uuid, $3, $4::jsonb, $5, $6, $7)
         ON CONFLICT (tenant_id, staff_id, tax_year) DO UPDATE SET
           declared = EXCLUDED.declared,
           previous_employer_income_cents = EXCLUDED.previous_employer_income_cents,
           previous_employer_tds_cents = EXCLUDED.previous_employer_tds_cents,
           updated_by = EXCLUDED.updated_by, updated_at = now()
         RETURNING ${DECLARATION_COLUMNS}`,
        [
          d.tenantId,
          d.staffId,
          d.taxYear,
          JSON.stringify(d.declared),
          d.previousEmployerIncomeCents,
          d.previousEmployerTdsCents,
          d.updatedBy,
        ],
      );
      return mapDeclaration(rows[0] as Record<string, unknown>);
    });
  }
}

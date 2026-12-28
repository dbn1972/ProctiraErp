-- Statutory reports PR-B6 (wf_6a659dd0b86d0e37): per-staff statutory
-- profile, tax declarations, and the Basic + DA wage on contracts.
--
--   staff_statutory_profiles (PK tenant_id, staff_id)
--     uan, esi_ip_number, pan   statutory identifiers, format-checked, nullable;
--                               the API masks them to the last 4 characters
--                               for roles that may not edit them
--     pf_enrolled               EPF applies only when true (default false)
--     eps_eligible              EPS share applies when true (default true)
--     is_pwd                    ESI wage limit for persons with disability
--     gender                    only picks a gender-specific PT slab (nullable)
--     pt_state_code             two-letter state code whose tenant PT slab table
--                               applies; NULL = no PT
--     tax_regime                'new' (default) or 'old'
--   Payroll applies EPF, ESI, PT and TDS only to staff who have a profile, so
--   every existing payroll row is unchanged until HR creates one.
--
--   staff_tax_declarations (PK tenant_id, staff_id, tax_year 'YYYY-YY')
--     declared JSONB            { sec80cCents, sec80dCents, hraExemptCents, otherCents }
--     previous_employer_*       income and TDS from an earlier employer this year
--
--   staff_contracts.basic_da_cents BIGINT NULL
--     monthly Basic + DA (the EPF wage base). NULL keeps today's behaviour:
--     EPF wages fall back to the contract gross. N-1 code never names it.
--
-- Both tables: tenant FK, tenant-composite staff FK (ON DELETE NO ACTION; staff
-- are soft-deleted), FORCE RLS on app_tenant_uuid(), 361 guard, runtime class
-- dml. Retained under the payroll statutory retention class.
--
-- Data safety: ADD COLUMN without a default is metadata-only and every existing
-- contract gets NULL. The CHECK is added NOT VALID (new writes are checked) and
-- validated with FORCE ROW LEVEL SECURITY lifted and restored in one DO block,
-- the 364 pattern; every existing row is NULL, so it cannot fail.
--
-- Rollback (forward migration; N-1 code never reads these objects):
--   DROP TABLE IF EXISTS staff_tax_declarations;
--   DROP TABLE IF EXISTS staff_statutory_profiles;
--   ALTER TABLE staff_contracts DROP CONSTRAINT IF EXISTS staff_contracts_basic_da_cents_check;
--   ALTER TABLE staff_contracts DROP COLUMN IF EXISTS basic_da_cents;
CREATE TABLE IF NOT EXISTS staff_statutory_profiles (
  tenant_id     UUID NOT NULL REFERENCES tenants (id),
  staff_id      UUID NOT NULL,
  uan           TEXT,
  esi_ip_number TEXT,
  pan           TEXT,
  pf_enrolled   BOOLEAN NOT NULL DEFAULT false,
  eps_eligible  BOOLEAN NOT NULL DEFAULT true,
  is_pwd        BOOLEAN NOT NULL DEFAULT false,
  gender        TEXT,
  pt_state_code TEXT,
  tax_regime    TEXT NOT NULL DEFAULT 'new',
  updated_by    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT staff_statutory_profiles_pkey PRIMARY KEY (tenant_id, staff_id),
  CONSTRAINT staff_statutory_profiles_staff_fk FOREIGN KEY (tenant_id, staff_id)
    REFERENCES staff (tenant_id, id),
  CONSTRAINT staff_statutory_profiles_uan_format CHECK (uan IS NULL OR uan ~ '^[0-9]{12}$'),
  CONSTRAINT staff_statutory_profiles_esi_ip_format
    CHECK (esi_ip_number IS NULL OR esi_ip_number ~ '^[0-9]{10}$'),
  CONSTRAINT staff_statutory_profiles_pan_format
    CHECK (pan IS NULL OR pan ~ '^[A-Z]{5}[0-9]{4}[A-Z]$'),
  CONSTRAINT staff_statutory_profiles_gender_check
    CHECK (gender IS NULL OR gender IN ('female', 'male', 'other')),
  CONSTRAINT staff_statutory_profiles_pt_state_format
    CHECK (pt_state_code IS NULL OR pt_state_code ~ '^[A-Z]{2}$'),
  CONSTRAINT staff_statutory_profiles_tax_regime_check CHECK (tax_regime IN ('new', 'old'))
);
COMMENT ON TABLE staff_statutory_profiles IS
  'PR-B6: per-staff statutory profile (UAN, ESI IP, PAN, EPF/EPS/ESI/PT/TDS switches). Payroll applies statutory deductions only to staff with a profile.';

ALTER TABLE staff_statutory_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_statutory_profiles FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON staff_statutory_profiles;
CREATE POLICY tenant_isolation ON staff_statutory_profiles
  FOR ALL
  USING (tenant_id = app_tenant_uuid())
  WITH CHECK (tenant_id = app_tenant_uuid());

CREATE TABLE IF NOT EXISTS staff_tax_declarations (
  tenant_id                      UUID NOT NULL REFERENCES tenants (id),
  staff_id                       UUID NOT NULL,
  tax_year                       TEXT NOT NULL,
  declared                       JSONB NOT NULL DEFAULT '{}'::jsonb,
  previous_employer_income_cents BIGINT NOT NULL DEFAULT 0,
  previous_employer_tds_cents    BIGINT NOT NULL DEFAULT 0,
  updated_by                     TEXT,
  created_at                     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT staff_tax_declarations_pkey PRIMARY KEY (tenant_id, staff_id, tax_year),
  CONSTRAINT staff_tax_declarations_staff_fk FOREIGN KEY (tenant_id, staff_id)
    REFERENCES staff (tenant_id, id),
  CONSTRAINT staff_tax_declarations_tax_year_format CHECK (tax_year ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT staff_tax_declarations_declared_object CHECK (jsonb_typeof(declared) = 'object'),
  CONSTRAINT staff_tax_declarations_prev_income_nonneg CHECK (previous_employer_income_cents >= 0),
  CONSTRAINT staff_tax_declarations_prev_tds_nonneg CHECK (previous_employer_tds_cents >= 0)
);
COMMENT ON TABLE staff_tax_declarations IS
  'PR-B6: per-staff income-tax declarations per tax year (old-regime deductions, previous employer income/TDS) used by the monthly TDS projection.';

ALTER TABLE staff_tax_declarations ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_tax_declarations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON staff_tax_declarations;
CREATE POLICY tenant_isolation ON staff_tax_declarations
  FOR ALL
  USING (tenant_id = app_tenant_uuid())
  WITH CHECK (tenant_id = app_tenant_uuid());

-- 361: every RLS-enabled table gets the reserved-platform-tenant guard.
SELECT platform_tenant_guard_apply_all();

ALTER TABLE staff_contracts ADD COLUMN IF NOT EXISTS basic_da_cents BIGINT;
DO $b6_basic_da_check$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.staff_contracts'::regclass
       AND conname = 'staff_contracts_basic_da_cents_check'
  ) THEN
    ALTER TABLE staff_contracts
      ADD CONSTRAINT staff_contracts_basic_da_cents_check
      CHECK (basic_da_cents IS NULL OR (basic_da_cents >= 0 AND basic_da_cents <= monthly_gross_cents)) NOT VALID;
  END IF;
END
$b6_basic_da_check$;
DO $b6_basic_da_validate$
DECLARE
  was_forced boolean;
BEGIN
  SELECT relforcerowsecurity INTO was_forced
    FROM pg_class WHERE oid = 'public.staff_contracts'::regclass;
  IF was_forced THEN
    ALTER TABLE staff_contracts NO FORCE ROW LEVEL SECURITY;
  END IF;
  ALTER TABLE staff_contracts VALIDATE CONSTRAINT staff_contracts_basic_da_cents_check;
  IF was_forced THEN
    ALTER TABLE staff_contracts FORCE ROW LEVEL SECURITY;
  END IF;
END
$b6_basic_da_validate$;
COMMENT ON COLUMN staff_contracts.basic_da_cents IS
  'PR-B6: monthly Basic + DA in paise (EPF wage base). NULL = not entered; EPF wages then fall back to the contract gross.';

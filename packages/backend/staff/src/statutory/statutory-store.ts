/**
 * PR-B6 persistence for payroll statutory settings (append-only versions), staff
 * statutory profiles and tax declarations. Postgres: pg-statutory-store.ts
 * (db/sql/384, 385). In-memory: in-memory-statutory-store.ts (tests / no DATABASE_URL).
 */
import { ConflictError } from '@proctira/common';

import type { PtGender, PtSlab } from './pt.js';
import type { TaxRegime } from './tds.js';

export interface PayrollStatutorySettings {
  pt?: { byState: Record<string, { slabs: PtSlab[] }> };
  epf?: { establishmentCode?: string; restrictToCeiling?: boolean };
  esi?: { applicable?: boolean; employerCode?: string };
  tds?: { tan?: string; deductorName?: string };
  bonus?: { applicable?: boolean; ratePercent?: number; calculationCeilingCents?: number };
}

export interface StatutorySettingsVersion {
  id: string;
  tenantId: string;
  version: number;
  effectiveFrom: string;
  settings: PayrollStatutorySettings;
  note: string | null;
  createdBy: string | null;
  createdAt: Date;
}

export interface StaffStatutoryProfile {
  tenantId: string;
  staffId: string;
  uan: string | null;
  esiIpNumber: string | null;
  pan: string | null;
  pfEnrolled: boolean;
  epsEligible: boolean;
  isPwd: boolean;
  gender: PtGender | null;
  ptStateCode: string | null;
  taxRegime: TaxRegime;
  updatedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DeclaredDeductions {
  sec80cCents: number;
  sec80dCents: number;
  hraExemptCents: number;
  otherCents: number;
}

export interface StaffTaxDeclaration {
  tenantId: string;
  staffId: string;
  taxYear: string;
  declared: DeclaredDeductions;
  previousEmployerIncomeCents: number;
  previousEmployerTdsCents: number;
  updatedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AppendSettingsInput {
  id: string;
  tenantId: string;
  effectiveFrom: string;
  settings: PayrollStatutorySettings;
  note: string | null;
  createdBy: string | null;
}

/** A concurrent append took the same version number. HTTP 409. */
export class StatutorySettingsConflictError extends ConflictError {
  constructor(message: string) {
    super(message);
    this.name = 'StatutorySettingsConflictError';
  }
}

export interface StatutoryStore {
  listSettingsVersions(tenantId: string): Promise<StatutorySettingsVersion[]>;
  /** Appends the next version (number assigned in the insert). Never updates. */
  appendSettingsVersion(input: AppendSettingsInput): Promise<StatutorySettingsVersion>;
  /**
   * The version in force on `date`: latest effective_from <= `date`, then the highest
   * version among those with that date (a correction for the same month wins), or null
   * (no settings: PT not configured).
   */
  settingsFor(tenantId: string, date: string): Promise<StatutorySettingsVersion | null>;
  getProfile(tenantId: string, staffId: string): Promise<StaffStatutoryProfile | null>;
  listProfiles(tenantId: string): Promise<StaffStatutoryProfile[]>;
  upsertProfile(profile: StaffStatutoryProfile): Promise<StaffStatutoryProfile>;
  getDeclaration(
    tenantId: string,
    staffId: string,
    taxYear: string,
  ): Promise<StaffTaxDeclaration | null>;
  listDeclarations(tenantId: string, taxYear: string): Promise<StaffTaxDeclaration[]>;
  upsertDeclaration(declaration: StaffTaxDeclaration): Promise<StaffTaxDeclaration>;
}

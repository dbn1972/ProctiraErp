/**
 * PR-B6 statutory settings, staff statutory profiles and tax declarations.
 *
 * Audit (PRC-M544 sink): payroll.statutory_settings.append, staff.statutory_profile.update,
 * staff.tax_declaration.update. Audit payloads carry field names, booleans, state code,
 * regime and versions only, never a PAN, UAN, ESI IP number or an amount.
 */
import { randomUUID } from 'node:crypto';

import { ValidationError } from '@proctira/common';

import { emitStaffAudit, type StaffAuditSink } from '../staff-audit.js';
import type { StaffService } from '../staff-service.js';

import { ptSlabProblems } from './pt.js';
import {
  isConsecutiveTaxYear,
  type AppendStatutorySettingsInput,
  type StatutoryProfileInput,
  type TaxDeclarationInput,
} from './statutory-schemas.js';
import type {
  StaffStatutoryProfile,
  StaffTaxDeclaration,
  StatutorySettingsVersion,
  StatutoryStore,
} from './statutory-store.js';

const IDENTITY_FIELDS = ['uan', 'esiIpNumber', 'pan'] as const;

export class StaffStatutoryService {
  constructor(
    private readonly store: StatutoryStore,
    private readonly staffService: Pick<StaffService, 'getById'>,
    private readonly auditSink: StaffAuditSink | null = null,
  ) {}

  listSettings(tenantId: string): Promise<StatutorySettingsVersion[]> {
    return this.store.listSettingsVersions(tenantId);
  }

  async appendSettings(
    tenantId: string,
    input: AppendStatutorySettingsInput,
    actorId: string | null,
  ): Promise<StatutorySettingsVersion> {
    const problems: Array<{ field: string; rule: string; message: string }> = [];
    for (const [state, table] of Object.entries(input.settings.pt?.byState ?? {})) {
      for (const message of ptSlabProblems(table.slabs)) {
        problems.push({ field: `settings.pt.byState.${state}.slabs`, rule: 'ptSlabs', message });
      }
    }
    if (problems.length > 0) throw new ValidationError('Invalid PT slab table', problems);
    const row = await this.store.appendSettingsVersion({
      id: randomUUID(),
      tenantId,
      effectiveFrom: input.effectiveFrom,
      settings: input.settings,
      note: input.note?.trim() || null,
      createdBy: actorId,
    });
    await emitStaffAudit(this.auditSink, {
      tenantId,
      action: 'payroll.statutory_settings.append',
      entityType: 'payroll_statutory_settings',
      entityId: row.id,
      actorId,
      operation: 'CREATE',
      before: null,
      after: {
        version: row.version,
        effectiveFrom: row.effectiveFrom,
        ptStates: Object.keys(row.settings.pt?.byState ?? {}).sort(),
        esiApplicable: Boolean(row.settings.esi?.applicable),
        epfRestrictToCeiling: row.settings.epf?.restrictToCeiling ?? true,
        bonusApplicable: Boolean(row.settings.bonus?.applicable),
      },
    });
    return row;
  }

  async getProfile(tenantId: string, staffId: string): Promise<StaffStatutoryProfile | null> {
    await this.staffService.getById(tenantId, staffId);
    return this.store.getProfile(tenantId, staffId);
  }

  async putProfile(
    tenantId: string,
    staffId: string,
    input: StatutoryProfileInput,
    actorId: string | null,
  ): Promise<StaffStatutoryProfile> {
    await this.staffService.getById(tenantId, staffId);
    const existing = await this.store.getProfile(tenantId, staffId);
    const now = new Date();
    const next: StaffStatutoryProfile = {
      tenantId,
      staffId,
      uan: input.uan === undefined ? (existing?.uan ?? null) : input.uan,
      esiIpNumber:
        input.esiIpNumber === undefined ? (existing?.esiIpNumber ?? null) : input.esiIpNumber,
      pan: input.pan === undefined ? (existing?.pan ?? null) : input.pan,
      pfEnrolled: input.pfEnrolled ?? existing?.pfEnrolled ?? false,
      epsEligible: input.epsEligible ?? existing?.epsEligible ?? true,
      isPwd: input.isPwd ?? existing?.isPwd ?? false,
      gender: input.gender === undefined ? (existing?.gender ?? null) : input.gender,
      ptStateCode:
        input.ptStateCode === undefined ? (existing?.ptStateCode ?? null) : input.ptStateCode,
      taxRegime: input.taxRegime ?? existing?.taxRegime ?? 'new',
      updatedBy: actorId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    const saved = await this.store.upsertProfile(next);
    const changed = IDENTITY_FIELDS.filter((f) => (existing?.[f] ?? null) !== saved[f]);
    await emitStaffAudit(this.auditSink, {
      tenantId,
      action: 'staff.statutory_profile.update',
      entityType: 'staff_statutory_profile',
      entityId: staffId,
      actorId,
      operation: existing ? 'UPDATE' : 'CREATE',
      before: existing ? profileAuditSnapshot(existing) : null,
      after: profileAuditSnapshot(saved),
      metadata: { staffId, identityFieldsChanged: changed },
    });
    return saved;
  }

  async getDeclaration(
    tenantId: string,
    staffId: string,
    taxYear: string,
  ): Promise<StaffTaxDeclaration | null> {
    assertTaxYear(taxYear);
    await this.staffService.getById(tenantId, staffId);
    return this.store.getDeclaration(tenantId, staffId, taxYear);
  }

  async putDeclaration(
    tenantId: string,
    staffId: string,
    taxYear: string,
    input: TaxDeclarationInput,
    actorId: string | null,
  ): Promise<StaffTaxDeclaration> {
    assertTaxYear(taxYear);
    await this.staffService.getById(tenantId, staffId);
    const existing = await this.store.getDeclaration(tenantId, staffId, taxYear);
    const now = new Date();
    const saved = await this.store.upsertDeclaration({
      tenantId,
      staffId,
      taxYear,
      declared: {
        sec80cCents: input.sec80cCents ?? 0,
        sec80dCents: input.sec80dCents ?? 0,
        hraExemptCents: input.hraExemptCents ?? 0,
        otherCents: input.otherCents ?? 0,
      },
      previousEmployerIncomeCents: input.previousEmployerIncomeCents ?? 0,
      previousEmployerTdsCents: input.previousEmployerTdsCents ?? 0,
      updatedBy: actorId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    await emitStaffAudit(this.auditSink, {
      tenantId,
      action: 'staff.tax_declaration.update',
      entityType: 'staff_tax_declaration',
      entityId: `${staffId}:${taxYear}`,
      actorId,
      operation: existing ? 'UPDATE' : 'CREATE',
      before: existing ? { taxYear, fields: declaredFields(existing) } : null,
      after: { taxYear, fields: declaredFields(saved) },
      metadata: { staffId },
    });
    return saved;
  }
}

function assertTaxYear(taxYear: string): void {
  if (!isConsecutiveTaxYear(taxYear)) {
    throw new ValidationError('taxYear must be YYYY-YY for consecutive years', [
      { field: 'taxYear', rule: 'taxYear', message: 'use for example 2026-27' },
    ]);
  }
}

/** Field names only: which identifiers are present, never their values. */
function profileAuditSnapshot(p: StaffStatutoryProfile): Record<string, unknown> {
  return {
    hasUan: p.uan !== null,
    hasEsiIpNumber: p.esiIpNumber !== null,
    hasPan: p.pan !== null,
    pfEnrolled: p.pfEnrolled,
    epsEligible: p.epsEligible,
    isPwd: p.isPwd,
    ptStateCode: p.ptStateCode,
    taxRegime: p.taxRegime,
  };
}

/** Names of the declaration fields that are non-zero (no amounts). */
function declaredFields(d: StaffTaxDeclaration): string[] {
  const all: Record<string, number> = {
    ...d.declared,
    previousEmployerIncomeCents: d.previousEmployerIncomeCents,
    previousEmployerTdsCents: d.previousEmployerTdsCents,
  };
  return Object.entries(all)
    .filter(([, v]) => v > 0)
    .map(([k]) => k)
    .sort();
}

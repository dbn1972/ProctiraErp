/** PR-B6 in-memory statutory store (unit tests / no DATABASE_URL). */
import {
  StatutorySettingsConflictError,
  type AppendSettingsInput,
  type StaffStatutoryProfile,
  type StaffTaxDeclaration,
  type StatutorySettingsVersion,
  type StatutoryStore,
} from './statutory-store.js';

const clone = <T>(v: T): T => structuredClone(v);

export class InMemoryStatutoryStore implements StatutoryStore {
  private readonly settings: StatutorySettingsVersion[] = [];
  private readonly profiles = new Map<string, StaffStatutoryProfile>();
  private readonly declarations = new Map<string, StaffTaxDeclaration>();

  async listSettingsVersions(tenantId: string): Promise<StatutorySettingsVersion[]> {
    return this.settings
      .filter((s) => s.tenantId === tenantId)
      .sort((a, b) => b.version - a.version)
      .map(clone);
  }

  async appendSettingsVersion(input: AppendSettingsInput): Promise<StatutorySettingsVersion> {
    const mine = this.settings.filter((s) => s.tenantId === input.tenantId);
    if (mine.some((s) => s.effectiveFrom === input.effectiveFrom)) {
      throw new StatutorySettingsConflictError(
        `A statutory settings version effective from ${input.effectiveFrom} already exists`,
      );
    }
    const row: StatutorySettingsVersion = {
      ...clone(input),
      version: mine.reduce((m, s) => Math.max(m, s.version), 0) + 1,
      createdAt: new Date(),
    };
    this.settings.push(row);
    return clone(row);
  }

  async settingsFor(tenantId: string, date: string): Promise<StatutorySettingsVersion | null> {
    const hit = this.settings
      .filter((s) => s.tenantId === tenantId && s.effectiveFrom <= date)
      .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
    return hit ? clone(hit) : null;
  }

  async getProfile(tenantId: string, staffId: string): Promise<StaffStatutoryProfile | null> {
    const row = this.profiles.get(`${tenantId}:${staffId}`);
    return row ? clone(row) : null;
  }

  async listProfiles(tenantId: string): Promise<StaffStatutoryProfile[]> {
    return [...this.profiles.values()].filter((p) => p.tenantId === tenantId).map(clone);
  }

  async upsertProfile(profile: StaffStatutoryProfile): Promise<StaffStatutoryProfile> {
    const key = `${profile.tenantId}:${profile.staffId}`;
    const existing = this.profiles.get(key);
    const row = { ...clone(profile), createdAt: existing?.createdAt ?? profile.createdAt };
    this.profiles.set(key, row);
    return clone(row);
  }

  async getDeclaration(
    tenantId: string,
    staffId: string,
    taxYear: string,
  ): Promise<StaffTaxDeclaration | null> {
    const row = this.declarations.get(`${tenantId}:${staffId}:${taxYear}`);
    return row ? clone(row) : null;
  }

  async listDeclarations(tenantId: string, taxYear: string): Promise<StaffTaxDeclaration[]> {
    return [...this.declarations.values()]
      .filter((d) => d.tenantId === tenantId && d.taxYear === taxYear)
      .map(clone);
  }

  async upsertDeclaration(declaration: StaffTaxDeclaration): Promise<StaffTaxDeclaration> {
    const key = `${declaration.tenantId}:${declaration.staffId}:${declaration.taxYear}`;
    const existing = this.declarations.get(key);
    const row = { ...clone(declaration), createdAt: existing?.createdAt ?? declaration.createdAt };
    this.declarations.set(key, row);
    return clone(row);
  }
}

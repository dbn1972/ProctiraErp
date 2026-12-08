import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PLATFORM_AUDIT_TENANT_ID,
  PLATFORM_TENANT_CLAIM,
  auditTenantIdForClaim,
  isPlatformAuditTenantId,
  isPlatformPrincipalTenant,
} from './platform-audit-tenant.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SCHOOL_TENANT = '6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

describe('D36 reserved platform audit tenant constants', () => {
  it('is a lowercase canonical v4 uuid', () => {
    expect(PLATFORM_AUDIT_TENANT_ID).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(PLATFORM_TENANT_CLAIM).toBe('platform');
  });

  it('recognises uppercase and space-padded variants of the reserved id', () => {
    expect(isPlatformAuditTenantId(PLATFORM_AUDIT_TENANT_ID)).toBe(true);
    expect(isPlatformAuditTenantId(` ${PLATFORM_AUDIT_TENANT_ID.toUpperCase()} `)).toBe(true);
    expect(isPlatformAuditTenantId(SCHOOL_TENANT)).toBe(false);
    expect(isPlatformAuditTenantId('platform')).toBe(false);
    expect(isPlatformAuditTenantId(undefined)).toBe(false);
    expect(isPlatformAuditTenantId(42)).toBe(false);
  });

  it('treats the platform claim and the reserved id as platform principals only', () => {
    expect(isPlatformPrincipalTenant('platform')).toBe(true);
    expect(isPlatformPrincipalTenant(' Platform ')).toBe(true);
    expect(isPlatformPrincipalTenant(PLATFORM_AUDIT_TENANT_ID)).toBe(true);
    expect(isPlatformPrincipalTenant(SCHOOL_TENANT)).toBe(false);
    expect(isPlatformPrincipalTenant('anonymous')).toBe(false);
    expect(isPlatformPrincipalTenant(null)).toBe(false);
  });

  it('maps only the platform claim to the reserved audit tenant', () => {
    expect(auditTenantIdForClaim('platform')).toBe(PLATFORM_AUDIT_TENANT_ID);
    expect(auditTenantIdForClaim(SCHOOL_TENANT)).toBe(SCHOOL_TENANT);
    expect(auditTenantIdForClaim('anonymous')).toBe('anonymous');
  });

  it.each([
    'db/sql/360_platform_audit_tenant.sql',
    'db/sql/361_platform_tenant_rls_guard.sql',
    'tools/scripts/check-migration-tenant-inserts.mjs',
  ])('%s uses the same reserved id literal', (file) => {
    expect(readFileSync(path.join(repoRoot, file), 'utf8')).toContain(PLATFORM_AUDIT_TENANT_ID);
  });
});

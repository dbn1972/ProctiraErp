/**
 * The leak-detector assertions are what make the isolation gate fail on a
 * cross-tenant artefact, so both their pass and throw paths are pinned here.
 * PRC-L494 retired the search suite that used to exercise them indirectly.
 *
 * Charter: Section 39 (Tenant Isolation Verification)
 */
import { describe, expect, it } from 'vitest';

import {
  TenantIsolationLeakError,
  assertContainsTenant,
  assertNoForeignTenant,
  assertNoForeignTenantInString,
} from './leak-detector.js';

describe('leak-detector', () => {
  it('assertNoForeignTenant accepts same-tenant records and throws on a foreign one', () => {
    expect(() =>
      assertNoForeignTenant('records', 't-a', [{ tenantId: 't-a' }, { tenantId: 't-a' }]),
    ).not.toThrow();

    const foreign = { tenantId: 't-b' };
    let caught: unknown;
    try {
      assertNoForeignTenant('records', 't-a', [{ tenantId: 't-a' }, foreign]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TenantIsolationLeakError);
    const leak = caught as TenantIsolationLeakError;
    expect(leak.code).toBe('TENANT_ISOLATION_LEAK');
    expect(leak.name).toBe('TenantIsolationLeakError');
    expect(leak.category).toBe('records');
    expect(leak.expectedTenantId).toBe('t-a');
    expect(leak.leakedTenantId).toBe('t-b');
    expect(leak.evidence).toBe(foreign);
    expect(leak.message).toContain('expected tenantId=t-a but found tenantId=t-b');
  });

  it('assertNoForeignTenantInString skips the expected tenant and throws on a foreign id', () => {
    expect(() =>
      assertNoForeignTenantInString('topic', 't-a', 'events.t-a.created', ['t-a', 't-b']),
    ).not.toThrow();
    expect(() =>
      assertNoForeignTenantInString('topic', 't-a', 'events.t-b.created', ['t-a', 't-b']),
    ).toThrow(TenantIsolationLeakError);
  });

  it('assertContainsTenant throws when the expected tenant id is missing', () => {
    expect(() => assertContainsTenant('cache-key', 't-a', 'cache:t-a:x')).not.toThrow();
    expect(() => assertContainsTenant('cache-key', 't-a', 'cache:t-b:x')).toThrow(
      /found tenantId=<<missing>>/,
    );
  });
});

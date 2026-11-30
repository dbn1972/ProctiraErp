/**
 * @vitest-environment node
 *
 * PRC-L032 / PRC-L256: audit retention cannot be lowered below the statutory
 * floor (12 months) from the UI; the server action rejects it and never calls
 * the gateway with a sub-floor value.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const saveAuditRetention = vi.fn();
const runAuditArchival = vi.fn();
const verifyAuditChain = vi.fn();
const sessionRoles = vi.hoisted(() => ({ ids: ['platform_admin'] as string[] }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/api/platform.server', () => ({
  saveAuditRetention: (...a: unknown[]) => saveAuditRetention(...a),
  runAuditArchival: (...a: unknown[]) => runAuditArchival(...a),
  verifyAuditChain: (...a: unknown[]) => verifyAuditChain(...a),
}));
vi.mock('@/lib/auth/server', () => ({
  requireSession: vi.fn(async () => ({
    accessToken: 't',
    refreshToken: null,
    isExpired: false,
    user: {
      sub: 'u-1',
      tenantId: 't-1',
      email: 'u@t.test',
      roles: sessionRoles.ids.map((roleId) => ({ roleId, roleName: roleId, areaId: 'root' })),
      iat: 0,
      exp: 9999999999,
    },
  })),
}));

import { runArchivalAction, saveRetentionAction, verifyAuditChainAction } from './actions';
import { AUDIT_RETENTION_HARD_FLOOR_MONTHS, minAuditRetentionMonths } from './retention-policy';

const ORIGINAL_MIN = process.env.AUDIT_RETENTION_MIN_MONTHS;

beforeEach(() => {
  sessionRoles.ids = ['platform_admin'];
  runAuditArchival.mockReset().mockResolvedValue({ archivedCount: 0, cutoffDate: '2020-01-01' });
  verifyAuditChain.mockReset().mockResolvedValue({ access: 'ok', data: null });
  saveAuditRetention.mockReset().mockResolvedValue(undefined);
  delete process.env.AUDIT_RETENTION_MIN_MONTHS;
});

afterEach(() => {
  if (ORIGINAL_MIN === undefined) delete process.env.AUDIT_RETENTION_MIN_MONTHS;
  else process.env.AUDIT_RETENTION_MIN_MONTHS = ORIGINAL_MIN;
});

describe('audit retention floor (PRC-L032/PRC-L256)', () => {
  it('rejects a 1-month retention and does not call the gateway', async () => {
    const res = await saveRetentionAction({
      retentionMonths: 1,
      archivalEnabled: false,
      archivalDestination: null,
    });
    expect(res.status).toBe('error');
    expect(res.fieldErrors?.retentionMonths).toMatch(/At least 12 months/);
    expect(saveAuditRetention).not.toHaveBeenCalled();
  });

  it('accepts a value at or above the floor', async () => {
    const res = await saveRetentionAction({
      retentionMonths: 12,
      archivalEnabled: false,
      archivalDestination: null,
    });
    expect(res.status).toBe('success');
    expect(saveAuditRetention).toHaveBeenCalledWith(
      expect.objectContaining({ retentionMonths: 12 }),
    );
  });

  it('honours a higher configured minimum but never below the hard floor', () => {
    expect(minAuditRetentionMonths()).toBe(AUDIT_RETENTION_HARD_FLOOR_MONTHS);
    process.env.AUDIT_RETENTION_MIN_MONTHS = '24';
    expect(minAuditRetentionMonths()).toBe(24);
    process.env.AUDIT_RETENTION_MIN_MONTHS = '3';
    expect(minAuditRetentionMonths()).toBe(AUDIT_RETENTION_HARD_FLOOR_MONTHS);
  });
});

describe('AIT-T01-004: retention, archival and chain verification stay platform-only', () => {
  it('refuses a tenant admin session without calling the gateway', async () => {
    sessionRoles.ids = ['admin'];
    const saved = await saveRetentionAction({
      retentionMonths: 24,
      archivalEnabled: false,
      archivalDestination: null,
    });
    expect(saved).toEqual({
      status: 'error',
      message: 'Platform administrator access is required.',
    });
    expect(saveAuditRetention).not.toHaveBeenCalled();
    const archived = await runArchivalAction();
    expect(archived.status).toBe('error');
    expect(runAuditArchival).not.toHaveBeenCalled();
    expect(await verifyAuditChainAction()).toEqual({ verification: null, forbidden: true });
    expect(verifyAuditChain).not.toHaveBeenCalled();
  });

  it('lets a platform admin session run archival and verification', async () => {
    expect((await runArchivalAction()).status).toBe('success');
    expect(runAuditArchival).toHaveBeenCalledTimes(1);
    expect(await verifyAuditChainAction()).toEqual({ verification: null, forbidden: false });
    expect(verifyAuditChain).toHaveBeenCalledTimes(1);
  });
});

/**
 * AIT-T01-004 / PRC-L280: the tenant admin opens its own audit log read-only.
 * The gateway serves GET /audit-logs to the tenant admin (`audit-read`), but
 * retention, archival, chain verification and the DSAR export stay platform
 * control-plane actions, so the page offers them only to a platform session.
 */
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AuditLogsPage from './page';

const sessionRoles = vi.hoisted(() => ({ ids: ['admin'] as string[] }));
const api = vi.hoisted(() => ({ listAuditLogs: vi.fn(), getAuditRetention: vi.fn() }));

vi.mock('@/lib/api/platform.server', () => api);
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
vi.mock('@/components/DocumentTitle', () => ({ DocumentTitle: () => null }));
vi.mock('@/components/audit/chain-integrity-card', () => ({
  ChainIntegrityCard: () => <div data-testid="chain-integrity-card" />,
}));
vi.mock('@/components/audit/audit-integrity-panel', () => ({
  RetentionPolicyForm: () => <div data-testid="retention-policy-form" />,
}));

beforeEach(() => {
  sessionRoles.ids = ['admin'];
  api.listAuditLogs.mockReset().mockResolvedValue({
    data: [
      {
        id: 'a-1',
        timestamp: '2026-11-01T10:00:00.000Z',
        operation: 'UPDATE',
        entityType: 'student',
        entityId: 's-1',
        userId: 'u-1',
        userName: 'Admin',
        ipAddress: null,
        changedFields: ['name'],
      },
    ],
    meta: { page: 1, pageSize: 25, totalItems: 1, totalPages: 1 },
    source: 'gateway',
    access: 'ok',
  });
  api.getAuditRetention.mockReset().mockResolvedValue({
    data: { retentionMonths: 24, archivalEnabled: false, archivalDestination: null },
    source: 'gateway',
    access: 'ok',
  });
});

describe('audit logs page (AIT-T01-004)', () => {
  it('shows a tenant admin the entries without platform controls', async () => {
    render(await AuditLogsPage({}));
    expect(screen.getAllByTestId('audit-log-row')).toHaveLength(1);
    expect(screen.queryByTestId('dsar-link')).toBeNull();
    expect(screen.queryByTestId('chain-integrity-card')).toBeNull();
    expect(screen.queryByTestId('retention-policy-form')).toBeNull();
    expect(api.getAuditRetention).not.toHaveBeenCalled();
  });

  it('shows a platform admin the retention, chain and DSAR controls', async () => {
    sessionRoles.ids = ['platform_admin'];
    render(await AuditLogsPage({}));
    expect(screen.getAllByTestId('audit-log-row')).toHaveLength(1);
    expect(screen.getByTestId('dsar-link')).toBeTruthy();
    expect(screen.getByTestId('chain-integrity-card')).toBeTruthy();
    expect(screen.getByTestId('retention-policy-form')).toBeTruthy();
  });
});

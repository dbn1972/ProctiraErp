/**
 * AIT-T01-004: /audit-logs opens to the tenant admin, but the DSAR export
 * (POST /audit-logs/dsar/:subjectId/export, gateway `platform`) stays a
 * platform control-plane screen.
 */
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DsarLayout from './layout';

const sessionRoles = vi.hoisted(() => ({ ids: ['admin'] as string[] }));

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

beforeEach(() => {
  sessionRoles.ids = ['admin'];
});

describe('DSAR export layout (AIT-T01-004)', () => {
  it('denies a tenant admin', async () => {
    render(await DsarLayout({ children: <p data-testid="dsar-child" /> }));
    expect(screen.getByTestId('route-access-denied')).toBeTruthy();
    expect(screen.queryByTestId('dsar-child')).toBeNull();
  });

  it('opens for a platform admin', async () => {
    sessionRoles.ids = ['platform_admin'];
    render(await DsarLayout({ children: <p data-testid="dsar-child" /> }));
    expect(screen.getByTestId('dsar-child')).toBeTruthy();
  });
});

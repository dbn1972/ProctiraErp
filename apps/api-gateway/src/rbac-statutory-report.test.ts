/**
 * Statutory PR-A (decision k): the gateway `statutory-report` resource.
 *
 * | path                                   | method | resource / action          |
 * | /api/v1/reports/statutory/*            | GET    | statutory-report:read      |
 * | /api/v1/reports/statutory/generate     | POST   | statutory-report:create    |
 * | /api/v1/reports/generate (catalogue)   | POST   | report:create (unchanged)  |
 *
 * Admitted: admin (manage), principal, accountant, bursar, finance_officer.
 * Refused: teacher, staff, HR, registrar, exam and portal roles. The report
 * package then decides each report key (statutory/access.ts).
 */
import { describe, expect, it } from 'vitest';

import { CREDENTIAL_HARD_DENY_RESOURCES } from './credential-principals.js';
import { resolveExactMutatingAuthz } from './mutating-route-authz.js';
import { actionForMethod, createGatewayRbacRegistry, resourceForApiPath } from './rbac-registry.js';

const registry = createGatewayRbacRegistry();

/** What the gateway RBAC hook checks for a request: the exact guard for writes, else the path. */
function admitted(roleId: string, method: string, path: string): boolean {
  const exact = resolveExactMutatingAuthz(method, path);
  const resource = exact?.resource ?? resourceForApiPath(path)!;
  const action = exact?.action ?? actionForMethod(method);
  return registry.roleHasPermission(roleId, resource, action);
}

const ADMITTED = ['admin', 'principal', 'accountant', 'bursar', 'finance_officer'];
const REFUSED = [
  'teacher',
  'staff',
  'hr_officer',
  'staff_admin',
  'registrar',
  'admissions_officer',
  'examinations_officer',
  'nurse',
  'guardian',
  'parent',
  'student',
];

describe('gateway statutory-report resource', () => {
  it('maps the statutory sub-path to its own resource and the generate POST to create', () => {
    expect(resourceForApiPath('/api/v1/reports/statutory/catalogue')).toBe('statutory-report');
    expect(resourceForApiPath('/api/v1/reports/statutory/artifacts/x/download')).toBe(
      'statutory-report',
    );
    expect(resourceForApiPath('/api/v1/reports/catalogue')).toBe('report');
    expect(resolveExactMutatingAuthz('POST', '/api/v1/reports/statutory/generate')).toMatchObject({
      resource: 'statutory-report',
      action: 'create',
      ruleId: 'reports.statutory',
    });
    expect(resolveExactMutatingAuthz('POST', '/api/v1/reports/generate')).toMatchObject({
      resource: 'report',
      action: 'create',
    });
  });

  it('admits admin, principal and the accounts roles to generate and download', () => {
    for (const role of ADMITTED) {
      expect(admitted(role, 'POST', '/api/v1/reports/statutory/generate'), role).toBe(true);
      expect(admitted(role, 'GET', '/api/v1/reports/statutory/catalogue'), role).toBe(true);
      expect(admitted(role, 'GET', '/api/v1/reports/statutory/artifacts/a/download'), role).toBe(
        true,
      );
    }
  });

  it('keeps the catalogue generate closed to the accounts roles (no report:create widening)', () => {
    for (const role of ['accountant', 'bursar', 'finance_officer']) {
      expect(admitted(role, 'POST', '/api/v1/reports/generate'), role).toBe(false);
      expect(registry.roleHasPermission(role, 'report', 'read'), role).toBe(false);
    }
  });

  it('refuses teaching, HR, registrar, exam and portal roles on every statutory path', () => {
    for (const role of REFUSED) {
      expect(admitted(role, 'POST', '/api/v1/reports/statutory/generate'), role).toBe(false);
      expect(admitted(role, 'GET', '/api/v1/reports/statutory/catalogue'), role).toBe(false);
      expect(admitted(role, 'GET', '/api/v1/reports/statutory/runs'), role).toBe(false);
    }
    expect(admitted('teacher', 'POST', '/api/v1/reports/generate')).toBe(false);
  });

  it('is never reachable with an API key', () => {
    expect(CREDENTIAL_HARD_DENY_RESOURCES.has('statutory-report')).toBe(true);
  });
});

import { expect, type APIRequestContext } from '@playwright/test';
import { createSignedJwt } from '../fixtures/fake-session';

const GATEWAY_URL =
  process.env.E2E_GATEWAY_URL ?? process.env.NEXT_PUBLIC_GATEWAY_URL ?? 'http://127.0.0.1:3000';

/** Students `db/seeds/006_sunrise_public_school_demo.sql` enrols at Sunrise Mayur Vihar. */
export const MAYUR_SEEDED_STUDENTS = 1240;

export interface CountSession {
  sub: string;
  tenantId: string;
  roles: Array<{ roleId: string; roleName: string; areaId: string | null }>;
}

async function gatewayGet(
  request: APIRequestContext,
  session: CountSession,
  path: string,
): Promise<Record<string, unknown>> {
  const res = await request.get(`${GATEWAY_URL}/api/v1${path}`, {
    headers: {
      Authorization: `Bearer ${createSignedJwt({ ...session })}`,
      'X-Tenant-ID': session.tenantId,
    },
  });
  const body = (await res.json()) as Record<string, unknown>;
  expect(res.status(), `GET ${path}: ${JSON.stringify(body)}`).toBe(200);
  return body;
}

/**
 * E3R2-N1: the school's student count as the screen shows it (en-IN grouping, as the overview,
 * the school report and the tenant switcher format it). The value comes from the gateway read
 * that screen uses, because a long-lived stack (UAT) can hold enrolments added after the seed.
 * It must still be at least the seeded count, so a lost seed or an empty read still fails.
 */
export async function overviewStudentCount(
  request: APIRequestContext,
  session: CountSession,
  institutionId: string,
  seeded: number,
): Promise<string> {
  const body = await gatewayGet(
    request,
    session,
    `/institutions/${encodeURIComponent(institutionId)}/overview`,
  );
  expect(body.studentsAvailable, 'overview studentsAvailable').toBe(true);
  return formatAtLeast(body.students, seeded);
}

/** Same as `overviewStudentCount`, from the tenant switcher's `/institutions/directory-context`. */
export async function directoryStudentCount(
  request: APIRequestContext,
  session: CountSession,
  institutionId: string,
  seeded: number,
): Promise<string> {
  const body = await gatewayGet(request, session, '/institutions/directory-context');
  const schools = (body.schools ?? {}) as Record<string, { studentCount?: unknown }>;
  return formatAtLeast(schools[institutionId]?.studentCount, seeded);
}

function formatAtLeast(value: unknown, seeded: number): string {
  expect(typeof value, 'student count is a number').toBe('number');
  expect(value as number).toBeGreaterThanOrEqual(seeded);
  return (value as number).toLocaleString('en-IN');
}

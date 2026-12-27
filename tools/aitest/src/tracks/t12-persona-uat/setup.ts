/**
 * Persona prerequisites on a throwaway stack.
 *
 * Credentials: the foundation's ensureKeycloakUsers writes one Keycloak user
 * per UAT role user and keeps the generated passwords in
 * <projectDir>/keycloak-users.tsv (mode 600). They are read here in-process
 * and typed into the sign-in form; they never reach argv or a log.
 *
 * Portal links: the parent and student portals show data only for records
 * linked to the signed-in account. A port of
 * tools/scripts/uatenv/uatenv-link-portal-users.sh for the aitest stack: one
 * gateway password sign-in creates the local user ids of uat-parent and
 * uat-student, then (as the migrator, app.tenant_id bound to S) uat-parent
 * joins the student's custody household with an active parent_child_links row
 * and the student's custom_data.user_id is set to uat-student's local id.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { stackSecrets, TENANTS, withPg, type StackContext } from '../../foundation/index.js';

export const PORTAL_STUDENT_ID = '00000000-0000-4000-8000-00000000a5b1';
export const USER_DOMAIN = 'proctira-aitest.test';

export function usernameFor(prefix: string): string {
  return `${prefix}@${USER_DOMAIN}`;
}

/** Password of an aitest Keycloak user (never log the return value). */
export function passwordFor(ctx: StackContext, prefix: string): string {
  const file = join(ctx.state.projectDir, 'keycloak-users.tsv');
  if (!existsSync(file)) throw new Error('keycloak-users.tsv missing: the stack needs --keycloak');
  const row = readFileSync(file, 'utf8')
    .split('\n')
    .slice(1)
    .map((l) => l.split('\t'))
    .find((c) => c[0] === usernameFor(prefix));
  if (!row?.[4]) throw new Error(`no Keycloak user ${usernameFor(prefix)} in the stack`);
  return row[4];
}

async function gatewayPasswordLogin(ctx: StackContext, prefix: string): Promise<number> {
  const res = await fetch(new URL('/api/v1/auth/password', ctx.state.urls.gateways[0]), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-id': TENANTS.S.id },
    body: JSON.stringify({ username: usernameFor(prefix), password: passwordFor(ctx, prefix) }),
    signal: AbortSignal.timeout(30_000),
  });
  return res.status;
}

/**
 * The realm file registers the gateway's single sign-on callback only for the
 * developer ports (3000/3200), so Keycloak refuses the throwaway gateway's
 * callback ("Invalid parameter: redirect_uri"). An operator registers the
 * deployment's callback URL on the client; this does the same for the stack's
 * gateway so "Sign in with your organization" can be followed. Returns the
 * callback URL added (or already present).
 */
export async function registerSsoCallback(ctx: StackContext): Promise<string> {
  const kc = `http://127.0.0.1:${ctx.state.ports.keycloak}`;
  const gateway = ctx.state.urls.gateways[0];
  if (!gateway) throw new Error('the stack has no gateway');
  const callback = `${gateway}/api/v1/auth/callback`;
  const tok = await fetch(`${kc}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'admin-cli',
      username: 'admin',
      password: stackSecrets(ctx.state).keycloakAdminPassword,
    }).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  if (!tok.ok) throw new Error(`Keycloak admin token HTTP ${tok.status}`);
  const auth = {
    authorization: `Bearer ${String(((await tok.json()) as { access_token: string }).access_token)}`,
  };
  const base = `${kc}/admin/realms/proctira/clients`;
  const list = (await (
    await fetch(`${base}?clientId=proctira-gateway`, {
      headers: auth,
      signal: AbortSignal.timeout(30_000),
    })
  ).json()) as Array<{ id: string; redirectUris?: string[] }>;
  const client = list[0];
  if (!client) throw new Error('Keycloak client proctira-gateway not found');
  const uris = client.redirectUris ?? [];
  if (!uris.includes(callback)) {
    const res = await fetch(`${base}/${client.id}`, {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ ...client, redirectUris: [...uris, callback] }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Keycloak client update HTTP ${res.status}`);
  }
  return callback;
}

/** Gateway base URL, tenant and bearer token of one signed-in persona. */
export interface GatewaySession {
  gateway: string;
  tenantId: string;
  token: string;
}

/** Gateway password sign-in; the token is returned in-process (never log it). */
export async function gatewaySession(
  gateway: string,
  tenantId: string,
  username: string,
  password: string,
): Promise<GatewaySession> {
  const res = await fetch(new URL('/api/v1/auth/password', gateway), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-id': tenantId },
    body: JSON.stringify({ username, password }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json().catch(() => ({}))) as { accessToken?: string };
  if (res.status !== 200 || !body.accessToken)
    throw new Error(`gateway password sign-in HTTP ${res.status}`);
  return { gateway, tenantId, token: body.accessToken };
}

/** Bed labels the warden persona creates in set-up-hostel (`Bed {{run}}`, 6 hex run id). */
export const PERSONA_BED_LABEL = /^Bed [0-9a-f]{6}$/;

async function gatewayJson<T>(s: GatewaySession, method: 'GET' | 'POST', path: string): Promise<T> {
  const res = await fetch(new URL(`/api/v1${path}`, s.gateway), {
    method,
    headers: {
      authorization: `Bearer ${s.token}`,
      'x-tenant-id': s.tenantId,
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
    },
    ...(method === 'POST' ? { body: '{}' } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`${method} ${path.replace(/\?.*$/, '')} HTTP ${res.status}`);
  return (await res.json()) as T;
}

/**
 * E4R3-N2: warden:assign-bed assigns the persona student (PORTAL_STUDENT_ID, Aarav Mehta)
 * on every run, and a student may hold one active bed. On a reused stack or the persistent
 * UAT the previous run's assignment is still active, so the next assign gets 409. The web
 * has no end-assignment control, so before the run this vacates, as the warden through
 * POST /hostel/assignments/:id/vacate (the product's checkout), the student's active
 * assignments on beds an earlier persona run created (PERSONA_BED_LABEL). Assignments on
 * any other bed are left alone. Returns the vacated assignment ids (empty on a fresh stack).
 */
export async function releasePersonaBeds(
  s: GatewaySession,
  studentId = PORTAL_STUDENT_ID,
): Promise<string[]> {
  const beds = await gatewayJson<{ data: Array<{ id: string; bedLabel: string }> }>(
    s,
    'GET',
    '/hostel/beds',
  );
  const personaBeds = new Set(
    beds.data.filter((b) => PERSONA_BED_LABEL.test(b.bedLabel)).map((b) => b.id),
  );
  const stale: string[] = [];
  for (let page = 1; ; page += 1) {
    const list = await gatewayJson<{
      data: Array<{ id: string; studentId: string; bedId: string; isActive: boolean }>;
      meta?: { totalPages?: number };
    }>(s, 'GET', `/hostel/assignments?page=${page}&pageSize=100`);
    for (const a of list.data)
      if (a.isActive && a.studentId === studentId && personaBeds.has(a.bedId)) stale.push(a.id);
    if (page >= (list.meta?.totalPages ?? 0)) break;
  }
  for (const id of stale) await gatewayJson(s, 'POST', `/hostel/assignments/${id}/vacate`);
  return stale;
}

export interface PortalLinks {
  parentLinks: number;
  studentBindings: number;
}

/**
 * Teacher persona's staff record (demo seed, Neha Verma): primary teacher of
 * section G9B-MATH (TEACHER_SECTION_ID) at Mayur Vihar with an active
 * assignment there. Teachers may write grades only for sections they teach
 * (PRC-H066) and attendance only for classes they are assigned to (PRC-M172),
 * both through `staff.user_id`. No seeded staff row has both a class
 * assignment and a section, so setup also gives this staff member class B
 * (TEACHER_CLASS_ID): what a principal does with "Give a teacher a class and
 * subject" (manual chapter 11). Without it the teacher persona could not mark
 * any class.
 */
export const TEACHER_STAFF_ID = '00000000-0000-4000-8000-00000000a593';
export const TEACHER_CLASS_ID = '00000000-0000-4000-8000-00000000a562';
export const TEACHER_SECTION_ID = '00000000-0000-4000-8000-00000000a572';
const TEACHER_INSTITUTION_ID = '00000000-0000-4000-8000-00000000a551';

/** Links uat-teacher's token subject to TEACHER_STAFF_ID; returns rows updated. */
export async function bindTeacherToStaff(ctx: StackContext): Promise<number> {
  // The gateway links a Keycloak user to a local user id on first sign-in and
  // uses that id as the request subject, so staff.user_id holds the local id.
  const status = await gatewayPasswordLogin(ctx, 'uat-teacher');
  if (status !== 200) throw new Error(`uat-teacher: gateway password sign-in HTTP ${status}`);
  const tenant = TENANTS.S.id;
  return withPg(ctx.db.migratorUrl(), async (c) => {
    await c.query('BEGIN');
    try {
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
      const ids = await c.query<{ user_id: string }>(
        `SELECT data->>'id' AS user_id FROM control_plane_documents
          WHERE collection = 'auth.keycloak_users' AND tenant_id::text = $1
            AND split_part(id, ':', 2) = $2`,
        [tenant, usernameFor('uat-teacher')],
      );
      const userId = ids.rows[0]?.user_id;
      if (!userId) throw new Error('uat-teacher local identity not found');
      await c.query(
        `UPDATE staff SET user_id = NULL WHERE tenant_id = $1::uuid AND user_id = $2 AND id <> $3::uuid`,
        [tenant, userId, TEACHER_STAFF_ID],
      );
      const res = await c.query(
        `UPDATE staff SET user_id = $1 WHERE tenant_id = $2::uuid AND id = $3::uuid`,
        [userId, tenant, TEACHER_STAFF_ID],
      );
      await c.query(
        `INSERT INTO staff_assignments (tenant_id, staff_id, institution_id, class_id, role,
                                        allocation_percentage, start_date, status)
         SELECT $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'Class teacher', 20, DATE '2026-04-01', 'ACTIVE'
          WHERE NOT EXISTS (SELECT 1 FROM staff_assignments
                             WHERE tenant_id = $1::uuid AND staff_id = $2::uuid AND class_id = $4::uuid
                               AND status = 'ACTIVE')`,
        [tenant, TEACHER_STAFF_ID, TEACHER_INSTITUTION_ID, TEACHER_CLASS_ID],
      );
      await c.query('COMMIT');
      return res.rowCount ?? 0;
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    }
  });
}

/**
 * Nurse persona's staff record. In Keycloak mode the token carries no school
 * claim, so a school-bound health role is scoped by its staff assignments
 * (`staff.user_id`, W1-SEC-04): a nurse with no assignment may not read or
 * write any student's health record. Setup does what a school administrator
 * does when the nurse joins (manual chapter 11, add staff and assign to a
 * school): a staff record for uat-nurse with an active assignment at Mayur
 * Vihar, the school of the persona's students. The health package reads the
 * link from `staff.custom_data.userId` (pg-actor-institution-assignments.ts),
 * so both the column and that key are set.
 */
export const NURSE_STAFF_ID = '00000000-0000-4000-8000-0000000a1251';
/** Links uat-nurse's token subject to NURSE_STAFF_ID at the teacher's school; returns 1. */
export async function bindNurseToStaff(ctx: StackContext): Promise<number> {
  const status = await gatewayPasswordLogin(ctx, 'uat-nurse');
  if (status !== 200) throw new Error(`uat-nurse: gateway password sign-in HTTP ${status}`);
  const tenant = TENANTS.S.id;
  return withPg(ctx.db.migratorUrl(), async (c) => {
    await c.query('BEGIN');
    try {
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
      const ids = await c.query<{ user_id: string }>(
        `SELECT data->>'id' AS user_id FROM control_plane_documents
          WHERE collection = 'auth.keycloak_users' AND tenant_id::text = $1
            AND split_part(id, ':', 2) = $2`,
        [tenant, usernameFor('uat-nurse')],
      );
      const userId = ids.rows[0]?.user_id;
      if (!userId) throw new Error('uat-nurse local identity not found');
      await c.query(
        `UPDATE staff SET user_id = NULL WHERE tenant_id = $1::uuid AND user_id = $2 AND id <> $3::uuid`,
        [tenant, userId, NURSE_STAFF_ID],
      );
      const res = await c.query(
        `INSERT INTO staff (id, tenant_id, first_name, last_name, date_of_birth, identity_number,
                            custom_data, user_id)
         VALUES ($1::uuid, $2::uuid, 'Persona', 'Nurse', DATE '1990-01-01', 'AITEST-NURSE-1',
                 jsonb_build_object('userId', $3::text), $3::uuid)
         ON CONFLICT (id) DO UPDATE SET user_id = EXCLUDED.user_id, custom_data = EXCLUDED.custom_data`,
        [NURSE_STAFF_ID, tenant, userId],
      );
      await c.query(
        `INSERT INTO staff_assignments (tenant_id, staff_id, institution_id, role,
                                        allocation_percentage, start_date, status)
         SELECT $1::uuid, $2::uuid, $3::uuid, 'School nurse', 100, DATE '2026-04-01', 'ACTIVE'
          WHERE NOT EXISTS (SELECT 1 FROM staff_assignments
                             WHERE tenant_id = $1::uuid AND staff_id = $2::uuid
                               AND institution_id = $3::uuid AND status = 'ACTIVE')`,
        [tenant, NURSE_STAFF_ID, TEACHER_INSTITUTION_ID],
      );
      await c.query('COMMIT');
      return res.rowCount ?? 0;
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    }
  });
}
export async function linkPortalUsers(ctx: StackContext): Promise<PortalLinks> {
  for (const prefix of ['uat-parent', 'uat-student']) {
    const status = await gatewayPasswordLogin(ctx, prefix);
    if (status !== 200) throw new Error(`${prefix}: gateway password sign-in HTTP ${status}`);
  }
  const tenant = TENANTS.S.id;
  const emails = [usernameFor('uat-parent'), usernameFor('uat-student')];
  return withPg(ctx.db.migratorUrl(), async (c) => {
    await c.query('BEGIN');
    try {
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
      const ids = await c.query<{ email: string; user_id: string }>(
        `SELECT split_part(id, ':', 2) AS email, data->>'id' AS user_id
           FROM control_plane_documents
          WHERE collection = 'auth.keycloak_users' AND tenant_id::text = $1
            AND split_part(id, ':', 2) = ANY($2::text[])`,
        [tenant, emails],
      );
      const parent = ids.rows.find((r) => r.email === emails[0])?.user_id;
      const student = ids.rows.find((r) => r.email === emails[1])?.user_id;
      if (!parent || !student)
        throw new Error('uat-parent / uat-student local identities not found');
      const custody = await c.query<{ household_id: string }>(
        `SELECT household_id FROM guardian_student_custody
          WHERE tenant_id = $1::uuid AND student_id = $2::uuid AND status = 'active'
          ORDER BY created_at LIMIT 1`,
        [tenant, PORTAL_STUDENT_ID],
      );
      const household = custody.rows[0]?.household_id;
      if (!household) throw new Error('portal student has no active custody household');
      await c.query(
        `INSERT INTO guardian_household_members (id, tenant_id, household_id, parent_user_id, role, status)
         VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3, 'guardian', 'active')
         ON CONFLICT (tenant_id, household_id, parent_user_id) DO UPDATE SET status = 'active'`,
        [tenant, household, parent],
      );
      await c.query(
        `INSERT INTO parent_child_links (id, tenant_id, parent_user_id, student_id, relationship, status,
                                         is_primary, can_consent_medical, can_view_fees, household_id)
         VALUES (gen_random_uuid(), $1::uuid, $2, $3::uuid, 'guardian', 'active', true, true, true, $4::uuid)
         ON CONFLICT (tenant_id, parent_user_id, student_id)
           DO UPDATE SET status = 'active', household_id = EXCLUDED.household_id`,
        [tenant, parent, PORTAL_STUDENT_ID, household],
      );
      await c.query(
        `UPDATE students SET custom_data = coalesce(custom_data, '{}'::jsonb) || jsonb_build_object('user_id', $1::text)
          WHERE tenant_id = $2::uuid AND id = $3::uuid`,
        [student, tenant, PORTAL_STUDENT_ID],
      );
      const links = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM parent_child_links WHERE parent_user_id = $1 AND status = 'active'`,
        [parent],
      );
      const bindings = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM students WHERE tenant_id = $1::uuid AND custom_data->>'user_id' = $2`,
        [tenant, student],
      );
      await c.query('COMMIT');
      return {
        parentLinks: Number(links.rows[0]?.n ?? 0),
        studentBindings: Number(bindings.rows[0]?.n ?? 0),
      };
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    }
  });
}

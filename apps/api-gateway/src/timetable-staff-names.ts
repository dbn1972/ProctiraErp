/**
 * AIT-T12-008: a minimal staff-names read for the school timetable.
 *
 * The timetable grid names the teacher of each meeting. A teacher (or another school-staff
 * role) has no `staff` grant, so the web page's `GET /staff` was refused and the grid showed
 * "Teacher" in place of every name. `GET /timetable/staff-names?institutionId=<uuid>` returns
 * the fields the grid needs and nothing else: id, first and last name of the staff with an
 * active, current assignment at that school (the PRC-M101 scope of `GET /staff?institutionId`).
 * No contact, identity number, date of birth or custom data.
 *
 * Who may call it: the gateway RBAC hook first requires `timetable:read` (the path maps to the
 * timetable resource); the handler then requires a role whose base registry grant includes
 * `timetable:list` (the school-staff roles, STAFF_READS). Guardian, parent and student
 * principals hold `timetable:read` only, so they are refused. School-bound callers (a
 * non-empty `institutions` claim) may ask only for their own schools. The query runs under the
 * JWT tenant (RLS) with explicit tenant predicates.
 */
import type { PermissionAction } from '@proctira/auth';
import { isSchoolBoundPrincipal, principalInstitutions, principalRoleIds } from '@proctira/common';
import { getSharedPgPool, withPgTenant } from '@proctira/database';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { createGatewayRbacRegistry } from './rbac-registry.js';

export interface TimetableStaffNameRow {
  id: string;
  firstName: string;
  lastName: string;
}
const MAX_ROWS = 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAFF_LIST_ACTION: PermissionAction = 'list';
type NamesUser = Parameters<typeof isSchoolBoundPrincipal>[0];

/** True when one of the caller's roles may list timetable data (base registry). */
export function mayReadTimetableStaffNames(
  user: NamesUser | undefined,
  registry = createGatewayRbacRegistry(),
): boolean {
  return principalRoleIds(user).some((roleId) =>
    registry.roleHasPermission(roleId, 'timetable', STAFF_LIST_ACTION),
  );
}

const STAFF_NAMES_SQL = `
  SELECT s.id::text AS id, s.first_name, s.last_name
    FROM staff s
   WHERE s.tenant_id = $1::uuid
     AND s.deleted_at IS NULL
     AND EXISTS (
       SELECT 1 FROM staff_assignments a
        WHERE a.tenant_id = $1::uuid
          AND a.staff_id = s.id
          AND a.institution_id = $2::uuid
          AND a.status = 'ACTIVE'
          AND (a.end_date IS NULL OR a.end_date >= CURRENT_DATE))
   ORDER BY s.last_name, s.first_name, s.id
   LIMIT ${MAX_ROWS}`;

export function registerTimetableStaffNamesRoutes(fastify: FastifyInstance): void {
  const registry = createGatewayRbacRegistry();
  fastify.get(
    '/timetable/staff-names',
    async function timetableStaffNamesHandler(request: FastifyRequest, reply: FastifyReply) {
      const tenantId = (request as FastifyRequest & { tenantId?: string }).tenantId;
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }
      const user = (request as FastifyRequest & { user?: NamesUser }).user;
      if (!mayReadTimetableStaffNames(user, registry)) {
        return reply.status(403).send({
          code: 'FORBIDDEN',
          message: 'Timetable staff names need a school-staff role',
          statusCode: 403,
        });
      }
      const institutionId = ((request.query ?? {}) as Record<string, unknown>)['institutionId'];
      if (typeof institutionId !== 'string' || !UUID_RE.test(institutionId)) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'institutionId must be a UUID',
          statusCode: 400,
        });
      }
      if (
        isSchoolBoundPrincipal(user) &&
        !principalInstitutions(user).some((id) => id.toLowerCase() === institutionId.toLowerCase())
      ) {
        return reply.status(403).send({
          code: 'FORBIDDEN',
          message: 'Institution is outside your scope',
          statusCode: 403,
        });
      }
      const pool = getSharedPgPool();
      if (!pool) return reply.status(200).send({ data: [] });
      const rows = await withPgTenant(pool, tenantId, async (client) => {
        const res = await client.query(STAFF_NAMES_SQL, [tenantId, institutionId]);
        return res.rows as Array<{ id: string; first_name: string; last_name: string }>;
      });
      const data: TimetableStaffNameRow[] = rows.map((r) => ({
        id: r.id,
        firstName: r.first_name,
        lastName: r.last_name,
      }));
      return reply.status(200).send({ data });
    },
  );
}

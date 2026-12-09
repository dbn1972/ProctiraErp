/**
 * AIT-T12-004/005/006: minimal student picker reads for the fees, library and hostel write
 * forms.
 *
 * The bursar, librarian and warden have no `student` grant by design (F-D3, H-D2), so the
 * web pickers' `GET /students` was refused and the Student list showed only "Unavailable":
 * a bursar could not issue an invoice, a librarian could not lend, a warden could not
 * assign a bed. `GET /<domain>/student-picker` (domain = fees, library, hostel) returns the
 * fields a picker needs and nothing else: id, first and last name, admission number and
 * class name. No national ID, date of birth, contact, guardian or custom data.
 *
 * Who may call it: the gateway RBAC hook first requires `<domain>:read` (the path maps to
 * the domain resource); the handler then requires a role whose base registry grant includes
 * `<domain>:create` (the people who write those records). Portal principals hold
 * `<domain>:read` but no create, so they are refused. School-bound callers (a non-empty
 * `institutions` claim, isSchoolBoundPrincipal) see only students with an ENROLLED
 * enrolment at their schools; board and tenant admins, and staff whose token carries no
 * `institutions` claim (Keycloak tokens today), see the tenant's students, as the other
 * institution-scope checks treat them (REV-SEC-105). Every query runs under the JWT tenant
 * (RLS).
 */
import type { PermissionAction } from '@proctira/auth';
import { isSchoolBoundPrincipal, principalInstitutions, principalRoleIds } from '@proctira/common';
import { getSharedPgPool, withPgTenant } from '@proctira/database';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { createGatewayRbacRegistry } from './rbac-registry.js';
export type StudentPickerDomain = 'fees' | 'library' | 'hostel';
export interface StudentPickerRow {
  id: string;
  firstName: string;
  lastName: string;
  admissionNumber: string | null;
  className: string | null;
}
const MAX_PAGE_SIZE = 100;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WRITE_ACTION: PermissionAction = 'create';
type PickerUser = Parameters<typeof isSchoolBoundPrincipal>[0];
/** True when one of the caller's roles may write records of `domain` (base registry). */
export function mayUseStudentPicker(
  user: PickerUser | undefined,
  domain: StudentPickerDomain,
  registry = createGatewayRbacRegistry(),
): boolean {
  return principalRoleIds(user).some((roleId) =>
    registry.roleHasPermission(roleId, domain, WRITE_ACTION),
  );
}
function intParam(raw: unknown, fallback: number, max: number): number | null {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) return null;
  return n;
}
const PICKER_SQL = `
  WITH current_enrolment AS (
    SELECT DISTINCT ON (e.student_id) e.student_id, e.institution_id, e.class_id
      FROM enrollments e
     WHERE e.tenant_id = $1::uuid AND e.status = 'ENROLLED'
     ORDER BY e.student_id, e.enrolled_at DESC, e.id
  )
  SELECT s.id::text AS id, s.first_name, s.last_name, s.admission_number,
         c.name AS class_name, count(*) OVER () AS total
    FROM students s
    LEFT JOIN current_enrolment ce ON ce.student_id = s.id
    LEFT JOIN classes c ON c.id = ce.class_id AND c.tenant_id = s.tenant_id
   WHERE s.tenant_id = $1::uuid
     AND s.deleted_at IS NULL
     AND ($2::uuid[] IS NULL OR ce.institution_id = ANY ($2::uuid[]))
     AND ($3::text IS NULL
          OR s.first_name ILIKE $3 OR s.last_name ILIKE $3 OR s.admission_number ILIKE $3)
   ORDER BY s.last_name, s.first_name, s.id
   LIMIT $4 OFFSET $5`;
/** `%term%` with LIKE wildcards escaped; null when no term. */
function likeTerm(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const term = raw.trim().slice(0, 100);
  if (!term) return null;
  return `%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}
export function registerStudentPickerRoutes(
  fastify: FastifyInstance,
  domain: StudentPickerDomain,
): void {
  const registry = createGatewayRbacRegistry();
  fastify.get(
    `/${domain}/student-picker`,
    async function studentPickerHandler(request: FastifyRequest, reply: FastifyReply) {
      const tenantId = (request as FastifyRequest & { tenantId?: string }).tenantId;
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }
      const user = (request as FastifyRequest & { user?: PickerUser }).user;
      if (!mayUseStudentPicker(user, domain, registry)) {
        return reply.status(403).send({
          code: 'FORBIDDEN',
          message: `The student picker needs a role that writes ${domain} records`,
          statusCode: 403,
        });
      }
      const query = (request.query ?? {}) as Record<string, unknown>;
      const page = intParam(query['page'], 1, 10_000);
      const pageSize = intParam(query['pageSize'], 20, MAX_PAGE_SIZE);
      const institutionId = query['institutionId'];
      if (
        page === null ||
        pageSize === null ||
        (institutionId !== undefined &&
          (typeof institutionId !== 'string' || !UUID_RE.test(institutionId)))
      ) {
        return reply
          .status(400)
          .send({ code: 'VALIDATION_ERROR', message: 'Invalid picker query', statusCode: 400 });
      }
      let institutions: string[] | null = null;
      if (isSchoolBoundPrincipal(user)) {
        const own = principalInstitutions(user);
        institutions =
          typeof institutionId === 'string'
            ? own.filter((id) => id.toLowerCase() === institutionId.toLowerCase())
            : own;
      } else if (typeof institutionId === 'string') {
        institutions = [institutionId];
      }
      const meta = (totalItems: number) => ({
        page,
        pageSize,
        totalItems,
        totalPages: Math.ceil(totalItems / pageSize),
      });
      if (institutions !== null && institutions.length === 0) {
        return reply.status(200).send({ data: [], meta: meta(0) });
      }
      const pool = getSharedPgPool();
      if (!pool) {
        return reply.status(503).send({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Student picker needs the database',
          statusCode: 503,
        });
      }
      const rows = await withPgTenant(pool, tenantId, async (client) => {
        const res = await client.query(PICKER_SQL, [
          tenantId,
          institutions,
          likeTerm(query['search']),
          pageSize,
          (page - 1) * pageSize,
        ]);
        return res.rows as Array<{
          id: string;
          first_name: string;
          last_name: string;
          admission_number: string | null;
          class_name: string | null;
          total: string | number;
        }>;
      });
      const data: StudentPickerRow[] = rows.map((r) => ({
        id: r.id,
        firstName: r.first_name,
        lastName: r.last_name,
        admissionNumber: r.admission_number,
        className: r.class_name,
      }));
      return reply.status(200).send({ data, meta: meta(Number(rows[0]?.total ?? 0)) });
    },
  );
}

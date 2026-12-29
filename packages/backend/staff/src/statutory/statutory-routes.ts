/**
 * PR-B6 statutory routes, registered inside the HR route scope so its preHandler
 * (staffHrActionFor) gates them: reads need payroll.export, writes payroll.config.write.
 *
 * GET/POST /staff/payroll/statutory-settings          (tenant-wide; school-scoped callers 403)
 * GET/PUT  /staff/:id/statutory-profile               (school scope enforced, 404 outside it)
 * GET/PUT  /staff/:id/tax-declarations/:taxYear
 *
 * Reads mask PAN, UAN and ESI IP to the last 4 characters unless the caller may edit them.
 */
import { AppError } from '@proctira/common';
import { validate } from '@proctira/validation';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { canViewStatutoryIdentifiers, maskIdentityNumber } from '../staff-access.js';
import {
  assertStaffWritableOr404,
  callerInstitutionScope,
  staffRequestRoles,
} from '../staff-http-guard.js';
import type { StaffService } from '../staff-service.js';

import { NEEDS_CA_LABEL } from './rule-registry.js';
import {
  AppendStatutorySettingsSchema,
  StaffIdParamsSchema,
  StatutoryProfileSchema,
  TaxDeclarationParamsSchema,
  TaxDeclarationSchema,
} from './statutory-schemas.js';
import type { StaffStatutoryService } from './statutory-service.js';
import type {
  StaffStatutoryProfile,
  StaffTaxDeclaration,
  StatutorySettingsVersion,
} from './statutory-store.js';

export interface StaffStatutoryRoutesOptions {
  statutoryService: StaffStatutoryService;
  staffService: StaffService;
  prefix: string;
}

function tenantOf(request: FastifyRequest): string | null {
  return (request as FastifyRequest & { tenantId?: string }).tenantId ?? null;
}

function actorOf(request: FastifyRequest): string {
  return (request as FastifyRequest & { user?: { sub?: string } }).user?.sub ?? 'anonymous';
}

function bad(reply: FastifyReply, message: string, errors: unknown) {
  return reply.status(400).send({ code: 'VALIDATION_ERROR', message, statusCode: 400, errors });
}

function tenantRequired(reply: FastifyReply) {
  return reply
    .status(400)
    .send({ code: 'TENANT_REQUIRED', message: 'Tenant context is required', statusCode: 400 });
}

function schoolScopedDenied(reply: FastifyReply) {
  return reply.status(403).send({
    code: 'FORBIDDEN',
    message: 'Payroll statutory settings are tenant-wide and not available to school-scoped roles',
    statusCode: 403,
  });
}

function formatSettings(v: StatutorySettingsVersion) {
  return {
    id: v.id,
    version: v.version,
    effectiveFrom: v.effectiveFrom,
    settings: v.settings,
    note: v.note,
    createdBy: v.createdBy,
    createdAt: v.createdAt.toISOString(),
  };
}

export function formatStatutoryProfile(p: StaffStatutoryProfile, fullIdentifiers: boolean) {
  const show = (v: string | null) => (v === null || fullIdentifiers ? v : maskIdentityNumber(v));
  return {
    staffId: p.staffId,
    uan: show(p.uan),
    esiIpNumber: show(p.esiIpNumber),
    pan: show(p.pan),
    identifiersMasked: !fullIdentifiers,
    pfEnrolled: p.pfEnrolled,
    epsEligible: p.epsEligible,
    isPwd: p.isPwd,
    gender: p.gender,
    ptStateCode: p.ptStateCode,
    taxRegime: p.taxRegime,
    updatedAt: p.updatedAt.toISOString(),
  };
}

function formatDeclaration(d: StaffTaxDeclaration) {
  return {
    staffId: d.staffId,
    taxYear: d.taxYear,
    ...d.declared,
    previousEmployerIncomeCents: d.previousEmployerIncomeCents,
    previousEmployerTdsCents: d.previousEmployerTdsCents,
    updatedAt: d.updatedAt.toISOString(),
  };
}

async function handle(reply: FastifyReply, fn: () => Promise<unknown>) {
  try {
    return await fn();
  } catch (error: unknown) {
    if (error instanceof AppError) return reply.status(error.statusCode).send(error.toJSON());
    throw error;
  }
}

export async function registerStaffStatutoryRoutes(
  fastify: FastifyInstance,
  options: StaffStatutoryRoutesOptions,
): Promise<void> {
  const { statutoryService, staffService, prefix } = options;

  fastify.get(`${prefix}/payroll/statutory-settings`, async (request, reply) => {
    const tenantId = tenantOf(request);
    if (!tenantId) return tenantRequired(reply);
    if (callerInstitutionScope(request) !== undefined) return schoolScopedDenied(reply);
    const versions = await statutoryService.listSettings(tenantId);
    return reply.status(200).send({
      data: versions.map(formatSettings),
      statutoryNotice: NEEDS_CA_LABEL,
    });
  });

  fastify.post(`${prefix}/payroll/statutory-settings`, async (request, reply) => {
    const body = validate(AppendStatutorySettingsSchema, request.body);
    if (!body.success) return bad(reply, 'Validation failed', body.errors);
    const tenantId = tenantOf(request);
    if (!tenantId) return tenantRequired(reply);
    if (callerInstitutionScope(request) !== undefined) return schoolScopedDenied(reply);
    return handle(reply, async () => {
      const row = await statutoryService.appendSettings(tenantId, body.data, actorOf(request));
      return reply.status(201).send({ ...formatSettings(row), statutoryNotice: NEEDS_CA_LABEL });
    });
  });

  fastify.get(`${prefix}/:id/statutory-profile`, async (request, reply) => {
    const params = validate(StaffIdParamsSchema, request.params);
    if (!params.success) return bad(reply, 'Invalid staff ID', params.errors);
    const tenantId = tenantOf(request);
    if (!tenantId) return tenantRequired(reply);
    const staffId = params.data.id;
    return handle(reply, async () => {
      if (!(await assertStaffWritableOr404(request, reply, staffService, tenantId, staffId)))
        return reply;
      const profile = await statutoryService.getProfile(tenantId, staffId);
      if (!profile) {
        return reply.status(404).send({
          code: 'NOT_FOUND',
          message: 'No statutory profile for this staff member',
          statusCode: 404,
        });
      }
      const full = canViewStatutoryIdentifiers(staffRequestRoles(request));
      return reply.status(200).send(formatStatutoryProfile(profile, full));
    });
  });

  fastify.put(`${prefix}/:id/statutory-profile`, async (request, reply) => {
    const params = validate(StaffIdParamsSchema, request.params);
    if (!params.success) return bad(reply, 'Invalid staff ID', params.errors);
    const body = validate(StatutoryProfileSchema, request.body ?? {});
    if (!body.success) return bad(reply, 'Validation failed', body.errors);
    const tenantId = tenantOf(request);
    if (!tenantId) return tenantRequired(reply);
    const staffId = params.data.id;
    return handle(reply, async () => {
      if (!(await assertStaffWritableOr404(request, reply, staffService, tenantId, staffId)))
        return reply;
      const saved = await statutoryService.putProfile(
        tenantId,
        staffId,
        body.data,
        actorOf(request),
      );
      return reply.status(200).send(formatStatutoryProfile(saved, true));
    });
  });

  fastify.get(`${prefix}/:id/tax-declarations/:taxYear`, async (request, reply) => {
    const params = validate(TaxDeclarationParamsSchema, request.params);
    if (!params.success) return bad(reply, 'Invalid parameters', params.errors);
    const tenantId = tenantOf(request);
    if (!tenantId) return tenantRequired(reply);
    const { id: staffId, taxYear } = params.data;
    return handle(reply, async () => {
      if (!(await assertStaffWritableOr404(request, reply, staffService, tenantId, staffId)))
        return reply;
      const row = await statutoryService.getDeclaration(tenantId, staffId, taxYear);
      if (!row) {
        return reply.status(404).send({
          code: 'NOT_FOUND',
          message: `No tax declaration for ${taxYear}`,
          statusCode: 404,
        });
      }
      return reply.status(200).send(formatDeclaration(row));
    });
  });

  fastify.put(`${prefix}/:id/tax-declarations/:taxYear`, async (request, reply) => {
    const params = validate(TaxDeclarationParamsSchema, request.params);
    if (!params.success) return bad(reply, 'Invalid parameters', params.errors);
    const body = validate(TaxDeclarationSchema, request.body ?? {});
    if (!body.success) return bad(reply, 'Validation failed', body.errors);
    const tenantId = tenantOf(request);
    if (!tenantId) return tenantRequired(reply);
    const { id: staffId, taxYear } = params.data;
    return handle(reply, async () => {
      if (!(await assertStaffWritableOr404(request, reply, staffService, tenantId, staffId)))
        return reply;
      const saved = await statutoryService.putDeclaration(
        tenantId,
        staffId,
        taxYear,
        body.data,
        actorOf(request),
      );
      return reply.status(200).send(formatDeclaration(saved));
    });
  });
}

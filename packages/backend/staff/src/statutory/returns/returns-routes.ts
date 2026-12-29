/**
 * PR-B7 payroll return routes, registered inside the HR route scope so its preHandler
 * (staffHrActionFor -> payroll.returns.read) gates them. Tenant-wide: school-scoped callers
 * get 403, as for the payroll export.
 *
 * GET /staff/payroll-returns/epf-ecr?month=YYYY-MM
 * GET /staff/payroll-returns/esi-contribution?month=YYYY-MM
 * GET /staff/payroll-returns/tds-quarterly?taxYear=YYYY-YY&quarter=Q1..Q4[&part=deductees|salary-details]
 * GET /staff/payroll-returns/form-130-part-b?taxYear=YYYY-YY[&staffId=]
 * GET /staff/payroll-returns/gratuity-provision?asOf=YYYY-MM-DD
 * GET /staff/payroll-returns/bonus-register?financialYear=YYYY-YY
 * GET /staff/payroll-returns/<kind>/summary?...   (JSON: totals, gaps, labels; no file, no audit)
 *
 * Files: Content-Disposition `<kind>_<period>_format-unverified.<ext>`, headers
 * X-Proctira-Format-Status and X-Proctira-Verification.
 */
import { AppError } from '@proctira/common';
import { validateQuery } from '@proctira/validation';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { callerInstitutionScope } from '../../staff-http-guard.js';
import { NEEDS_CA_LABEL } from '../rule-registry.js';
import { isConsecutiveTaxYear, TAX_YEAR_PATTERN } from '../statutory-schemas.js';

import {
  PAYROLL_RETURN_KINDS,
  UNVERIFIED_FORMAT_LABEL,
  type PayrollReturnKind,
} from './format-source.js';
import type { PayrollReturnQuery, PayrollReturnsService } from './returns-service.js';

const MONTH = '^\\d{4}-(0[1-9]|1[0-2])$';
const DATE = '^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$';
const UUID = '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';

const MonthQuery = Type.Object(
  { month: Type.String({ pattern: MONTH }) },
  { additionalProperties: false },
);
const TdsQuery = Type.Object(
  {
    taxYear: Type.String({ pattern: TAX_YEAR_PATTERN }),
    quarter: Type.Union([
      Type.Literal('Q1'),
      Type.Literal('Q2'),
      Type.Literal('Q3'),
      Type.Literal('Q4'),
    ]),
    part: Type.Optional(Type.Union([Type.Literal('deductees'), Type.Literal('salary-details')])),
  },
  { additionalProperties: false },
);
const Form130Query = Type.Object(
  {
    taxYear: Type.String({ pattern: TAX_YEAR_PATTERN }),
    staffId: Type.Optional(Type.String({ pattern: UUID })),
  },
  { additionalProperties: false },
);
const AsOfQuery = Type.Object(
  { asOf: Type.String({ pattern: DATE }) },
  { additionalProperties: false },
);
const FyQuery = Type.Object(
  { financialYear: Type.String({ pattern: TAX_YEAR_PATTERN }) },
  { additionalProperties: false },
);

export interface PayrollReturnsRoutesOptions {
  returnsService: PayrollReturnsService;
  prefix: string;
}

function tenantOf(request: FastifyRequest): string | null {
  return (request as FastifyRequest & { tenantId?: string }).tenantId ?? null;
}

function actorOf(request: FastifyRequest): string {
  return (request as FastifyRequest & { user?: { sub?: string } }).user?.sub ?? 'anonymous';
}

function invalid(
  message: string,
  errors?: Array<{ field: string; rule: string; message: string }>,
): AppError {
  return new AppError(message, 'VALIDATION_ERROR', 400, errors);
}

function validDate(date: string): boolean {
  return new Date(`${date}T00:00:00.000Z`).toISOString().slice(0, 10) === date;
}

/** Parse and validate the query for `kind`; throws a 400 AppError. */
export function parseReturnQuery(kind: PayrollReturnKind, raw: unknown): PayrollReturnQuery {
  const q = raw ?? {};
  const yearOk = (y: string, field: string) => {
    if (!isConsecutiveTaxYear(y)) {
      throw invalid(`${field} must be YYYY-YY for consecutive years`, [
        { field, rule: 'taxYear', message: 'use for example 2026-27' },
      ]);
    }
  };
  switch (kind) {
    case 'epf-ecr':
    case 'esi-contribution': {
      const r = validateQuery(MonthQuery, q);
      if (!r.success) throw invalid('month query (YYYY-MM) is required', r.errors);
      return { kind, month: r.data.month };
    }
    case 'tds-quarterly': {
      const r = validateQuery(TdsQuery, q);
      if (!r.success) throw invalid('taxYear (YYYY-YY) and quarter (Q1-Q4) are required', r.errors);
      const d = r.data;
      yearOk(d.taxYear, 'taxYear');
      return { kind, taxYear: d.taxYear, quarter: d.quarter, part: d.part ?? 'deductees' };
    }
    case 'form-130-part-b': {
      const r = validateQuery(Form130Query, q);
      if (!r.success) throw invalid('taxYear (YYYY-YY) is required', r.errors);
      const d = r.data;
      yearOk(d.taxYear, 'taxYear');
      return { kind, taxYear: d.taxYear, ...(d.staffId ? { staffId: d.staffId } : {}) };
    }
    case 'gratuity-provision': {
      const r = validateQuery(AsOfQuery, q);
      const asOf = r.success ? r.data.asOf : '';
      if (!r.success || !validDate(asOf))
        throw invalid('asOf (YYYY-MM-DD) is required', r.success ? undefined : r.errors);
      return { kind, asOf };
    }
    case 'bonus-register': {
      const r = validateQuery(FyQuery, q);
      if (!r.success) throw invalid('financialYear (YYYY-YY) is required', r.errors);
      const d = r.data;
      yearOk(d.financialYear, 'financialYear');
      return { kind, financialYear: d.financialYear };
    }
  }
}

function denySchoolScoped(request: FastifyRequest, reply: FastifyReply): boolean {
  if (callerInstitutionScope(request) === undefined) return false;
  void reply.status(403).send({
    code: 'FORBIDDEN',
    message: 'Payroll returns are tenant-wide and not available to school-scoped roles',
    statusCode: 403,
  });
  return true;
}

async function handle(reply: FastifyReply, fn: () => Promise<unknown>) {
  try {
    return await fn();
  } catch (error: unknown) {
    if (error instanceof AppError) return reply.status(error.statusCode).send(error.toJSON());
    throw error;
  }
}

export async function registerPayrollReturnsRoutes(
  fastify: FastifyInstance,
  options: PayrollReturnsRoutesOptions,
): Promise<void> {
  const { returnsService, prefix } = options;
  for (const kind of PAYROLL_RETURN_KINDS) {
    fastify.get(
      `${prefix}/payroll-returns/${kind}`,
      // Each GET writes an audit entry; do not let Fastify's auto-HEAD route repeat it.
      { exposeHeadRoute: false },
      async (request, reply) => {
        const tenantId = tenantOf(request);
        if (!tenantId) {
          return reply.status(400).send({
            code: 'TENANT_REQUIRED',
            message: 'Tenant context is required',
            statusCode: 400,
          });
        }
        if (denySchoolScoped(request, reply)) return reply;
        return handle(reply, async () => {
          const query = parseReturnQuery(kind, request.query);
          const built = await returnsService.generate(tenantId, query, actorOf(request));
          return reply
            .status(200)
            .header('content-type', built.file.contentType)
            .header('content-disposition', `attachment; filename="${built.file.filename}"`)
            .header('cache-control', 'private, no-store')
            .header('x-proctira-format-status', UNVERIFIED_FORMAT_LABEL)
            .header('x-proctira-verification', NEEDS_CA_LABEL)
            .send(built.file.bytes);
        });
      },
    );
    fastify.get(`${prefix}/payroll-returns/${kind}/summary`, async (request, reply) => {
      const tenantId = tenantOf(request);
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }
      if (denySchoolScoped(request, reply)) return reply;
      return handle(reply, async () => {
        const query = parseReturnQuery(kind, request.query);
        const summary = await returnsService.summary(tenantId, query);
        return reply.status(200).header('cache-control', 'private, no-store').send(summary);
      });
    });
  }
}

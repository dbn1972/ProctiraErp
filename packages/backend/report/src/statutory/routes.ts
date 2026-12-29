/**
 * Statutory report routes (statutory program PR-A), under `${prefix}/statutory`:
 * - GET  /catalogue                 entitled definitions with their format labels
 * - POST /generate                  generate (Idempotency-Key as for /generate)
 * - GET  /runs                      statutory runs; non-managers see only their own
 * - GET  /artifacts/:id             metadata + a fresh signed download link
 * - GET  /artifacts/:id/download    signed download (shared handler, artifact-download.ts)
 *
 * The gateway admits these through the `statutory-report` resource; this
 * package decides each report key (statutory/access.ts). Audit events carry
 * ids, the report key and the format only, never row values.
 */
import type { InstitutionScopePrincipal } from '@proctira/common';
import { resolveOptInPagination, validate } from '@proctira/validation';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import { registerArtifactDownloadRoute } from '../artifact-download.js';
import { ArtifactIdParamsSchema } from '../catalogue-schemas.js';
import { statutoryDownloadPath, type CatalogueService } from '../catalogue-service.js';
import { formatApiLabel } from '../catalogue.js';
import {
  DenialAuditCoalescer,
  type DenialAuditCoalescingOptions,
} from '../denial-audit-coalescer.js';
import { NoopReportAuditPort, type ReportAuditPort } from '../report-audit.js';
import type { ReportArtifactRecord } from '../report-store.js';
import {
  buildDownloadUrl,
  createAuditEmitter,
  readIdempotencyKey,
  requireReportStaff,
  resolveRoles,
  resolveTenantId,
  resolveTrustedApiBase,
  resolveUserId,
  sendError,
  tenantMissing,
} from '../route-context.js';
import { createReportDownloadToken } from '../signed-download.js';

import {
  canAccessStatutoryReport,
  entitledStatutoryKeys,
  mayAccessStatutoryArtifact,
  mayManageStatutoryRuns,
  resolveStatutorySchoolScope,
} from './access.js';
import { formatStatusLabel, NEEDS_CA_LABEL } from './format-source.js';
import { getStatutoryDefinition, isStatutoryReportKey } from './registry.js';
import type { StatutorySchoolScope } from './types.js';

export const GenerateStatutoryReportSchema = Type.Object({
  reportKey: Type.String({ minLength: 1, maxLength: 100 }),
  format: Type.String({ minLength: 3, maxLength: 8 }),
  filters: Type.Optional(
    Type.Record(Type.String({ maxLength: 40 }), Type.String({ maxLength: 100 }), {
      maxProperties: 10,
    }),
  ),
});

export interface StatutoryRoutesOptions {
  service: CatalogueService;
  prefix?: string;
  audit?: ReportAuditPort;
  denialAudit?: DenialAuditCoalescingOptions;
  publicApiBaseUrl?: string;
}

/** PR-A review S-1: the verified principal's school scope (null = every school). */
export function resolveRequestSchoolScope(request: FastifyRequest): StatutorySchoolScope {
  return resolveStatutorySchoolScope(
    (request as FastifyRequest & { user?: InstitutionScopePrincipal }).user,
  );
}

/**
 * A statutory artifact: an entitled caller who requested it, or a report
 * manager who is not school-bound (S-1). Shared with the catalogue routes.
 */
export function mayAccessStatutoryArtifactRequest(
  request: FastifyRequest,
  artifact: { reportKey: string; requestedBy: string },
): boolean {
  return mayAccessStatutoryArtifact(
    resolveRoles(request),
    resolveRequestSchoolScope(request),
    resolveUserId(request),
    artifact,
  );
}

function forbidden(message: string) {
  return { code: 'FORBIDDEN', message, statusCode: 403 };
}

export function registerStatutoryRoutes(
  fastify: FastifyInstance,
  options: StatutoryRoutesOptions,
): void {
  const { service } = options;
  const base = `${options.prefix ?? '/reports'}/statutory`;
  const trustedApiBase = resolveTrustedApiBase(options.publicApiBaseUrl);
  const emitAudit = createAuditEmitter(options.audit ?? new NoopReportAuditPort());
  const denialCoalescer = new DenialAuditCoalescer(options.denialAudit);

  fastify.get(`${base}/catalogue`, async (request, reply) => {
    if (!resolveTenantId(request)) return tenantMissing(reply);
    if (!requireReportStaff(request, reply)) return;
    const data = entitledStatutoryKeys(resolveRoles(request)).map((key) => {
      const def = getStatutoryDefinition(key);
      return {
        reportKey: def.key,
        name: def.name,
        authority: def.authority,
        description: def.description,
        format: def.formats.map(formatApiLabel),
        filters: def.filters.map((f) => ({ ...f })),
        formatStatus: def.formatSource.status,
        formatLabel: formatStatusLabel(def.formatSource),
        verificationLabel: def.money ? NEEDS_CA_LABEL : null,
        formatSource: { ...def.formatSource },
        ...(def.customFields
          ? {
              customFields: {
                student: [...def.customFields.student],
                institution: [...def.customFields.institution],
              },
            }
          : {}),
      };
    });
    return reply.send({ data });
  });

  fastify.post(`${base}/generate`, async (request, reply) => {
    const parsed = validate(GenerateStatutoryReportSchema, request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Validation failed',
        statusCode: 400,
        errors: parsed.errors,
      });
    }
    const tenantId = resolveTenantId(request);
    if (!tenantId) return tenantMissing(reply);
    if (!requireReportStaff(request, reply)) return;
    const { reportKey } = parsed.data;
    if (
      isStatutoryReportKey(reportKey) &&
      !canAccessStatutoryReport(resolveRoles(request), reportKey)
    ) {
      return reply
        .status(403)
        .send(forbidden('Your role is not entitled to this statutory report'));
    }
    const idempotencyKey = readIdempotencyKey(request);
    if (idempotencyKey === false) {
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Idempotency-Key must be 1-255 visible ASCII characters',
        statusCode: 400,
      });
    }
    try {
      const actorId = resolveUserId(request);
      const result = await service.generateStatutory(
        tenantId,
        actorId,
        resolveRoles(request),
        resolveRequestSchoolScope(request),
        parsed.data,
        idempotencyKey ? { idempotencyKey } : {},
      );
      const body = service.toInsightsRun(result, actorId);
      if (result.replayed) {
        return reply.status(200).header('idempotent-replayed', 'true').send(body);
      }
      await emitAudit(request, {
        tenantId,
        actorId,
        action: 'report.generate',
        reportKey: result.artifact.reportKey,
        artifactId: result.artifact.id,
        runId: result.run.id,
        format: result.artifact.format,
      });
      return reply.status(201).send(body);
    } catch (error: unknown) {
      return sendError(reply, error);
    }
  });

  fastify.get(`${base}/runs`, async (request, reply) => {
    const tenantId = resolveTenantId(request);
    if (!tenantId) return tenantMissing(reply);
    if (!requireReportStaff(request, reply)) return;
    const { page, pageSize } = (request.query ?? {}) as Record<string, unknown>;
    const paging = resolveOptInPagination({ page: page ?? 1, pageSize: pageSize ?? 50 });
    if (paging.paged !== true) {
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Invalid pagination parameters',
        statusCode: 400,
        ...(paging.paged === 'invalid' ? { errors: paging.errors } : {}),
      });
    }
    try {
      const roles = resolveRoles(request);
      const actorId = resolveUserId(request);
      const keys = entitledStatutoryKeys(roles);
      const result = await service.listRunsPage(
        tenantId,
        {
          reportKeys: keys,
          ...(mayManageStatutoryRuns(roles, resolveRequestSchoolScope(request))
            ? {}
            : { requestedBy: actorId }),
        },
        paging,
      );
      const artifactIds = result.data
        .map((run) => run.artifactId)
        .filter((id): id is string => Boolean(id));
      const artifacts = await service
        .getArtifactsByIds(tenantId, artifactIds)
        .catch((err: unknown): ReportArtifactRecord[] => {
          request.log.warn({ err }, 'statutory runs: batched artifact lookup failed');
          return [];
        });
      const byId = new Map(artifacts.map((a) => [a.id, a]));
      return reply.send({
        data: result.data.map((run) =>
          service.toInsightsRunFromRecords(
            run,
            run.artifactId ? (byId.get(run.artifactId) ?? null) : null,
            actorId,
            statutoryDownloadPath,
          ),
        ),
        meta: {
          page: paging.page,
          pageSize: paging.pageSize,
          totalItems: result.totalItems,
          totalPages: Math.ceil(result.totalItems / paging.pageSize),
        },
      });
    } catch (error: unknown) {
      return sendError(reply, error);
    }
  });

  fastify.get<{ Params: { id: string } }>(`${base}/artifacts/:id`, async (request, reply) => {
    const params = validate(ArtifactIdParamsSchema, request.params);
    if (!params.success) {
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Validation failed',
        statusCode: 400,
        errors: params.errors,
      });
    }
    const tenantId = resolveTenantId(request);
    if (!tenantId) return tenantMissing(reply);
    if (!requireReportStaff(request, reply)) return;
    try {
      const artifact = await service.getArtifact(tenantId, params.data.id);
      if (!mayAccessStatutoryArtifactRequest(request, artifact)) {
        // 404 (not 403) so a non-owner cannot probe which artifact ids exist.
        return reply.status(404).send({
          code: 'NOT_FOUND',
          message: `Report artifact '${params.data.id}' not found`,
          statusCode: 404,
        });
      }
      const signed = createReportDownloadToken(tenantId, artifact.id, artifact.requestedBy);
      return reply.send({
        id: artifact.id,
        reportKey: artifact.reportKey,
        format: artifact.format,
        formatLabel: formatApiLabel(artifact.format),
        sha256: artifact.sha256,
        sizeBytes: artifact.sizeBytes,
        requestedBy: artifact.requestedBy,
        createdAt: artifact.createdAt.toISOString(),
        downloadUrl: buildDownloadUrl(
          trustedApiBase,
          statutoryDownloadPath(artifact.id),
          signed.token,
        ),
      });
    } catch (error: unknown) {
      return sendError(reply, error);
    }
  });

  registerArtifactDownloadRoute(fastify, {
    path: `${base}/artifacts/:id/download`,
    service,
    denialCoalescer,
    emitAudit,
    mayAccess: mayAccessStatutoryArtifactRequest,
  });
}

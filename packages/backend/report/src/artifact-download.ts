/**
 * Signed artifact download route, shared by the catalogue
 * (`/reports/artifacts/:id/download`) and statutory
 * (`/reports/statutory/artifacts/:id/download`) paths. Moved from
 * catalogue-routes.ts for statutory program PR-A; the catalogue path keeps its
 * behaviour (pinned by catalogue-artifact-access, catalogue-download-denial-audit,
 * catalogue-routes-cross-tenant-download and signed-download tests). Only the
 * artifact access rule differs per path.
 */
import { NotFoundError } from '@proctira/common';
import { validate } from '@proctira/validation';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import { ArtifactIdParamsSchema } from './catalogue-schemas.js';
import type { CatalogueService } from './catalogue-service.js';
import type { DenialAuditCoalescer } from './denial-audit-coalescer.js';
import type { ReportAuditEvent, ReportDownloadDenialReason } from './report-audit.js';
import type { ReportArtifactRecord } from './report-store.js';
import {
  downloadDenied,
  requireReportStaff,
  resolveTenantId,
  resolveUserId,
  sendError,
  tenantMissing,
} from './route-context.js';
import { verifyReportDownloadToken } from './signed-download.js';

export interface ArtifactDownloadRouteOptions {
  path: string;
  service: CatalogueService;
  denialCoalescer: DenialAuditCoalescer;
  emitAudit: (request: FastifyRequest, event: ReportAuditEvent) => Promise<void>;
  /** Whether the verified caller may read this artifact (after the token check). */
  mayAccess: (request: FastifyRequest, artifact: ReportArtifactRecord) => boolean;
}

export function registerArtifactDownloadRoute(
  fastify: FastifyInstance,
  options: ArtifactDownloadRouteOptions,
): void {
  const { service, denialCoalescer, emitAudit, mayAccess } = options;
  fastify.get<{ Params: { id: string }; Querystring: { token?: string } }>(
    options.path,
    async (request, reply) => {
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
      // UAT-SEC-001: every token/tenant denial on this route is a 403 and a
      // `report.download.denied` audit event carrying only the caller's
      // tenant + actor, the requested artifact id and the reason. A presented
      // token that fails for any reason gets one generic body, so the
      // response does not reveal whether the id exists in any tenant.
      // UAT-9d: the audit row names the specific reason; repeats of the same (tenant, actor,
      // artifact, reason) inside the window are logged and counted instead of each writing a
      // row. The HTTP body depends only on whether a token was presented.
      const denyDownload = async (reason: ReportDownloadDenialReason) => {
        const actorId = resolveUserId(request);
        const artifactId = params.data.id;
        const admission = denialCoalescer.admit(
          JSON.stringify([tenantId, actorId, artifactId, reason]),
        );
        if (admission.record) {
          await emitAudit(request, {
            tenantId,
            actorId,
            action: 'report.download.denied',
            artifactId,
            reason,
            ...(admission.suppressedCount > 0
              ? { suppressedCount: admission.suppressedCount }
              : {}),
          });
        } else {
          request.log.warn(
            {
              event: 'report.download.denied',
              tenantId,
              actorId,
              artifactId,
              reason,
              coalesced: true,
            },
            'report download denied (audit row coalesced)',
          );
        }
        return reply.status(403).send(downloadDenied(reason));
      };
      // PRC-C009: the signed download token is mandatory (was optional/decorative).
      const token = request.query.token;
      if (!token) return denyDownload('token_missing');
      try {
        // The token is `<exp>.<hmac>` with no plaintext tenant claim; its
        // tenant binding can only be checked through the HMAC, which needs the
        // artifact owner (PRC-L337). So the lookup comes first, scoped to the
        // VERIFIED caller tenant (PRC-L339). A miss while a token is presented
        // (e.g. tenant A's signed URL replayed by tenant B) is the same 403 as
        // a bad token, never a 404, and no bytes are read.
        let artifact: ReportArtifactRecord;
        try {
          artifact = await service.getArtifact(tenantId, params.data.id);
        } catch (error: unknown) {
          if (error instanceof NotFoundError) return denyDownload('artifact_not_found');
          throw error;
        }
        // PRC-L337: the token binds tenant + artifact + the artifact OWNER
        // (requestedBy), not the presenting caller. This keeps the signed URL
        // usable by any caller role authorisation already allows (PRC-M631:
        // owner + report manager), while binding the link to a specific user
        // context so it cannot be forged or replayed against another artifact.
        // Checked before the role/owner gate so an invalid token gets the same
        // 403 whether or not the id exists in the caller tenant.
        const check = verifyReportDownloadToken(
          tenantId,
          params.data.id,
          artifact.requestedBy,
          token,
        );
        if (!check.ok) return denyDownload(check.code);
        if (!mayAccess(request, artifact)) {
          // 404 (not 403) so a non-owner cannot probe which artifact ids exist.
          return reply.status(404).send({
            code: 'NOT_FOUND',
            message: `Report artifact '${params.data.id}' not found`,
            statusCode: 404,
          });
        }
        const file = await service.downloadBytes(tenantId, params.data.id);
        // PRC-L340: audit the download action (field names + ids, no PHI values).
        await emitAudit(request, {
          tenantId,
          actorId: resolveUserId(request),
          action: 'report.download',
          reportKey: file.artifact.reportKey,
          artifactId: file.artifact.id,
          format: file.artifact.format,
        });
        return reply
          .status(200)
          .header('Content-Type', file.contentType)
          .header('Content-Disposition', `attachment; filename="${file.filename}"`)
          .header('X-Artifact-Sha256', file.artifact.sha256)
          .send(file.bytes);
      } catch (error: unknown) {
        return sendError(reply, error);
      }
    },
  );
}

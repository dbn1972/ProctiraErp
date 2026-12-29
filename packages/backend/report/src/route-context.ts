/**
 * Request helpers shared by the catalogue routes and the statutory routes
 * (moved unchanged from catalogue-routes.ts for statutory program PR-A).
 */
import { AppError } from '@proctira/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { isReportStaff } from './report-access.js';
import type {
  ReportAuditEvent,
  ReportAuditPort,
  ReportDownloadDenialReason,
} from './report-audit.js';

/**
 * PRC-L339 (topic 4): the caller tenant is taken ONLY from the verified
 * principal — the gateway's decorated `request.tenantId` (set from the verified
 * JWT/credential) or, failing that, the principal's own `tenantId` claim. A
 * client-supplied `x-tenant-id` header is never trusted here; the gateway
 * strips inbound tenant headers before domain plugins run, and honouring it as
 * a fallback would let a verified tenant-B caller spoof tenant A.
 */
export function resolveTenantId(request: FastifyRequest): string | undefined {
  const fromRequest = (request as FastifyRequest & { tenantId?: string }).tenantId;
  if (fromRequest) return fromRequest;
  const user = (request as FastifyRequest & { user?: { tenantId?: string } }).user;
  return user?.tenantId;
}

export function resolveUserId(request: FastifyRequest): string {
  const user = (request as FastifyRequest & { user?: { sub?: string; userId?: string } }).user;
  return user?.sub ?? user?.userId ?? 'system';
}

/**
 * PRC-L144: the Idempotency-Key header. Returns undefined when absent and false
 * when present but not 1-255 visible ASCII characters (one header value only).
 */
export function readIdempotencyKey(request: FastifyRequest): string | undefined | false {
  const raw = request.headers['idempotency-key'];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') return false;
  const key = raw.trim();
  return /^[\x21-\x7e]{1,255}$/.test(key) ? key : false;
}

export function resolveRoles(
  request: FastifyRequest,
): Array<{ roleId?: string; roleName?: string }> {
  const user = (
    request as FastifyRequest & {
      user?: { roles?: Array<{ roleId?: string; roleName?: string }> };
    }
  ).user;
  return user?.roles ?? [];
}

export function tenantMissing(reply: FastifyReply) {
  return reply.status(400).send({
    code: 'TENANT_REQUIRED',
    message: 'Tenant context is required',
    statusCode: 400,
  });
}

/**
 * PRC-C009: the report catalogue is a staff surface. Deny parent/guardian/student (who hold
 * gateway report:read) before any tenant-wide report data is produced or listed.
 */
export function requireReportStaff(request: FastifyRequest, reply: FastifyReply): boolean {
  if (isReportStaff(resolveRoles(request))) return true;
  void reply.status(403).send({
    code: 'FORBIDDEN',
    message: 'Report catalogue access is restricted to staff',
    statusCode: 403,
  });
  return false;
}

/**
 * UAT-SEC-001: 403 body for a refused artifact download. A missing token keeps
 * its actionable message (it does not depend on the artifact). A cross-tenant
 * miss and an invalid/expired token share one generic message so the response
 * never says whether the artifact exists or why the token failed.
 */
export function downloadDenied(reason: ReportDownloadDenialReason) {
  return {
    code: 'FORBIDDEN',
    message:
      reason === 'token_missing'
        ? 'A signed download token is required'
        : 'This download link is not valid for your account',
    statusCode: 403,
  };
}

export function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof AppError) {
    return reply.status(error.statusCode).send(error.toJSON());
  }
  throw error;
}

/**
 * PRC-L338: resolve the trusted public API base from configuration only.
 * Returns the normalised origin+path prefix with no trailing slash, or
 * `undefined` when nothing trustworthy is configured (then links stay
 * relative). The request is never consulted, so a spoofed Host cannot change
 * the link target.
 */
export function resolveTrustedApiBase(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const candidate = (explicit ?? env.PUBLIC_API_BASE_URL ?? env.PUBLIC_BASE_URL)?.trim();
  if (!candidate) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    // A misconfigured base must not silently fall back to a request-derived
    // host; treat it as "no trusted base" so links stay relative.
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${path}`;
}

/**
 * PRC-L338: a download link with a freshly minted token. ABSOLUTE when a trusted
 * base is configured, otherwise the relative `/api/v1/...` path (never derived
 * from the request).
 */
export function buildDownloadUrl(
  trustedApiBase: string | undefined,
  relativePath: string,
  token: string,
): string {
  const query = `token=${encodeURIComponent(token)}`;
  return trustedApiBase ? `${trustedApiBase}${relativePath}?${query}` : `${relativePath}?${query}`;
}

/**
 * PRC-L340: emit an audit event without ever failing the user operation.
 * Audit here is event emission (not the same-tx keyed chain, which is B07),
 * so a sink error is logged and swallowed rather than taking down a generate,
 * download or schedule-create that already succeeded. Awaited (not
 * fire-and-forget) so the event is recorded before the response returns.
 */
export function createAuditEmitter(
  audit: ReportAuditPort,
): (request: FastifyRequest, event: ReportAuditEvent) => Promise<void> {
  return async (request, event) => {
    try {
      await audit.record(event);
    } catch (err: unknown) {
      request.log.warn({ err, action: event.action }, 'report audit event emission failed');
    }
  };
}

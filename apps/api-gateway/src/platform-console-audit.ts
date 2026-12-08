/**
 * D36 (owner decision 2026-11-30): platform-operator console reads and write
 * attempts are audited under the reserved platform audit tenant (db/sql/360).
 *
 * Platform writes stay refused (UATENV-D38 G1: only GET/HEAD on the five console
 * families skip tenant resolution), so a write attempt is recorded with outcome
 * `refused`. Rows carry the operator's subject id, the matched route template,
 * method, status, path (no query string) and request id; no email, display name
 * or body.
 *
 * A failed write is logged and counted on `platform_console_audit_events_total`
 * (`stored` | `failed`). It never changes the response and never touches the
 * mutation audit gate, so a platform-audit outage cannot refuse school writes.
 */
import { PLATFORM_AUDIT_TENANT_ID, PLATFORM_TENANT_CLAIM } from '@proctira/common';
import type { MetricsRegistry } from '@proctira/observability';
import type { FastifyInstance, FastifyRequest } from 'fastify';

export const PLATFORM_CONSOLE_AUDIT_METRIC = 'platform_console_audit_events_total';

export type PlatformConsoleAuditRecord = {
  tenantId: string;
  entityType: 'platform_console';
  entityId: string;
  operation: 'CREATE';
  userId: string;
  userName: string;
  ipAddress: string;
  beforeValues: null;
  afterValues: null;
  metadata: Record<string, unknown>;
};

type AuditSink = { recordAudit: (input: PlatformConsoleAuditRecord) => Promise<unknown> };

const AUDITED_METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

function outcomeFor(statusCode: number): 'success' | 'refused' | 'failure' | 'error' {
  if (statusCode >= 500) return 'error';
  if (statusCode === 401 || statusCode === 403) return 'refused';
  if (statusCode >= 400) return 'failure';
  return 'success';
}

function isPlatformConsoleAuditRequest(request: FastifyRequest, path: string): boolean {
  const user = request.user as { tenantId?: unknown; sub?: unknown } | null | undefined;
  if (!user || user.tenantId !== PLATFORM_TENANT_CLAIM) return false;
  if (!AUDITED_METHODS.has(request.method.toUpperCase())) return false;
  if (!path.startsWith('/api/v1/')) return false;
  // Sign-in, refresh and logout are audited by auth-audit.ts.
  return !(path === '/api/v1/auth' || path.startsWith('/api/v1/auth/'));
}

export function buildPlatformConsoleAuditRecord(
  request: FastifyRequest,
  statusCode: number,
): PlatformConsoleAuditRecord {
  const path = request.url.split('?')[0] ?? request.url;
  const user = request.user as { sub?: unknown } | null | undefined;
  const actor =
    typeof user?.sub === 'string' && user.sub.length > 0 ? user.sub.slice(0, 256) : 'unknown';
  const method = request.method.toUpperCase();
  return {
    tenantId: PLATFORM_AUDIT_TENANT_ID,
    entityType: 'platform_console',
    entityId: (request.routeOptions?.url ?? 'unmatched').slice(0, 255),
    operation: 'CREATE',
    userId: actor,
    userName: actor,
    ipAddress: request.ip,
    beforeValues: null,
    afterValues: null,
    metadata: {
      action: method === 'GET' ? 'platform.console.read' : 'platform.console.write',
      outcome: outcomeFor(statusCode),
      statusCode,
      method,
      path: path.slice(0, 512),
      requestId: request.id,
    },
  };
}

export function registerPlatformConsoleAudit(
  app: FastifyInstance,
  resolveSink: () => AuditSink | undefined = () =>
    (app as unknown as { auditService?: AuditSink }).auditService,
): void {
  const metrics = app.hasDecorator('metrics')
    ? (app as unknown as { metrics: MetricsRegistry }).metrics
    : undefined;
  const events = metrics?.counter({
    name: PLATFORM_CONSOLE_AUDIT_METRIC,
    help: 'Platform-operator console audit rows by storage outcome (stored | failed)',
    labelNames: ['outcome'] as const,
  });

  app.addHook('onSend', async (request, reply, payload) => {
    const path = request.url.split('?')[0] ?? request.url;
    if (!isPlatformConsoleAuditRequest(request, path)) return payload;
    const record = buildPlatformConsoleAuditRecord(request, reply.statusCode);
    try {
      const sink = resolveSink();
      if (!sink) throw new Error('audit sink missing');
      await sink.recordAudit(record);
      events?.inc({ outcome: 'stored' });
    } catch (err) {
      request.log.error(
        { err, action: record.metadata['action'], requestId: request.id },
        'platform console audit write failed (D36)',
      );
      events?.inc({ outcome: 'failed' });
    }
    return payload;
  });
}

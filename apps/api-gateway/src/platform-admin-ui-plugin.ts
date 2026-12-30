/**
 * Platform Admin Console — live gateway aggregates (prefer over client stubs).
 *
 * Serves `/api/v1` shapes expected by apps/admin-console API clients:
 *   GET/POST /tenants, GET /tenants/:id, POST lifecycle
 *   GET /plugins, GET /plugins/:id, POST decision
 *   GET/POST /break-glass, GET /break-glass/:id, POST approve/deny/revoke (PRC-H003)
 *   GET /plans, GET /plans/:id, PUT /plans/:id/entitlements (501 until billing-backed)
 *   GET /themes, GET /themes/:id, POST /themes/:id/{approve,reject} (501 until wired)
 *   GET /platform/health, GET /platform/audit
 */
import { randomUUID } from 'node:crypto';

import { CreateTenantSchema, type TenantService } from '@proctira/backend-tenant';
import { AppError } from '@proctira/common';
import { getSharedPgPool } from '@proctira/database';
import { resolveOptInPagination, sliceToPage, validate } from '@proctira/validation';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';

import {
  applyExpiry,
  approveRequest,
  createKeyedLock,
  createRequest,
  denyRequest,
  revokeRequest,
  type BreakGlassActor,
  type BreakGlassRow,
  type PolicyResult,
} from './break-glass-policy.js';
import {
  probePostgres,
  queryPlatformAudit,
  toConsoleTenant,
  type ConsoleAuditEntry,
  type SqlPool,
} from './platform-admin-live.js';
import { createPlatformAdminStores } from './platform-admin-store.js';
import {
  areaForPlatformRoute,
  hasAreaAccess,
  isAnyPlatformRole,
  isFullAccessPlatformRole,
} from './platform-area-rbac.js';

/** Tenant status as understood by the tenant service (differs from the console labels). */
type ServiceTenantStatus = NonNullable<Parameters<TenantService['listTenants']>[0]['status']>;

type TenantStatus = 'provisioning' | 'active' | 'suspended' | 'decommissioning' | 'archived';

type TenantLifecycleVerb = 'suspend' | 'reactivate' | 'decommission' | 'offboard';

/**
 * PRC-M004: server-side tenant lifecycle transition table (console status labels). The console
 * buttons mirror it, but the gateway is the authority: anything not listed is a 409.
 */
export const TENANT_LIFECYCLE_TRANSITIONS: Readonly<
  Record<TenantLifecycleVerb, { from: readonly TenantStatus[]; to: TenantStatus }>
> = {
  suspend: { from: ['active'], to: 'suspended' },
  reactivate: { from: ['suspended'], to: 'active' },
  decommission: { from: ['active', 'suspended', 'provisioning'], to: 'decommissioning' },
  offboard: { from: ['decommissioning'], to: 'archived' },
};

/** PRC-M004: minimum audit reason for every tenant lifecycle action (matches the console). */
export const TENANT_LIFECYCLE_REASON_MIN = 10;

/** PRC-M002: minimum plugin decision reason (console plugins/actions.ts uses the same value). */
export const PLUGIN_DECISION_REASON_MIN = 10;

interface Tenant {
  id: string;
  slug: string;
  name: string;
  status: TenantStatus;
  plan: string;
  region: string;
  createdAt: string;
  contactEmail: string;
  activeUsers: number;
  entitlements: string[];
}

interface PluginSubmission {
  id: string;
  name: string;
  vendor: string;
  version: string;
  status: 'submitted' | 'in_review' | 'approved' | 'rejected' | 'revoked' | 'disabled';
  submittedAt: string;
  category: string;
  description: string;
  permissions: string[];
  manifestHash: string;
}

type BreakGlassRequest = BreakGlassRow;

function seedTenants(): Tenant[] {
  return [
    {
      id: 'tnt_001',
      slug: 'ministry-edu',
      name: 'Ministry of Education',
      status: 'active',
      plan: 'enterprise',
      region: 'us-east-1',
      createdAt: '2024-01-15T08:00:00Z',
      contactEmail: 'admin@ministry-edu.gov',
      activeUsers: 12450,
      entitlements: ['core', 'analytics', 'sis', 'lms', 'finance'],
    },
    {
      id: 'tnt_002',
      slug: 'district-northwest',
      name: 'Northwest School District',
      status: 'active',
      plan: 'standard',
      region: 'us-west-2',
      createdAt: '2024-03-22T10:30:00Z',
      contactEmail: 'it@nwsd.edu',
      activeUsers: 3220,
      entitlements: ['core', 'sis', 'lms'],
    },
  ];
}

function seedPlugins(): PluginSubmission[] {
  return [
    {
      id: 'plg_001',
      name: 'Attendance Insights Pro',
      vendor: 'Acme Analytics',
      version: '2.1.0',
      status: 'in_review',
      submittedAt: '2025-02-12T11:30:00Z',
      category: 'Analytics',
      description: 'Advanced attendance reporting with predictive risk scoring.',
      permissions: ['students.read', 'attendance.read', 'reports.write'],
      manifestHash: 'sha256:abc123...',
    },
    {
      id: 'plg_002',
      name: 'Parent Portal Lite',
      vendor: 'EduConnect',
      version: '1.4.2',
      status: 'approved',
      submittedAt: '2025-01-08T16:00:00Z',
      category: 'Communication',
      description: 'Lightweight parent-facing portal with messaging support.',
      permissions: ['students.read', 'messages.write'],
      manifestHash: 'sha256:def456...',
    },
  ];
}

function seedBreakGlass(): BreakGlassRequest[] {
  return [
    {
      id: 'bg_001',
      requester: 'engineer1@proctira.org',
      targetTenantId: 'tnt_002',
      scope: 'read',
      justification:
        'Customer reports that grade reports are not exporting. Need to inspect failed job logs.',
      useCase: 'Production incident triage',
      durationMinutes: 60,
      status: 'pending_approval',
      createdAt: '2025-02-25T10:30:00Z',
    },
  ];
}

export const platformAdminUiPlugin = fp(
  async function platformAdminUiPluginImpl(fastify: FastifyInstance) {
    // G-704: durable console state (Postgres when DATABASE_URL is set); demo
    // rows only when the seed policy allows (G-705).
    const stores = await createPlatformAdminStores<Tenant, PluginSubmission, BreakGlassRequest>({
      tenants: seedTenants,
      plugins: seedPlugins,
      breakGlass: seedBreakGlass,
    });
    const { tenants, plugins, breakGlass } = stores;
    fastify.log.info({ persistence: stores.persistence }, 'platform-admin console store ready');

    // G-104 / PRC-H001: require a platform console role for all routes, and enforce
    // Section-41 per-area separation of duties server-side (not only in the console UI).
    // platform_admin / super-admin keep full access; a narrower platform role
    // (billing/security/ops_support/engineering) is 403 outside its mapped areas.
    fastify.addHook('preHandler', async (request, reply) => {
      const user = request.user;
      if (!user) {
        return reply.status(401).send({
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
          statusCode: 401,
        });
      }

      const roles = user.roles ?? [];
      if (!isAnyPlatformRole(roles)) {
        return reply.status(403).send({
          code: 'FORBIDDEN',
          message: 'Platform administrator role required',
          statusCode: 403,
        });
      }

      // Route pattern is plugin-relative (e.g. '/tenants/:id/suspend'); map it to a
      // console area. Unmapped routes require a full-access role (fail closed).
      const routePath = request.routeOptions.url ?? request.url;
      const area = areaForPlatformRoute(request.method, routePath);
      if (area === undefined) {
        if (isFullAccessPlatformRole(roles)) return;
        return reply.status(403).send({
          code: 'FORBIDDEN',
          message: 'Platform administrator role required for this area',
          statusCode: 403,
        });
      }
      if (!hasAreaAccess(roles, area)) {
        return reply.status(403).send({
          code: 'FORBIDDEN',
          message: `Platform role is not permitted in the '${area}' area`,
          statusCode: 403,
        });
      }
    });

    // PRC-H005: console tenant routes read and change the real tenant lifecycle (TenantService,
    // registered at /api/v1/tenant-lifecycle) instead of a console-only document store. The
    // document store remains only when no tenant service is registered (isolated plugin tests).
    const tenantService: TenantService | null = fastify.hasDecorator('tenantService')
      ? (fastify as FastifyInstance & { tenantService: TenantService }).tenantService
      : null;
    const sendDomainError = (reply: FastifyReply, error: unknown) => {
      if (error instanceof AppError) {
        return reply.status(error.statusCode).send(error.toJSON());
      }
      throw error;
    };
    /** PRC-M004: a 10–500 char audit reason is mandatory for every lifecycle action. */
    const reasonOf = (request: FastifyRequest): string | null => {
      const reason = (request.body as { reason?: unknown } | undefined)?.reason;
      if (typeof reason !== 'string') return null;
      const trimmed = reason.trim();
      return trimmed.length >= TENANT_LIFECYCLE_REASON_MIN && trimmed.length <= 500
        ? trimmed
        : null;
    };
    const missingReason = (reply: FastifyReply) =>
      reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: `reason (${TENANT_LIFECYCLE_REASON_MIN}–500 characters) is required`,
        statusCode: 400,
      });
    const illegalTransition = (reply: FastifyReply, action: TenantLifecycleVerb, from: string) =>
      reply.status(409).send({
        code: 'INVALID_TRANSITION',
        message: `Cannot ${action} a tenant in '${from}' status.`,
        statusCode: 409,
      });
    const transitionAllowed = (action: TenantLifecycleVerb, from: TenantStatus) =>
      TENANT_LIFECYCLE_TRANSITIONS[action].from.includes(from);
    const retainDaysOf = (request: FastifyRequest): number | undefined => {
      const value = (request.body as { retainDataDays?: unknown } | undefined)?.retainDataDays;
      return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 365
        ? value
        : undefined;
    };

    fastify.get('/tenants', async (request, reply) => {
      const query = request.query as { status?: string; q?: string };
      // PRC-L527: opt-in paging (topic 11). Unpaged keeps the frozen { items, data } shape.
      const paging = resolveOptInPagination(request.query as Record<string, unknown>);
      if (paging.paged === 'invalid') {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid pagination parameters',
          statusCode: 400,
          errors: paging.errors,
        });
      }
      if (tenantService) {
        const status =
          query.status && query.status !== 'all'
            ? query.status === 'decommissioning' || query.status === 'archived'
              ? 'decommissioned'
              : query.status
            : undefined;
        const result = await tenantService.listTenants(
          {
            ...(status ? { status: status as ServiceTenantStatus } : {}),
            ...(query.q ? { search: query.q } : {}),
          },
          paging.paged
            ? { page: paging.page, pageSize: paging.pageSize }
            : { page: 1, pageSize: 200 },
        );
        const items = result.data.map(toConsoleTenant);
        if (paging.paged) {
          return reply.send({
            items,
            data: items,
            meta: {
              source: 'tenant-service',
              page: paging.page,
              pageSize: paging.pageSize,
              totalItems: result.meta.totalItems,
              totalPages: result.meta.totalPages,
            },
          });
        }
        return reply.send({ items, data: items, meta: { source: 'tenant-service' } });
      }
      let items = await tenants.list();
      if (query.status && query.status !== 'all') {
        items = items.filter((t) => t.status === query.status);
      }
      if (query.q) {
        const q = query.q.toLowerCase();
        items = items.filter(
          (t) => t.name.toLowerCase().includes(q) || t.slug.toLowerCase().includes(q),
        );
      }
      if (paging.paged) {
        const page = sliceToPage(items, paging.page, paging.pageSize);
        return reply.send({
          items: page.data,
          data: page.data,
          meta: { source: 'console-document', ...page.meta },
        });
      }
      return reply.send({ items, data: items, meta: { source: 'console-document' } });
    });

    fastify.get<{ Params: { id: string } }>('/tenants/:id', async (request, reply) => {
      if (tenantService) {
        try {
          return reply.send(toConsoleTenant(await tenantService.getTenantById(request.params.id)));
        } catch (error) {
          return sendDomainError(reply, error);
        }
      }
      const tenant = await tenants.get(request.params.id);
      if (!tenant) {
        return reply.status(404).send({
          code: 'NOT_FOUND',
          message: 'Tenant not found',
          statusCode: 404,
        });
      }
      return reply.send(tenant);
    });

    fastify.post('/tenants', async (request, reply) => {
      if (tenantService) {
        // PRT-T09-1 / PRC-H099: the console provisions through the tenant service, with the
        // initial admin the form now collects (roles + settings, Keycloak admin, then active).
        const body = (request.body ?? {}) as Record<string, unknown>;
        const input = {
          name: body['name'],
          slug: body['slug'],
          ...(body['plan'] !== undefined ? { plan: body['plan'] } : {}),
          ...(body['region'] !== undefined ? { region: body['region'] } : {}),
          admin: body['admin'],
        };
        const parsed = validate(CreateTenantSchema, input);
        if (!parsed.success) {
          return reply.status(400).send({
            code: 'VALIDATION_ERROR',
            message: 'Validation failed',
            statusCode: 400,
            errors: parsed.errors,
          });
        }
        try {
          const created = await tenantService.createTenant(parsed.data);
          return reply.status(201).send(toConsoleTenant(created));
        } catch (error) {
          return sendDomainError(reply, error);
        }
      }
      const body = (request.body ?? {}) as Partial<Tenant>;
      if (!body.name || !body.slug || !body.contactEmail || !body.plan || !body.region) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'name, slug, contactEmail, plan, and region are required',
          statusCode: 400,
        });
      }
      const tenant: Tenant = {
        id: `tnt_${randomUUID().slice(0, 8)}`,
        slug: body.slug,
        name: body.name,
        status: 'provisioning',
        plan: body.plan,
        region: body.region,
        createdAt: new Date().toISOString(),
        contactEmail: body.contactEmail,
        activeUsers: 0,
        entitlements: ['core'],
      };
      await tenants.set(tenant);
      return reply.status(201).send(tenant);
    });

    for (const action of ['suspend', 'reactivate', 'decommission'] as const) {
      fastify.post<{ Params: { id: string } }>(`/tenants/:id/${action}`, async (request, reply) => {
        const reason = reasonOf(request);
        if (!reason) return missingReason(reply);
        if (tenantService) {
          try {
            const id = request.params.id;
            const current = toConsoleTenant(await tenantService.getTenantById(id));
            if (!transitionAllowed(action, current.status as TenantStatus)) {
              return illegalTransition(reply, action, current.status);
            }
            const updated =
              action === 'suspend'
                ? await tenantService.suspendTenant(id, { reason })
                : action === 'reactivate'
                  ? await tenantService.reactivateTenant(id)
                  : await tenantService.decommissionTenant(id, {
                      reason,
                      retainDataDays: retainDaysOf(request),
                    });
            return reply.send(toConsoleTenant(updated));
          } catch (error) {
            return sendDomainError(reply, error);
          }
        }
        const tenant = await tenants.get(request.params.id);
        if (!tenant) {
          return reply.status(404).send({
            code: 'NOT_FOUND',
            message: 'Tenant not found',
            statusCode: 404,
          });
        }
        if (!transitionAllowed(action, tenant.status)) {
          return illegalTransition(reply, action, tenant.status);
        }
        const updated = { ...tenant, status: TENANT_LIFECYCLE_TRANSITIONS[action].to };
        await tenants.set(updated);
        return reply.send(updated);
      });
    }

    fastify.delete<{ Params: { id: string } }>('/tenants/:id', async (request, reply) => {
      if (tenantService) {
        // Irreversible permanent delete is not exposed from the console until it collects an
        // explicit confirmation and writes an audit trail; decommission is the console action.
        return reply.status(501).send({
          code: 'NOT_IMPLEMENTED',
          message:
            'Permanent tenant deletion is not available from the console. Decommission the tenant; deletion after retention is an operator runbook step.',
          statusCode: 501,
        });
      }
      if (!reasonOf(request)) return missingReason(reply);
      const tenant = await tenants.get(request.params.id);
      if (!tenant) {
        return reply.status(404).send({
          code: 'NOT_FOUND',
          message: 'Tenant not found',
          statusCode: 404,
        });
      }
      if (!transitionAllowed('offboard', tenant.status)) {
        return illegalTransition(reply, 'offboard', tenant.status);
      }
      const updated = { ...tenant, status: TENANT_LIFECYCLE_TRANSITIONS.offboard.to };
      await tenants.set(updated);
      return reply.send(updated);
    });

    fastify.get('/plugins', async (_request, reply) => {
      const items = await plugins.list();
      return reply.send({ items, data: items });
    });

    fastify.get<{ Params: { id: string } }>('/plugins/:id', async (request, reply) => {
      const plugin = await plugins.get(request.params.id);
      if (!plugin) {
        return reply.status(404).send({
          code: 'NOT_FOUND',
          message: 'Plugin not found',
          statusCode: 404,
        });
      }
      return reply.send(plugin);
    });

    const PLUGIN_DECISION_STATUS = {
      approve: 'approved',
      revoke: 'revoked',
      disable: 'disabled',
      reject: 'rejected',
    } as const satisfies Record<string, PluginSubmission['status']>;
    for (const action of ['approve', 'revoke', 'disable', 'reject'] as const) {
      fastify.post<{ Params: { id: string } }>(`/plugins/:id/${action}`, async (request, reply) => {
        const plugin = await plugins.get(request.params.id);
        if (!plugin) {
          return reply.status(404).send({
            code: 'NOT_FOUND',
            message: 'Plugin not found',
            statusCode: 404,
          });
        }
        const body = (request.body ?? {}) as { reason?: string };
        if (
          typeof body.reason !== 'string' ||
          body.reason.trim().length < PLUGIN_DECISION_REASON_MIN
        ) {
          return reply.status(400).send({
            code: 'VALIDATION_ERROR',
            message: `reason must be at least ${PLUGIN_DECISION_REASON_MIN} characters`,
            statusCode: 400,
          });
        }
        // PRC-M002: reject is its own terminal status, not an alias of revoke.
        const status: PluginSubmission['status'] = PLUGIN_DECISION_STATUS[action];
        const updated = { ...plugin, status };
        await plugins.set(updated);
        return reply.send(updated);
      });
    }

    // PRC-H003: break-glass dual control is enforced here (not only in the console). Identity
    // comes from the verified JWT; see break-glass-policy.ts for the rules.
    const now = () => new Date();
    const actorOf = (request: FastifyRequest): BreakGlassActor | null => {
      const user = request.user as { sub?: unknown; email?: unknown } | undefined;
      const sub = typeof user?.sub === 'string' ? user.sub.trim() : '';
      if (!sub) return null;
      return { sub, email: typeof user?.email === 'string' ? user.email : undefined };
    };
    const sendPolicyError = (reply: FastifyReply, result: Extract<PolicyResult, { ok: false }>) =>
      reply
        .status(result.statusCode)
        .send({ code: result.code, message: result.message, statusCode: result.statusCode });
    const noActor = (reply: FastifyReply) =>
      reply.status(401).send({
        code: 'UNAUTHORIZED',
        message: 'A verified operator identity is required',
        statusCode: 401,
      });
    const notFound = (reply: FastifyReply) =>
      reply.status(404).send({
        code: 'NOT_FOUND',
        message: 'Break-glass request not found',
        statusCode: 404,
      });

    /**
     * Serialize every break-glass write per request id so read-check-write decisions cannot
     * interleave (e.g. an approve racing a deny, or a read-triggered expiry clobbering a revoke).
     * The keyed store has no compare-and-set; this closes the race within one gateway process.
     * Multi-replica deployments still need a conditional update in the document store
     * (tracked with PRC-H116, PgDocumentCollection).
     */
    const withLock = createKeyedLock();

    /** Persist lazy expiry, re-reading under the lock so a concurrent decision is never overwritten. */
    const persistExpiry = (id: string) =>
      withLock(id, async () => {
        const fresh = await breakGlass.get(id);
        if (!fresh) return null;
        const current = applyExpiry(fresh, now());
        if (current.status !== fresh.status) await breakGlass.set(current);
        return current;
      });

    const loadRow = async (id: string): Promise<BreakGlassRow | null> => {
      const row = await breakGlass.get(id);
      if (!row) return null;
      const current = applyExpiry(row, now());
      return current.status === row.status ? row : persistExpiry(id);
    };
    const listRows = async (): Promise<BreakGlassRow[]> => {
      const rows = await breakGlass.list();
      const out: BreakGlassRow[] = [];
      for (const row of rows) {
        const current = applyExpiry(row, now());
        out.push(current.status === row.status ? row : ((await persistExpiry(row.id)) ?? current));
      }
      return out;
    };

    /** Read → decide → write for one request, serialized per id. */
    const decide = (
      reply: FastifyReply,
      id: string,
      policy: (row: BreakGlassRow) => PolicyResult,
    ) =>
      withLock(id, async () => {
        const stored = await breakGlass.get(id);
        if (!stored) return notFound(reply);
        const current = applyExpiry(stored, now());
        if (current.status !== stored.status) await breakGlass.set(current);
        const result = policy(current);
        if (!result.ok) return sendPolicyError(reply, result);
        await breakGlass.set(result.row);
        return reply.send(result.row);
      });

    fastify.get('/break-glass', async (_request, reply) => {
      const items = await listRows();
      return reply.send({ items, data: items });
    });

    fastify.get('/break-glass/requests', async (_request, reply) => {
      const items = await listRows();
      return reply.send({ items, data: items });
    });

    fastify.get<{ Params: { id: string } }>('/break-glass/:id', async (request, reply) => {
      const row = await loadRow(request.params.id);
      if (!row) return notFound(reply);
      return reply.send(row);
    });

    fastify.post('/break-glass', async (request, reply) => {
      const actor = actorOf(request);
      if (!actor) return noActor(reply);
      const result = createRequest(
        (request.body ?? {}) as Record<string, unknown>,
        actor,
        now(),
        `bg_${randomUUID().slice(0, 8)}`,
      );
      if (!result.ok) return sendPolicyError(reply, result);
      await breakGlass.set(result.row);
      return reply.status(201).send(result.row);
    });

    const decisionReason = (request: FastifyRequest): string | undefined => {
      const reason = (request.body as { reason?: unknown } | undefined)?.reason;
      return typeof reason === 'string' && reason.trim() ? reason.trim() : undefined;
    };

    fastify.post<{ Params: { id: string } }>('/break-glass/:id/approve', async (request, reply) => {
      const actor = actorOf(request);
      if (!actor) return noActor(reply);
      return decide(reply, request.params.id, (row) => approveRequest(row, actor, now()));
    });

    fastify.post<{ Params: { id: string } }>('/break-glass/:id/deny', async (request, reply) => {
      const actor = actorOf(request);
      if (!actor) return noActor(reply);
      return decide(reply, request.params.id, (row) =>
        denyRequest(row, actor, now(), decisionReason(request)),
      );
    });

    fastify.post<{ Params: { id: string } }>('/break-glass/:id/revoke', async (request, reply) => {
      const actor = actorOf(request);
      if (!actor) return noActor(reply);
      return decide(reply, request.params.id, (row) =>
        revokeRequest(row, actor, now(), decisionReason(request)),
      );
    });

    // PRC-H005: not backed by billing yet — labelled as scaffold data, not live plans.
    const SCAFFOLD_PLANS = [
      { id: 'plan_enterprise', name: 'Enterprise', priceMonthly: null, entitlements: [] },
      { id: 'plan_standard', name: 'Standard', priceMonthly: null, entitlements: [] },
    ];
    const SCAFFOLD_THEMES = [{ id: 'theme_default', name: 'Default', status: 'published' }];
    /**
     * PRC-M002: every path the console calls is registered. Writes that have no backing service
     * yet answer 501 so the console surfaces "not applied" instead of a generic 404.
     */
    const notWired = (reply: FastifyReply, what: string) =>
      reply.status(501).send({
        code: 'NOT_IMPLEMENTED',
        message: `${what} is not wired to a persistent service yet; the change was not applied.`,
        statusCode: 501,
      });
    const scaffoldNotFound = (reply: FastifyReply, what: string) =>
      reply.status(404).send({ code: 'NOT_FOUND', message: `${what} not found`, statusCode: 404 });

    fastify.get('/plans', async (_request, reply) => {
      return reply.send({ items: SCAFFOLD_PLANS, meta: { source: 'scaffold' } });
    });

    fastify.get<{ Params: { id: string } }>('/plans/:id', async (request, reply) => {
      const plan = SCAFFOLD_PLANS.find((p) => p.id === request.params.id);
      if (!plan) return scaffoldNotFound(reply, 'Plan');
      return reply.send({ ...plan, meta: { source: 'scaffold' } });
    });

    fastify.put<{ Params: { id: string } }>('/plans/:id/entitlements', async (_request, reply) =>
      notWired(reply, 'Plan entitlement editing'),
    );

    fastify.get('/themes', async (_request, reply) => {
      return reply.send({ items: SCAFFOLD_THEMES, meta: { source: 'scaffold' } });
    });

    fastify.get<{ Params: { id: string } }>('/themes/:id', async (request, reply) => {
      const theme = SCAFFOLD_THEMES.find((t) => t.id === request.params.id);
      if (!theme) return scaffoldNotFound(reply, 'Theme');
      return reply.send({ ...theme, meta: { source: 'scaffold' } });
    });

    for (const action of ['approve', 'reject'] as const) {
      fastify.post<{ Params: { id: string } }>(`/themes/:id/${action}`, async (_request, reply) =>
        notWired(reply, `Theme ${action}`),
      );
    }

    // PRC-H005: health comes from real probes; nothing is reported healthy without a check.
    fastify.get('/health/system', async (_request, reply) => {
      const postgres = await probePostgres(getSharedPgPool() as SqlPool | null);
      return reply.send({
        generatedAt: new Date().toISOString(),
        adapters: [
          postgres,
          {
            name: 'API Gateway',
            category: 'external',
            status: 'healthy',
            latencyMs: 0,
            note: 'Serving this request',
            lastChecked: new Date().toISOString(),
          },
        ],
        queues: [],
        errors: postgres.status === 'down' ? [postgres.note] : [],
        meta: { source: 'probe' },
      });
    });

    fastify.get('/platform/health', async (_request, reply) => {
      const postgres = await probePostgres(getSharedPgPool() as SqlPool | null);
      const up = (status: string) => (status === 'healthy' ? 'up' : status);
      return reply.send({
        // Only 'ok' when every dependency was actually verified.
        status:
          postgres.status === 'healthy'
            ? 'ok'
            : postgres.status === 'down'
              ? 'degraded'
              : 'unknown',
        services: [
          { name: 'gateway', status: 'up' },
          { name: 'postgres', status: up(postgres.status), note: postgres.note },
        ],
        source: 'probe',
      });
    });

    // PRC-H005: the audit feed shows only rows present in audit_log_entries.
    const readAudit = async () => {
      const pool = getSharedPgPool() as SqlPool | null;
      if (!pool) return { items: [] as ConsoleAuditEntry[], source: 'unavailable' as const };
      return { items: await queryPlatformAudit(pool), source: 'audit_log_entries' as const };
    };

    fastify.get('/audit', async (_request, reply) => {
      const { items, source } = await readAudit();
      return reply.send({ items, data: items, meta: { source } });
    });

    fastify.get('/platform/audit', async (_request, reply) => {
      const { items, source } = await readAudit();
      return reply.send({
        items: items.map((entry) => ({
          id: entry.id,
          action: entry.action,
          actor: entry.actor,
          at: entry.timestamp,
        })),
        meta: { source },
      });
    });
  },
  { name: 'platform-admin-ui-aggregates', fastify: '5.x' },
);

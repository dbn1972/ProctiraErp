/**
 * API Gateway Application Builder
 *
 * Creates and configures the Fastify application with all plugins:
 * - CORS
 * - Rate limiting (per tenant/client/IP)
 * - JWT authentication
 * - Tenant resolution
 * - Service routing with URL prefix versioning
 * - OpenAPI documentation via @fastify/swagger
 * - Health check endpoints
 * - Global error handling
 * - Structured logging
 */

import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  auditPlugin,
  configureAuditChainKey,
  createAuditRepository,
  createRetentionScheduler,
  DEFAULT_RETENTION_INTERVAL_MS,
} from '@proctira/backend-audit';
import {
  assertAccessTokenNotRevoked,
  authPlugin,
  createAccessTokenRevocationStore,
  createKeycloakIdentityStore,
  createMfaCompletionTicketIssuer,
  createSubjectSessionRevocationStore,
  createTenantSessionRevocationStore,
  DEFAULT_TENANT_SESSION_REVOCATION_TTL_SECONDS,
  isIssuedBeforeTenantRevocation,
  isSubjectTokenRevoked,
  createOtpChallengeStore,
  createPreMfaTicketCodecFromEnv,
  createSmsProviderFromEnv,
  createUserInviteRepository,
  evaluatePermission,
  InviteService,
  createPasswordThrottleState,
  KeycloakIdentityUnavailableError,
  keycloakAuthPlugin,
  OtpService,
  PasswordLoginThrottle,
  rbacPlugin,
  registerInviteAndTenantDirectoryRoutes,
  registerKeycloakAuthRoutes,
  registerMfaRoutes,
  MemoryWebTicketStore,
  RedisWebTicketStore,
  type AccessTokenRevocationStore,
  type SubjectSessionRevocationStore,
  type TenantSessionRevocationStore,
} from '@proctira/backend-auth';
import { billingPlugin, createBillingRepository } from '@proctira/backend-billing';
import {
  asTenantScopedResolver,
  configureAreaHierarchyVersionStore,
  createAreaHierarchyResolver,
  RedisAreaHierarchyVersionStore,
} from '@proctira/backend-institution';
import { createPrivacyRepository, PrivacyService } from '@proctira/backend-privacy';
import {
  isPublicRegistrationPath,
  type PublicTenantResolver,
} from '@proctira/backend-registration';
import {
  createPublicTenantResolver,
  createTenantRepository,
  tenantLifecyclePlugin,
  KeycloakTenantAdminProvisioner,
  type TenantAdminProvisioner,
  type TenantDefaultsSeeder,
} from '@proctira/backend-tenant';
import { PLATFORM_AUDIT_TENANT_ID, PLATFORM_TENANT_CLAIM } from '@proctira/common';
import { isProductionNodeEnv } from '@proctira/common/node-env';
import { loggingPlugin } from '@proctira/logging';
import { observabilityPlugin, registerServiceSLO, SLO_CATALOG } from '@proctira/observability';
import { tenantPlugin } from '@proctira/tenant';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';

import { AbsenceAlertBus, RedisAbsenceAlertSentMarkers } from './absence-alerts.js';
import { createGatewayAuditIngestDrain } from './audit-ingest-drain.js';
import { registerAuthAudit } from './auth-audit.js';
import {
  billingEntitlementsEnforced,
  evaluateBillingEntitlement,
  tenantIdFromRequest,
} from './billing-entitlements.js';
import {
  assertAuthBootPolicy,
  resolveAuditChainKey,
  resolvePreviousJwtSecret,
  type GatewayConfig,
} from './config.js';
import {
  authenticateCredential,
  authorizeCredentialPrincipal,
  createApiKeyCredentialLookup,
  credentialKindOf,
  SHIPPED_API_KEY_SCOPE_TABLE,
  type ApiKeyCredentialLookup,
  type ApiKeyScopeGrant,
} from './credential-principals.js';
import { registerDomainPlugins } from './domain-plugins.js';
import {
  decideInstitutionScope,
  extractInstitutionIds,
  institutionRecordIdFromParams,
  type InstitutionScopeUser,
} from './institution-scope.js';
import { verifySecretCandidates } from './jwt-secrets.js';
import { createKeycloakAccountEmails } from './keycloak-account-emails.js';
import { loadGatewayKeycloakConfig } from './keycloak-config.js';
import { gatewayLoggerOptions } from './log-redaction.js';
import { PARKED_GATEWAY_PREFIXES } from './mount-matrix.js';
import {
  attachMutatingRouteAuthzTracker,
  evaluateExactMutatingAuthzGate,
  MUTATING_HTTP_METHODS,
} from './mutating-route-authz.js';
import {
  AuditAvailabilityGate,
  AuditRejectionBreaker,
  buildAuditValues,
  isAtomicMutationAuditPath,
  RAZORPAY_WEBHOOK_PATH,
  isAuditableMutationOutcome,
  MutationAuditRetryQueue,
  resolveAuditEntityId,
  shouldFailClosedOnMutationAuditFailure,
  entityTypeForPath,
  MUTATION_AUDIT_UNAVAILABLE_BODY,
  operationForMethod,
  persistMutationAudit,
  shouldAuditMutation,
  wasRegulatedMutationAuditCommitted,
} from './mutation-audit.js';
import { MutationEventBus, registerMutationEventHook } from './mutation-events.js';
import { registerNulByteGuard } from './nul-byte-guard.js';
import { areaForPlatformRoute, hasAreaAccess } from './platform-area-rbac.js';
import { registerReservedPlatformTenantGuard } from './platform-audit-tenant-guard.js';
import { registerPlatformConsoleAudit } from './platform-console-audit.js';
import { registerPlatformPrivacyDeny } from './platform-privacy-deny.js';
import { isPlatformOperatorControlPlaneRequest } from './platform-tenant.js';
import { apiContractPlugin } from './plugins/api-contract.js';
import { errorHandlerPlugin } from './plugins/error-handler.js';
import healthPlugin from './plugins/health.js';
import { resolveIdempotencyStore } from './plugins/idempotency-store.js';
import idempotencyPlugin from './plugins/idempotency.js';
import paginationCapPlugin from './plugins/pagination-cap.js';
import { providersPlugin, sandboxIdpEnabled } from './plugins/providers-plugin.js';
import serviceRouterPlugin from './plugins/service-router.js';
import storageHealthPlugin from './plugins/storage-health.js';
import { registerQueueObservability } from './queue-observability.js';
import { createRateLimitRedisClient, decideRateLimitStore } from './rate-limit-store.js';
import {
  actionForMethod,
  createGatewayRbacRegistry,
  PLATFORM_ADMIN_ROLE_IDS,
  resourceForApiPath,
  AUDIT_READ_RESOURCE,
  isAuditLogsReadPath,
  SELF_SERVICE_READ_RESOURCES,
  SELF_SERVICE_WRITE_RESOURCES,
  UNMAPPED_API_RESOURCE,
} from './rbac-registry.js';
import { createRecipientContactsFromEnv } from './recipient-contacts.js';
import {
  createScimTokenStore,
  resolveScimTokenPepper,
  type ScimTokenStore,
} from './scim-token-store.js';
import { registerBaselineSecurityHeaders } from './security-headers.js';
import { createTenantDefaultsSeederFromEnv } from './tenant-admin-plugin.js';
import { getTenantCustomRoleProvider } from './tenant-custom-roles.js';
import {
  configureTenantStatusSource,
  currentTenantStatusSource,
  isBlockingTenantStatus,
  isRequestTenantSuspended,
  noteTenantStatusChange,
  resolveTenantBlocked,
  startRedisTenantStatusBus,
  tenantSuspendBlocksAuth,
  type TenantStatusBus,
} from './tenant-entitlement.js';
import { missingFeatureForRequest, type FeaturesUser } from './tenant-features.js';
import { maxRequestsForTenant } from './tenant-plan-quotas.js';

/** Same factory as domain-plugins — Pg or shared in-memory (W1-SEC-06). */
const sharedPrivacyRepository = createPrivacyRepository();

/** PRC-H099: configured Keycloak provisioner, or undefined (fail closed upstream). */
function keycloakAdminProvisionerFromEnv(): TenantAdminProvisioner | undefined {
  const provisioner = KeycloakTenantAdminProvisioner.fromEnv();
  return provisioner.configured ? provisioner : undefined;
}

export interface BuildAppOptions {
  config: GatewayConfig;
  /** Optional trusted public tenant resolver override for composition tests. */
  publicTenantResolver?: PublicTenantResolver;
  /** Optional access-token revocation store override (tests / DI). */
  accessTokenRevocationStore?: AccessTokenRevocationStore;
  /**
   * PRC-H099: initial tenant-admin provisioner for the tenant lifecycle (tests / DI). When
   * omitted, tenant creation fails closed instead of creating a tenant without its admin.
   */
  tenantAdminProvisioner?: TenantAdminProvisioner;
  /** PRC-H099: override the roles/settings seeder used during tenant creation. */
  tenantDefaultsSeeder?: TenantDefaultsSeeder;
  /** PRC-H008: tenant-wide session revocation store override (tests / DI). */
  tenantSessionRevocationStore?: TenantSessionRevocationStore;
  /** PRC-M027: per-subject (SCIM deprovision) revocation store override (tests / DI). */
  subjectSessionRevocationStore?: SubjectSessionRevocationStore;
  /** PRC-H008: override TENANT_SUSPEND_BLOCK_AUTH (default true) for tests / DI. */
  tenantSuspendBlocksAuth?: boolean;
  /** PRC-M027 / PRC-L298: credential-principal dependencies (tests / DI). */
  credentialPrincipals?: {
    scimTokenStore?: ScimTokenStore;
    scimTokenPepper?: string;
    /** PRC-L298: API-key lookup (default: developer-portal Postgres key hash). */
    apiKeyLookup?: ApiKeyCredentialLookup;
    /**
     * PRC-L298: test-only scope table. Production always uses the shipped
     * (empty) table; it is not configurable from the environment.
     */
    apiKeyScopeTable?: Readonly<Record<string, ApiKeyScopeGrant>>;
  };
}

/**
 * Build and configure the API Gateway Fastify application.
 */
/**
 * Rate-limit bucket key (G-505 / G-731).
 *
 * Authenticated: `<jwt tenant>:<sub>` — the tenant comes from the verified
 * token (falling back to the host-resolved tenant), so a client cannot escape
 * its quota by rotating `x-tenant-id`. Anonymous: per source IP only; the raw
 * header is never used as a bucket.
 */
export function rateLimitKeyFor(request: FastifyRequest): string {
  const user = (request as unknown as { user?: { sub?: string; tenantId?: string } }).user;
  if (user?.sub) {
    const tenantId = user.tenantId ?? request.tenantId;
    return tenantId ? `${tenantId}:${user.sub}` : `user:${user.sub}`;
  }
  return `ip:${request.ip}`;
}

const RATE_LIMIT_EXEMPT_PATHS = new Set(['/health/live', '/health/ready']);

/**
 * AIT-T08-002: the liveness and readiness probes are exempt from the rate
 * limiter. With the Redis store down the limiter (fail-closed, `skipOnError:
 * false`) answered every request 500, probes included, so a liveness probe
 * would restart every replica during a Redis outage. API routes and the
 * combined `/health` stay rate-limited (`/health` answers 503 when not ready
 * either way).
 */
export function isRateLimitExemptPath(url: string): boolean {
  return RATE_LIMIT_EXEMPT_PATHS.has(url.split('?')[0]!);
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const { config } = options;
  // Lazily construct the tenant repository so the persistence-policy guard
  // (W1-SEC-12) fires at its original point in the boot sequence (tenant
  // lifecycle registration), not before the earlier production guards such as
  // the MFA_EXPOSE_OTP check (G-731). A single instance is shared between the
  // public tenant resolver and the tenant lifecycle plugin.
  let tenantRepositoryInstance: ReturnType<typeof createTenantRepository>['repository'] | undefined;
  const getTenantRepository = () => {
    tenantRepositoryInstance ??= createTenantRepository().repository;
    return tenantRepositoryInstance;
  };
  // The trusted public tenant resolver is composed after the early production
  // guards run (see the MFA guard below), so it does not trigger persistence
  // construction prematurely. It is used later by registerDomainPlugins.

  const app = Fastify({
    // PRC-L344 query-token serializer + credential/PII redaction (log-redaction.ts).
    logger: gatewayLoggerOptions(config.env),
    // W1-SEC-07: forwarding headers are ignored unless the socket peer matches
    // an explicit TRUSTED_PROXY_CIDRS entry. Never use blanket trustProxy=true.
    trustProxy:
      config.trustedProxyCidrs && config.trustedProxyCidrs.length > 0
        ? config.trustedProxyCidrs
        : false,
    requestIdHeader: 'x-request-id',
    genReqId: () => crypto.randomUUID(),
  });

  // AIT-T09-001: nosniff on every response, HSTS in production. Registered
  // before any plugin so every encapsulated context inherits the hook.
  registerBaselineSecurityHeaders(app, {
    production: isProductionNodeEnv(process.env['NODE_ENV']) || config.env === 'production',
  });

  // W1-SEC-02: track mutating route registration for inventory coverage tests.
  // Must run before domain plugins register routes.
  attachMutatingRouteAuthzTracker(app);

  // Fastify's default JSON parser 500s on Content-Type: application/json with
  // an empty body (common for bodyless POSTs from clients that always set the
  // header). Treat empty payloads as {}.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    const raw = typeof body === 'string' ? body : '';
    if (raw.length === 0) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(raw) as unknown);
    } catch (err) {
      const error = err as Error & { statusCode?: number };
      error.statusCode = 400;
      done(error, undefined);
    }
  });

  // 1. Register global error handler (first, so it catches all errors)
  await app.register(errorHandlerPlugin, {
    includeStackTrace: config.env === 'development',
  });
  // AIT-T09-005: refuse U+0000 in query, params and JSON bodies with 400 before
  // any route or store sees it (Postgres text cannot hold NUL; it used to 500).
  registerNulByteGuard(app);

  // 2. Register structured logging
  await app.register(loggingPlugin, {
    name: 'api-gateway',
    ignorePaths: ['/health', '/health/live', '/health/ready'],
  });

  // 2b. Register Prometheus metrics + /metrics endpoint
  await app.register(observabilityPlugin, {
    serviceName: 'api-gateway',
    ignorePaths: ['/health', '/health/live', '/health/ready'],
  });
  // PRC-H086: failed queue deliveries → queue_delivery_failures_total on /metrics.
  registerQueueObservability(app);
  // PRC-L493: register the gateway's catalog SLO (/slo, metrics-access protected).
  registerServiceSLO(app, SLO_CATALOG['api-gateway']!);

  // 3. Register CORS
  await app.register(cors, {
    origin: config.cors.origins,
    methods: config.cors.methods,
    credentials: config.cors.credentials,
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Tenant-ID',
      'X-Request-ID',
      'X-Correlation-ID',
      'Idempotency-Key',
      'X-CSRF-Token',
      'X-Transport-Device-Key',
    ],
    exposedHeaders: [
      'X-Request-ID',
      'X-Correlation-ID',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
      'X-Idempotency-Replay',
    ],
  });

  // 4. Register rate limiting (per tenant/client/IP).
  // G-505: max is plan-tier aware when tenant context is present; otherwise
  // falls back to gateway config.rateLimiting.maxRequests.
  // W1-ARCH-02: Redis store when REDIS_URL is set (cluster-wide); production
  // refuses silent multi-replica in-memory limiting. Redis connect failures
  // fail closed — no silent memory fallback.
  // Use preHandler so JWT + tenant resolution (onRequest) have already run.
  const rateLimitStore = decideRateLimitStore({
    NODE_ENV: process.env['NODE_ENV'] ?? config.env,
    REDIS_URL: process.env['REDIS_URL'],
    ALLOW_IN_MEMORY_RATE_LIMIT: process.env['ALLOW_IN_MEMORY_RATE_LIMIT'],
  });
  let rateLimitRedis: Awaited<ReturnType<typeof createRateLimitRedisClient>> | undefined;
  if (rateLimitStore.mode === 'redis') {
    rateLimitRedis = await createRateLimitRedisClient(rateLimitStore.redisUrl);
    app.log.info('Rate limiter using Redis store for distributed limiting (W1-ARCH-02)');
  } else {
    app.log.warn(
      { reason: rateLimitStore.reason },
      'Rate limiter using in-memory store (single-process only; set REDIS_URL for multi-replica)',
    );
  }

  await app.register(rateLimit, {
    hook: 'preHandler',
    max: (request) => {
      // G-731: plan-tier lookups trust the JWT tenant, never a caller-supplied
      // header. Anonymous requests get the gateway default.
      const user = (
        request as unknown as {
          user?: { tenantId?: string; planTier?: string; tier?: string };
        }
      ).user;
      const tenantId = user ? (user.tenantId ?? request.tenantId) : undefined;
      return maxRequestsForTenant(tenantId, user, config.rateLimiting.maxRequests);
    },
    timeWindow: config.rateLimiting.windowMs,
    keyGenerator: (request) => rateLimitKeyFor(request),
    redis: rateLimitRedis,
    // Do not skip rate limiting when the store errors — fail closed.
    skipOnError: false,
    // AIT-T08-002: health probes never touch the rate-limit store, so a Redis
    // outage leaves /health/live at 200 and lets /health/ready report 503.
    allowList: (request) => isRateLimitExemptPath(request.url),
    addHeadersOnExceeding: {
      'x-ratelimit-limit': true,
      'x-ratelimit-remaining': true,
      'x-ratelimit-reset': true,
    },
    addHeaders: {
      'x-ratelimit-limit': true,
      'x-ratelimit-remaining': true,
      'x-ratelimit-reset': true,
      'retry-after': true,
    },
  });

  if (rateLimitRedis) {
    app.addHook('onClose', async () => {
      await rateLimitRedis?.quit();
    });
  }

  // W1-SEC-09: the access-token jti/sid denylist must be shared across replicas
  // or logout is inconsistent. Prefer the same Redis client as rate-limit.
  // Production has no opt-out: without a cluster-visible store this throws.
  const accessTokenRevocationStore =
    options.accessTokenRevocationStore ??
    createAccessTokenRevocationStore({
      redis: rateLimitRedis,
      NODE_ENV: process.env['NODE_ENV'] ?? config.env,
    });
  if (rateLimitRedis) {
    app.log.info('Access-token revocation using Redis store for multi-replica logout (W1-SEC-09)');
  } else {
    app.log.warn(
      'Access-token revocation using in-memory store (single-process only; set REDIS_URL for multi-replica)',
    );
  }
  if (!app.hasDecorator('accessTokenRevocationStore')) {
    app.decorate('accessTokenRevocationStore', accessTokenRevocationStore);
  }
  // PRC-H008 / PRC-H098: TENANT_SUSPEND_BLOCK_AUTH (default true, fail closed) blocks login,
  // refresh and every authenticated request for a suspended/decommissioned tenant, and suspension
  // revokes the tenant's sessions through a shared (Redis) revocation epoch.
  const suspendBlocksAuth = options.tenantSuspendBlocksAuth ?? tenantSuspendBlocksAuth();
  const tenantSessionRevocation =
    options.tenantSessionRevocationStore ??
    createTenantSessionRevocationStore({
      redis: rateLimitRedis,
      NODE_ENV: process.env['NODE_ENV'] ?? config.env,
    });

  // PRC-M027: SCIM deprovision revokes the subject's sessions through a shared (Redis) entry
  // keyed by tenant + email, the link between the directory record and the login identity.
  const subjectSessionRevocation =
    options.subjectSessionRevocationStore ??
    createSubjectSessionRevocationStore({
      redis: rateLimitRedis,
      NODE_ENV: process.env['NODE_ENV'] ?? config.env,
    });
  if (!app.hasDecorator('subjectSessionRevocationStore')) {
    app.decorate('subjectSessionRevocationStore', subjectSessionRevocation);
  }

  // 4b. W3-D1: reject unbounded list pageSize before domain handlers run
  await app.register(paginationCapPlugin);

  // 5. Register health check (before auth, so it's always accessible)
  await app.register(apiContractPlugin);
  await app.register(healthPlugin, {
    services: config.services,
  });

  // 5b. Object storage health (install CLI / ops) — public probe, no JWT
  await app.register(storageHealthPlugin);

  // 6. Register OpenAPI documentation via @fastify/swagger
  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'ProctiraERP Unified Platform API',
        description: 'API Gateway for the ProctiraERP education management platform',
        version: '1.0.0',
        contact: {
          name: 'ProctiraERP Team',
        },
      },
      servers: [
        {
          url: `http://localhost:${config.port}`,
          description: 'Local development server',
        },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
          tenantHeader: {
            type: 'apiKey',
            in: 'header',
            name: 'X-Tenant-ID',
          },
        },
        parameters: {
          IdempotencyKey: {
            name: 'Idempotency-Key',
            in: 'header',
            required: false,
            description:
              'Unique key for idempotent POST/PUT/PATCH requests. If the same key is sent again within 24 hours, the cached response is returned without re-executing the operation. Used by the offline-first Sync_Queue to safely replay requests.',
            schema: {
              type: 'string',
              format: 'uuid',
              example: '550e8400-e29b-41d4-a716-446655440000',
            },
          },
        },
      },
      security: [{ bearerAuth: [] }, { tenantHeader: [] }],
      tags: [
        { name: 'Health', description: 'Health check endpoints' },
        { name: 'Gateway', description: 'Gateway management endpoints' },
        { name: 'auth', description: 'Authentication service' },
        { name: 'institutions', description: 'Institution management service' },
        { name: 'students', description: 'Student management service' },
        { name: 'staff', description: 'Staff management service' },
        { name: 'assessments', description: 'Assessment service' },
        { name: 'attendance', description: 'Attendance service' },
        { name: 'examinations', description: 'Examination service' },
      ],
    },
  });

  // Register Swagger UI. G-713: off in production unless DOCS_PUBLIC=1 so the
  // full route inventory is not served anonymously from a live tenant host.
  const docsEnabled = config.env !== 'production' || process.env['DOCS_PUBLIC'] === '1';
  if (docsEnabled) {
    await app.register(swaggerUi, {
      routePrefix: '/docs',
      uiConfig: {
        docExpansion: 'list',
        deepLinking: true,
      },
    });
  }

  // 7. Authentication: Keycloak RS256 is the platform IdP (ADR-001).
  // When KEYCLOAK_ISSUER + KEYCLOAK_CLIENT_ID are set, verify Keycloak JWKS tokens.
  // Omitting them keeps local HS-JWT as a CI/headless fallback only — not an alternate product IdP.
  // UATENV-D07: carries the gateway RBAC role catalogue for Keycloak role mapping.
  const keycloak = loadGatewayKeycloakConfig();
  // PRC-M011: no silent HS fallback / localhost IdP redirects in deployed envs.
  assertAuthBootPolicy({ configEnv: config.env, keycloakConfigured: Boolean(keycloak) });
  // G-713: the only anonymous surface is health probes, docs (non-prod), and the
  // pre-login auth flows. `/api/v1/services` and `/api/v1/auth/roles` require a JWT.
  const authExcludePaths = [
    '/health',
    '/health/live',
    '/health/ready',
    // PRT-T02-3: Prometheus presents the W1-SEC-07 metrics bearer, not a JWT.
    // Both routes keep their own fail-closed guard (authorizeMetricsAccess:
    // bearer / IP allowlist / loopback-only in production); without this the
    // JWT hook answered every scrape and /metrics serialised that as a 500.
    '/metrics',
    '/slo',
    ...(docsEnabled ? ['/docs', '/docs/*'] : []),
    '/api/v1/auth/login',
    '/api/v1/auth/callback',
    '/api/v1/auth/password',
    // X3 (D-UFG-06): anonymous reset request; always 202, rate limited, never enumerates.
    '/api/v1/auth/forgot-password',
    '/api/v1/auth/ticket',
    '/api/v1/auth/logout',
    '/api/v1/auth/refresh',
    '/api/v1/auth/mfa/otp/send',
    '/api/v1/auth/mfa/otp/resend',
    '/api/v1/auth/mfa/resend',
    '/api/v1/auth/mfa/verify',
    // HMAC capability URL (short TTL). The token is the credential; JWT is not sent.
    '/api/v1/scholarships/document-downloads',
    // PR A T1.7: Razorpay webhook. The X-Razorpay-Signature HMAC over the raw body is
    // the credential (verified by the fees handler before anything is parsed); the
    // route exists only when fees run live with full Razorpay config.
    RAZORPAY_WEBHOOK_PATH,
    '/auth/mfa/otp/send',
    '/auth/mfa/otp/resend',
    '/auth/mfa/resend',
    '/auth/mfa/verify',
    // PRC-M023: /api/v1/storage/health is no longer anonymous (platform admin only).
  ];
  const authMiddlewareExcludePaths = [
    ...authExcludePaths,
    // Auth plugins accept exact/prefix exclusions. The later gateway hook
    // selectively re-enforces JWT for every non-public registration route.
    '/api/v1/registrations',
    '/api/v1/registrations/*',
  ];

  // PRC-M497: OTP send/verify are bound to a login through the pre-MFA ticket
  // (MFA_PRE_TICKET_SECRET; never JWT_SECRET). Without the secret in a deployed
  // environment no ticket is minted or accepted, so OTP send stays fail-closed (401).
  const preMfaTicket = createPreMfaTicketCodecFromEnv(process.env);
  if (!preMfaTicket) {
    app.log.warn('MFA_PRE_TICKET_SECRET is not set; SMS OTP send/verify stay disabled (PRC-M497)');
  }
  // PRC-M497: single-use login-completion tickets, shared across replicas through Redis.
  const mfaCompletionStore = rateLimitRedis
    ? new RedisWebTicketStore(rateLimitRedis, 'auth:mfa-complete:')
    : new MemoryWebTicketStore();

  // X3 (D-UFG-06/07): Keycloak-sent reset and invite emails (KEYCLOAK_ADMIN_* service account).
  const accountEmails = keycloak
    ? createKeycloakAccountEmails({
        tenantDirectory: getTenantRepository(),
        redis: rateLimitRedis,
        log: { warn: (msg) => app.log.warn(msg), info: (obj, msg) => app.log.info(obj, msg) },
      })
    : undefined;

  if (keycloak) {
    // G-704: identities persist in Postgres when DATABASE_URL is set.
    const identityStore = createKeycloakIdentityStore();
    await app.register(keycloakAuthPlugin, {
      config: keycloak,
      excludePaths: authMiddlewareExcludePaths,
      identityStore,
      revocationStore: accessTokenRevocationStore,
    });
    await registerKeycloakAuthRoutes(app, {
      ...keycloak,
      identityStore,
      clientSecret: process.env['KEYCLOAK_CLIENT_SECRET'],
      redirectUri:
        process.env['KEYCLOAK_REDIRECT_URI'] ??
        `http://localhost:${config.port}/api/v1/auth/callback`,
      webOrigin: process.env['NEXT_PUBLIC_WEB_URL'] ?? 'http://localhost:3201',
      tenantDirectory: getTenantRepository(),
      // UATENV-D09: post-login return to the user's own tenant host (`<slug>.<base>`).
      tenantWebBaseDomain: config.tenant.baseDomain,
      // PRC-M500: one-time login tickets must be redeemable on any replica.
      ...(rateLimitRedis ? { webTicketStore: new RedisWebTicketStore(rateLimitRedis) } : {}),
      // PRC-M497: /password mints the pre-MFA ticket; /password/mfa redeems completion tickets.
      ...(preMfaTicket ? { preMfaTicket } : {}),
      mfaCompletionStore,
      // X3 (D-UFG-06): POST /forgot-password asks Keycloak to email a reset link.
      ...(accountEmails?.passwordReset ? { passwordReset: accountEmails.passwordReset } : {}),
      forgotPasswordThrottle: accountEmails?.forgotPasswordThrottle,
      // B1: a web-BFF-signed browser IP keys the per-IP bucket; else request.ip.
      forgotPasswordClientIp: accountEmails?.forgotPasswordClientIp,
      // PRC-H008 / PRC-H098: suspended tenants cannot sign in or refresh.
      tenantAuthGate: suspendBlocksAuth ? (tenantId) => resolveTenantBlocked(tenantId) : undefined,
      tenantSessionRevocation: suspendBlocksAuth ? tenantSessionRevocation : undefined,
      // PRC-H043: the /password failure budget is shared across replicas through the same
      // Redis client as rate limiting; production without Redis refuses to boot.
      passwordThrottle: new PasswordLoginThrottle({
        state: createPasswordThrottleState({
          redis: rateLimitRedis,
          NODE_ENV: process.env['NODE_ENV'] ?? config.env,
        }),
      }),
    });
  } else {
    await app.register(authPlugin, {
      config: {
        jwt: {
          secret: config.jwt.secret,
          issuer: config.jwt.issuer,
          audience: config.jwt.audience,
          accessTokenExpiresIn: 900,
        },
        refreshToken: {
          maxLifetime: 30 * 24 * 60 * 60,
        },
        session: {
          duration: 8 * 60 * 60,
        },
        password: {
          saltRounds: 12,
        },
        lockout: {
          maxAttempts: 3,
          windowSeconds: 900,
          durationSeconds: 900,
        },
      },
      excludePaths: authMiddlewareExcludePaths,
      revocationStore: accessTokenRevocationStore,
    });
  }

  // MFA OTP endpoints (Postgres challenges when DATABASE_URL is set — G-704;
  // console SMS unless TWILIO_* is set). Registered in both modes so clients
  // can exercise SMS OTP without Keycloak.
  // G-731: MFA_EXPOSE_OTP is a local-dev convenience only — refuse it in production.
  const exposeOtp = process.env['MFA_EXPOSE_OTP'] === 'true';
  if (exposeOtp && isProductionNodeEnv(process.env['NODE_ENV'])) {
    throw new Error('MFA_EXPOSE_OTP=true is not allowed when NODE_ENV=production');
  }

  // Compose the trusted public tenant resolver now that the early production
  // guards (above) have run. In tests a resolver may be injected directly.
  const publicTenantResolver =
    options.publicTenantResolver ??
    createPublicTenantResolver({
      repository: getTenantRepository(),
      baseDomain: config.tenant.baseDomain,
    });

  const otpService = new OtpService({
    store: createOtpChallengeStore(),
    sms: createSmsProviderFromEnv(),
    exposeCodeInResponse: exposeOtp,
    // PRC-L281: shared HMAC pepper so any replica can verify a challenge.
    pepper: process.env['MFA_OTP_PEPPER'] || config.jwt.secret,
    // PRC-M498: throttled sends / lockouts are alertable (SMS pumping, guessing).
    onAbuseSignal: (signal) => app.log.warn({ otpAbuse: signal }, 'otp abuse signal'),
  });
  // PRC-M497: the Keycloak /password step mints the pre-MFA ticket (above); /auth/mfa/verify
  // answers with a completion ticket that /auth/password/mfa redeems for the held tokens.
  // UAT X2: the OTP phone is resolved server-side from the staff / guardian contact
  // phone on file (E.164 or none). D-UFG-03 (owner-delegated, confirm at E4): SMS OTP at
  // sign-in is not part of the product design, so no mfaPolicy is wired and
  // /auth/mfa/otp/send stays unreachable without a pre-MFA ticket. Keycloak is the IdP
  // (ADR-001) and admin MFA is TOTP/WebAuthn (docs/PRODUCTION_READINESS.md 2.10). The
  // PRC-H043 mfaPolicy option stays available for an owner who wants SMS OTP.
  const recipientContacts = createRecipientContactsFromEnv(process.env, {
    warn: (obj, msg) => app.log.warn(obj, msg),
  });
  const mfaRouteOptions = {
    otpService,
    resolvePhone: async ({ userId, tenantId }: { userId?: string; tenantId: string }) =>
      userId ? recipientContacts.lookupPhone(tenantId, userId) : null,
    ...(preMfaTicket
      ? {
          preMfaTicket,
          issueCompletionTicket: createMfaCompletionTicketIssuer(mfaCompletionStore),
        }
      : {}),
  };
  await registerMfaRoutes(app, { ...mfaRouteOptions, prefix: '/api/v1/auth' });
  await registerMfaRoutes(app, { ...mfaRouteOptions, prefix: '/auth' });

  // Admin invites (Postgres when DATABASE_URL is set — G-704). Only useful when Keycloak (or another IdP) is on.
  if (keycloak) {
    const inviteService = new InviteService({
      repository: createUserInviteRepository(),
      // X3 (D-UFG-07): Keycloak emails the set-password link for a tenant-bound realm user.
      ...(accountEmails?.inviteEmailSender ? { emailSender: accountEmails.inviteEmailSender } : {}),
    });
    await registerInviteAndTenantDirectoryRoutes(app, {
      inviteService,
      tenantDirectory: getTenantRepository(),
      // PRC-M017: invites live under /api/v1 so RBAC, the suspended-tenant gate
      // and mutation audit apply; root paths are 308 redirects only.
      // GET /tenants/mine stays at root: read-only, JWT-derived, behind the
      // global auth hook (the /api/v1 `tenants` segment is platform-only).
      prefix: '/api/v1',
      legacyRootRedirects: true,
    });
  }

  // PRC-M027: dedicated hashed SCIM provisioning tokens. Deployed boots need
  // SCIM_TOKEN_PEPPER from the secret manager (resolveScimTokenPepper throws).
  const scimTokenPepper =
    options.credentialPrincipals?.scimTokenPepper ?? resolveScimTokenPepper(process.env);
  const scimTokens =
    options.credentialPrincipals?.scimTokenStore ?? createScimTokenStore(scimTokenPepper);
  if (!app.hasDecorator('scimTokenStore')) {
    app.decorate('scimTokenStore', scimTokens);
  }
  // PRC-L298: inbound developer-portal API keys (read-only, scope-table bound).
  const apiKeyLookup = options.credentialPrincipals?.apiKeyLookup ?? createApiKeyCredentialLookup();
  const apiKeyScopeTable =
    options.credentialPrincipals?.apiKeyScopeTable ?? SHIPPED_API_KEY_SCOPE_TABLE;

  // G-504 — secrets accepted during rotation (current first, then previous).
  const jwtVerifySecrets = verifySecretCandidates({
    current: config.jwt.secret,
    // PRC-M011: same strength rules as JWT_SECRET for injected configs too.
    previous: resolvePreviousJwtSecret(config.env, config.jwt.previousSecret, config.jwt.secret),
    currentKid: 'current',
    previousKid: 'previous',
  });

  // 7b. Global auth enforcement via onRequest hook
  // This ensures JWT is verified before tenant resolution can read JWT claims
  app.addHook('onRequest', async (request, reply) => {
    const url = request.url.split('?')[0]!;
    const isExcluded =
      isPublicRegistrationPath(url) ||
      authExcludePaths.some((excluded) => {
        if (excluded.endsWith('/*')) {
          return url.startsWith(excluded.slice(0, -2));
        }
        return url === excluded;
      });

    const authHeader = request.headers.authorization;
    const bearer =
      typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice('Bearer '.length).trim()
        : undefined;

    // Local HS JWT — try current secret, then previous (rotation window G-504).
    // Use app.jwt.verify (not request.jwtVerify) so the previous key is not
    // overwritten by the plugin's secret callback.
    const verifyLocalBearer = (token: string): unknown => {
      for (const secret of jwtVerifySecrets) {
        try {
          return app.jwt.verify(token, {
            key: secret,
            allowedIss: config.jwt.issuer,
            allowedAud: config.jwt.audience,
          });
        } catch {
          // try next secret
        }
      }
      return undefined;
    };

    if (isExcluded) {
      // Public path: never 401, but if the caller presents a valid token, bind
      // the principal so downstream keying (rate limit, audit) is per-user
      // rather than per-IP (G-731). Invalid / revoked tokens are ignored here.
      if (bearer && !keycloak) {
        const payload = verifyLocalBearer(bearer);
        if (payload) {
          const claims = payload as { jti?: string; sessionId?: string };
          const revocation = await assertAccessTokenNotRevoked(claims, {
            store: accessTokenRevocationStore,
            requireStore: false,
          });
          if (revocation.ok) {
            request.user = payload as typeof request.user;
          }
        }
      }
      return;
    }

    // PRC-M027 / PRC-L298: credential principals (dedicated SCIM tokens, API
    // keys) are resolved before any JWT strategy; a SCIM path never accepts a JWT.
    let credentialAuth: Awaited<ReturnType<typeof authenticateCredential>>;
    try {
      credentialAuth = await authenticateCredential({
        path: url,
        bearer,
        scimTokens,
        scimPepper: scimTokenPepper,
        apiKeys: apiKeyLookup,
      });
    } catch (error) {
      request.log.error({ err: error }, 'credential lookup failed');
      return reply.status(503).send({
        code: 'CREDENTIAL_LOOKUP_UNAVAILABLE',
        message: 'Credential could not be verified; try again shortly',
        statusCode: 503,
      });
    }
    if (credentialAuth.kind === 'unauthorized') {
      return reply.status(401).send({
        code: 'UNAUTHORIZED',
        message: credentialAuth.message,
        statusCode: 401,
      });
    }
    if (credentialAuth.kind === 'principal') {
      request.user = credentialAuth.principal as unknown as typeof request.user;
      return;
    }

    // Keycloak mode: plugin decorates jwtVerify with JWKS validation + revocation.
    if (keycloak) {
      try {
        await request.jwtVerify();
      } catch (error) {
        // AIT-T08-003: the identity store, identity cache or revocation store is
        // down. Still fail-closed (no principal), but answer 503 so clients retry
        // instead of treating a valid session as dead. Invalid tokens stay 401.
        if (error instanceof KeycloakIdentityUnavailableError) {
          request.log.warn({ err: error }, 'token verification dependency unavailable');
          return reply.status(503).send({
            code: 'IDENTITY_UNAVAILABLE',
            message: error.message,
            statusCode: 503,
          });
        }
        return reply.status(401).send({
          code: 'UNAUTHORIZED',
          message: 'Invalid or expired access token',
          statusCode: 401,
        });
      }
      return;
    }

    if (!bearer) {
      return reply.status(401).send({
        code: 'UNAUTHORIZED',
        message: 'Invalid or expired access token',
        statusCode: 401,
      });
    }

    const payload = verifyLocalBearer(bearer);
    if (!payload) {
      return reply.status(401).send({
        code: 'UNAUTHORIZED',
        message: 'Invalid or expired access token',
        statusCode: 401,
      });
    }

    const claims = payload as { jti?: string; sessionId?: string };
    const revocation = await assertAccessTokenNotRevoked(claims, {
      store: accessTokenRevocationStore,
    });
    if (!revocation.ok) {
      return reply.status(401).send({
        code: 'TOKEN_REVOKED',
        message:
          revocation.reason === 'store_unavailable'
            ? 'Access token revocation check unavailable'
            : 'Access token has been revoked',
        statusCode: 401,
        reason: revocation.reason,
      });
    }

    request.user = payload as typeof request.user;
  });

  // 7c. Strip forgeable client identity headers AFTER auth (G-102, W1-SEC-01).
  // Actor identity comes only from the verified JWT (request.user / getActor).
  // Tenant scope for authenticated routes requires a verified UUID JWT claim
  // (or trusted slug→UUID lookup). Client X-Tenant-ID is never trusted; raw
  // hostname slugs are rejected when slug lookup is disabled (below).
  const FORGEABLE_CLIENT_HEADERS = new Set([
    'x-user-id',
    'x-actor',
    'x-actor-id',
    'x-userid',
    'x-tenant-id',
  ]);
  app.addHook('onRequest', async (request) => {
    for (const key of Object.keys(request.headers)) {
      if (FORGEABLE_CLIENT_HEADERS.has(key.toLowerCase())) {
        delete request.headers[key];
      }
    }
  });

  // AIT-T01-001 Deny (owner 2026-11-30): platform principals get an explicit 403
  // on /api/v1/privacy before tenant resolution; no personal-data/DSAR content.
  registerPlatformPrivacyDeny(app);

  // 8. Register tenant resolution (after auth, so JWT claims are available).
  // W1-SEC-01 COMPLETE: resolveSlugToId stays false here (no Prisma tenant
  // finder on the gateway), so authenticated requests cannot fall through to
  // a raw hostname slug — they need a verified UUID tenantId claim.
  await app.register(tenantPlugin, {
    baseDomain: config.tenant.baseDomain,
    headerName: config.tenant.headerName,
    excludePaths: [...authExcludePaths, '/api/v1/services'],
    // AIT-T01-001: a platform-tenant operator (tenant claim `platform`) on a platform
    // control-plane route has no tenant to resolve; the RBAC hook still decides it.
    excludeRequest: (request) =>
      isPublicRegistrationPath(request.url) || isPlatformOperatorControlPlaneRequest(request),
    resolveSlugToId: false,
    requireJwtTenantWhenAuthenticated: true,
  });
  // D36: the reserved platform audit tenant is never a request tenant.
  registerReservedPlatformTenantGuard(app);

  // 8-pre. PRC-H008 / PRC-H098 — with TENANT_SUSPEND_BLOCK_AUTH (default) a suspended tenant's
  // sessions are revoked: every authenticated /api/v1 request is refused while suspended, and a
  // token issued before the suspension stays revoked after reactivation.
  if (suspendBlocksAuth) {
    app.addHook('onRequest', async (request, reply) => {
      const url = request.url.split('?')[0]!;
      if (!url.startsWith('/api/v1/')) return;
      if (isPublicRegistrationPath(url)) return;
      if (url.startsWith('/api/v1/auth/') || url === '/api/v1/auth') return;
      const user = request.user as
        { tenantId?: string; iat?: number; tenantStatus?: string } | null | undefined;
      const tenantId = user?.tenantId;
      if (!tenantId) return;
      // AIT-T01-001: the platform tenant is not a tenant that can be suspended.
      if (isPlatformOperatorControlPlaneRequest(request)) return;
      let blocked: boolean;
      let revokedAt: number | null;
      try {
        blocked =
          isRequestTenantSuspended(tenantId, user) || (await resolveTenantBlocked(tenantId));
        revokedAt = blocked
          ? null
          : await tenantSessionRevocation.tenantSessionsRevokedAt(tenantId);
      } catch (error) {
        request.log.error({ err: error, tenantId }, 'tenant status lookup failed');
        return reply.status(503).send({
          code: 'TENANT_STATUS_UNAVAILABLE',
          message: 'Tenant status could not be verified; try again shortly',
          statusCode: 503,
        });
      }
      if (blocked) {
        return reply.status(403).send({
          code: 'TENANT_SUSPENDED',
          message: 'Tenant is suspended; its sessions are revoked',
          statusCode: 403,
        });
      }
      if (isIssuedBeforeTenantRevocation(user?.iat, revokedAt)) {
        return reply.status(401).send({
          code: 'SESSION_REVOKED',
          message: 'This session was ended; sign in again',
          statusCode: 401,
        });
      }
    });
  }
  // 8-pre-b. PRC-M027 — a user deprovisioned through SCIM loses every session: while the
  // directory record is suspended all of the subject's tokens are refused (also ones minted by
  // a later refresh); after reprovisioning only tokens issued before the deprovision stay dead.
  app.addHook('onRequest', async (request, reply) => {
    const url = request.url.split('?')[0]!;
    if (!url.startsWith('/api/v1/')) return;
    if (isPublicRegistrationPath(url)) return;
    if (url.startsWith('/api/v1/auth/') || url === '/api/v1/auth') return;
    const user = request.user as
      { tenantId?: string; email?: string; iat?: number } | null | undefined;
    const tenantId = user?.tenantId;
    const email = typeof user?.email === 'string' ? user.email.trim() : '';
    if (!tenantId || !email) return;
    let revoked: boolean;
    try {
      revoked = isSubjectTokenRevoked(
        user?.iat,
        await subjectSessionRevocation.subjectRevocation(tenantId, email),
      );
    } catch (error) {
      request.log.error({ err: error }, 'subject revocation lookup failed');
      return reply.status(503).send({
        code: 'SESSION_STATUS_UNAVAILABLE',
        message: 'Session status could not be verified; try again shortly',
        statusCode: 503,
      });
    }
    if (revoked) {
      return reply.status(401).send({
        code: 'SESSION_REVOKED',
        message: 'This session was ended; sign in again',
        statusCode: 401,
      });
    }
  });
  // 8a. G-106 — Suspended tenants cannot mutate /api/v1 (except /auth); reads stay allowed.
  // PRC-H008 / PRC-H098: status is resolved from the tenant store (TTL cache, invalidated on
  // lifecycle transitions — wired after tenantLifecyclePlugin below), not only an env list.
  const SUSPEND_MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  const SUSPENSION_REMEDIATION_PREFIXES = ['/api/v1/billing/', '/api/v1/privacy/'];
  app.addHook('onRequest', async (request, reply) => {
    const method = request.method.toUpperCase();
    if (!SUSPEND_MUTATING.has(method)) return;
    const url = request.url.split('?')[0]!;
    if (!url.startsWith('/api/v1/')) return;
    if (isPublicRegistrationPath(url)) return;
    if (url.startsWith('/api/v1/auth/') || url === '/api/v1/auth') return;
    // A suspended tenant must still be able to remediate (pay/reactivate its subscription) and
    // exercise data-subject rights; everything else is read-only while suspended.
    if (SUSPENSION_REMEDIATION_PREFIXES.some((prefix) => url.startsWith(prefix))) return;
    const tenantId = request.tenantId ?? request.user?.tenantId;
    const userClaim = request.user as { tenantStatus?: string } | undefined;
    let blocked = isRequestTenantSuspended(tenantId, userClaim);
    if (!blocked && tenantId) {
      try {
        blocked = await resolveTenantBlocked(tenantId);
      } catch (error) {
        // Fail closed for writes when the tenant store cannot be read.
        request.log.error({ err: error, tenantId }, 'tenant status lookup failed');
        return reply.status(503).send({
          code: 'TENANT_STATUS_UNAVAILABLE',
          message: 'Tenant status could not be verified; try again shortly',
          statusCode: 503,
        });
      }
    }
    if (blocked) {
      return reply.status(403).send({
        code: 'TENANT_SUSPENDED',
        message: 'Tenant is suspended; mutating requests are not allowed',
        statusCode: 403,
      });
    }
  });
  // 8a-bis. G-810 — Feature entitlements (optional modules). Absent feature maps allow.
  app.addHook('onRequest', async (request, reply) => {
    const url = request.url.split('?')[0]!;
    if (!url.startsWith('/api/v1/')) return;
    if (isPublicRegistrationPath(url)) return;
    if (url.startsWith('/api/v1/auth/') || url === '/api/v1/auth') return;
    const tenantId = request.tenantId ?? request.user?.tenantId;
    const user = request.user as FeaturesUser | undefined;
    const missing = missingFeatureForRequest(tenantId, user, url);
    if (missing) {
      return reply.status(403).send({
        code: 'FEATURE_NOT_ENTITLED',
        message: `Tenant is not entitled to feature '${missing}'`,
        feature: missing,
        statusCode: 403,
      });
    }
  });

  // 8a-quater. G-811 / PRC-H044 — Plan entitlements & per-plan quotas enforced
  // against the tenant's real subscription (billingService.checkEntitlement).
  // Premium-feature routes return 402/403; quota-limited creates (student/staff
  // seat caps) return 402 (no plan) / 429 (quota exhausted). Fails closed: no
  // active subscription ⇒ denied on every gated route. Opt-in per deployment
  // via BILLING_ENTITLEMENTS_ENFORCED (safest default: off until subscriptions
  // are seeded — documented in billing-entitlements.ts). The /billing/me/* self
  // read is never gated by itself (it has no premium/quota segment).
  if (billingEntitlementsEnforced()) {
    app.addHook('onRequest', async (request, reply) => {
      const url = request.url.split('?')[0]!;
      if (!url.startsWith('/api/v1/')) return;
      if (isPublicRegistrationPath(url)) return;
      if (url.startsWith('/api/v1/auth/') || url === '/api/v1/auth') return;
      const denial = await evaluateBillingEntitlement(
        app.billingService,
        tenantIdFromRequest(request),
        request.method,
        url,
      );
      if (denial) {
        return reply.status(denial.statusCode).send({
          code: denial.code,
          message: denial.message,
          statusCode: denial.statusCode,
          ...(denial.feature ? { feature: denial.feature } : {}),
          ...(denial.metric ? { metric: denial.metric } : {}),
          ...(denial.quota ? { quota: denial.quota } : {}),
        });
      }
    });
  }

  // PRC-H044 — tenant self-service read of its own entitlements. Scoped
  // strictly to the JWT tenant (RBAC resource `billing-self`); never reaches
  // the platform-admin-only billing routes. Available even while suspended so a
  // tenant can see why it is blocked.
  app.get('/api/v1/billing/me/entitlements', async (request, reply) => {
    const tenantId = tenantIdFromRequest(request);
    if (!tenantId) {
      return reply.status(401).send({
        code: 'UNAUTHORIZED',
        message: 'Tenant context required',
        statusCode: 401,
      });
    }
    const summary = await app.billingService.getTenantEntitlements(tenantId);
    return reply.status(200).send(summary);
  });

  // 8a-ter. G-805 — School (institution) scope for school-bound principals.
  //
  // G-805-FIX-1: decideInstitutionScope's 'inject' branch defaults a missing
  // institutionId to the caller's PRIMARY institution, and only does so for
  // GET/HEAD (see isInstitutionInjectionMethod) — no mutating-method route
  // handler in this repo reads query.institutionId, so injecting one there
  // would be dead data at best and a latent risk if some future handler
  // starts trusting a gateway-written query field nobody actually supplied.
  // The 'deny' branch is unaffected by method: it fires whenever the caller
  // explicitly supplied an institutionId outside their allowed set, which is
  // a real authorization check that must hold for writes exactly as for reads.
  app.addHook('onRequest', async (request, reply) => {
    const url = request.url.split('?')[0]!;
    if (!url.startsWith('/api/v1/')) return;
    if (isPublicRegistrationPath(url)) return;
    if (url.startsWith('/api/v1/auth/') || url === '/api/v1/auth') return;
    const user = request.user as InstitutionScopeUser | undefined;
    if (!user) return;
    // PRC-H004: check every id the request names (query/params, both key spellings, and an
    // /institutions/:id record id). The body is not parsed yet; preValidation below covers it.
    const named = extractInstitutionIds({ query: request.query, params: request.params });
    const recordId = institutionRecordIdFromParams(url, request.params);
    if (recordId && !named.includes(recordId)) named.push(recordId);
    const denied = named
      .map((id) => decideInstitutionScope(user, url, id, request.method))
      .find((d) => d.action === 'deny');
    const decision = denied ?? decideInstitutionScope(user, url, named[0], request.method);
    if (decision.action === 'deny') {
      return reply.status(403).send({
        code: 'INSTITUTION_OUT_OF_SCOPE',
        message: 'Institution is outside the caller school scope',
        institutionId: decision.institutionId,
        statusCode: 403,
      });
    }
    if (decision.action === 'inject') {
      const current =
        request.query && typeof request.query === 'object'
          ? (request.query as Record<string, unknown>)
          : {};
      Object.defineProperty(request, 'query', {
        value: { ...current, institutionId: decision.institutionId },
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  });
  // PRC-H004: the onRequest gate above runs before Fastify parses the body, so a body-carried
  // institutionId (POST/PUT/PATCH writes) was never checked and a school-bound user could write
  // to another school. Re-run the scope decision on the parsed body in preValidation.
  app.addHook('preValidation', async (request, reply) => {
    const url = request.url.split('?')[0]!;
    if (!url.startsWith('/api/v1/')) return;
    if (isPublicRegistrationPath(url)) return;
    if (url.startsWith('/api/v1/auth/') || url === '/api/v1/auth') return;
    const user = request.user as InstitutionScopeUser | undefined;
    if (!user) return;
    const decision = extractInstitutionIds({ body: request.body })
      .map((id) => decideInstitutionScope(user, url, id, request.method))
      .find((d) => d.action === 'deny');
    if (decision?.action === 'deny') {
      return reply.status(403).send({
        code: 'INSTITUTION_OUT_OF_SCOPE',
        message: 'Institution is outside the caller school scope',
        institutionId: decision.institutionId,
        statusCode: 403,
      });
    }
  });

  // 8b. Register Idempotency-Key support (after tenant, so tenant scoping works).
  // PRC-M010: replay runs in preHandler, i.e. after every onRequest gate below
  // (RBAC, mutating authz, scope) and the preHandler rate limiter.
  // W1-ARCH-03: Redis required when IDEMPOTENCY_STORE=redis / REDIS_URL / production —
  // never silently fall back to process memory (refuse boot or request-time 503).
  const idempotencyStore = await resolveIdempotencyStore();
  await app.register(idempotencyPlugin, {
    storeMode: idempotencyStore.mode,
    redis: idempotencyStore.redis,
    ttlSeconds: parseInt(process.env['IDEMPOTENCY_TTL_SECONDS'] || '86400', 10),
    lockTtlSeconds: parseInt(process.env['IDEMPOTENCY_LOCK_TTL_SECONDS'] || '60', 10),
    // PRC-M010: never share an anonymous / `global` replay space between callers.
    requireScope: true,
    excludePaths: [
      ...authExcludePaths,
      '/api/v1/services',
      // Public submit owns database-atomic idempotency on admission_applications.
      '/api/v1/registrations',
    ],
  });

  // 8c. Mount RBAC (G-101) after tenant resolution and before domain plugins.
  const rbacRegistry = createGatewayRbacRegistry();
  // PRC-H101: tenant custom roles (tenant.roles) feed authorization. The base
  // registry ids are immutable built-ins; a tenant document reusing one is ignored.
  const baseRoleIds = new Set(rbacRegistry.getAllRoles().map((r) => r.roleId));
  const customRoleProvider = getTenantCustomRoleProvider(baseRoleIds);
  // PRC-L119: area create/move bumps a per-tenant stamp in the shared Redis so every replica's
  // RBAC area resolver reloads the tree within ~1s (TTL remains the bound without Redis).
  configureAreaHierarchyVersionStore(
    rateLimitRedis ? new RedisAreaHierarchyVersionStore(rateLimitRedis) : undefined,
  );
  const areaResolver = createAreaHierarchyResolver();
  await app.register(rbacPlugin, {
    registry: rbacRegistry,
    areaResolver,
  });

  // 8d. Mount audit trail (G-105) — Postgres when DATABASE_URL is set (G-704).
  // Prefix avoids clash with platform-admin UI stub at GET /api/v1/audit.
  const { repository: auditRepository, persistence: auditPersistence } = createAuditRepository();
  app.log.info({ persistence: auditPersistence }, 'audit repository ready');
  await app.register(auditPlugin, {
    repository: auditRepository,
    prefix: '/api/v1/audit-logs',
  });

  // 8d'. G-913 — enforce per-tenant retention at runtime. Opt out with
  // AUDIT_RETENTION_SCHEDULER=0 (tests / one-off tooling); interval override in ms.
  if (process.env.AUDIT_RETENTION_SCHEDULER !== '0' && process.env.NODE_ENV !== 'test') {
    const intervalMs =
      Number(process.env.AUDIT_RETENTION_INTERVAL_MS) || DEFAULT_RETENTION_INTERVAL_MS;
    const retentionScheduler = createRetentionScheduler({
      service: app.auditService,
      intervalMs,
      logger: app.log,
    });
    retentionScheduler.start();
    app.addHook('onClose', async () => {
      retentionScheduler.stop();
    });
  }

  // 8d-key. PRC-M200 — install the audit-chain HMAC signing key BEFORE the drain
  // (and before any synchronous same-txn audited mutation can run). In a deployed
  // environment resolveAuditChainKey fails closed on a missing / dev / placeholder
  // / short key, so the gateway refuses to boot rather than signing the keyed
  // chain with an unsafe key (checked once at boot — no request-time 503). Not
  // deployed: the fixed dev key (key_id "dev") is used, which a deployed verifier
  // rejects.
  configureAuditChainKey(
    resolveAuditChainKey(process.env.NODE_ENV, process.env.AUDIT_CHAIN_HMAC_KEY),
  );

  // 8d''. PRC-M200 / DR4-4 — seal system-origin audit events (demo seed, jobs,
  // async side-effects enqueued into audit_ingest_queue) into the keyed HMAC
  // chain. Runs once at boot and then on an unref'd interval, single-flight per
  // replica. Opt out with AUDIT_INGEST_DRAIN=0; interval via
  // AUDIT_INGEST_DRAIN_INTERVAL_MS. Skipped under NODE_ENV=test (tests drive
  // the drain's runOnce directly against a throwaway Postgres).
  if (process.env.AUDIT_INGEST_DRAIN !== '0' && process.env.NODE_ENV !== 'test') {
    const ingestDrain = createGatewayAuditIngestDrain({
      logger: app.log,
      intervalMs: Number(process.env.AUDIT_INGEST_DRAIN_INTERVAL_MS) || undefined,
    });
    if (ingestDrain) {
      // Seal anything already queued before accepting traffic, then schedule.
      await ingestDrain.runOnce().catch((error) => {
        app.log.error(
          { error: error instanceof Error ? error.message : String(error) },
          'audit ingest drain boot run failed',
        );
      });
      ingestDrain.start();
      app.addHook('onClose', async () => {
        ingestDrain.stop();
      });
    }
  }

  // 8e. Mount billing + tenant lifecycle (G-106). Tenant routes use a non-clashing
  // prefix because platform-admin UI owns `/api/v1/tenants`.
  await app.register(billingPlugin, {
    repository: createBillingRepository(),
    prefix: '/api/v1/billing',
  });
  await app.register(tenantLifecyclePlugin, {
    repository: getTenantRepository(),
    prefix: '/api/v1/tenant-lifecycle',
    // PRC-H097: do NOT register branding here. tenantLifecyclePlugin is fastify-plugin-wrapped,
    // so the branding routes mounted at their default '/tenant/branding' land at the server root
    // — outside the gateway's '/api/v1' RBAC hook — letting any authenticated user publish/roll
    // back. Branding is already served (with a tenant resolver + branding:* permission check) by
    // tenantAdminPlugin under '/api/v1/tenant/branding'.
    branding: { disabled: true },
    // W1-SEC-06: fail-closed destructive tenant delete under privacy legal hold
    // (shared createPrivacyRepository with /privacy + student delete gate).
    destructiveDeleteGuard: new PrivacyService(sharedPrivacyRepository),
    // PRC-H099: Keycloak admin provisioner when KEYCLOAK_ADMIN_* is configured;
    // otherwise none, so POST /tenant-lifecycle fails closed (422) without writes.
    adminProvisioner: options.tenantAdminProvisioner ?? keycloakAdminProvisionerFromEnv(),
    defaultsSeeder: options.tenantDefaultsSeeder ?? createTenantDefaultsSeederFromEnv(),
  });
  // PRC-H008 / PRC-H098: the suspension gate reads tenant status from the same repository the
  // lifecycle writes, and lifecycle transitions invalidate this process's cache immediately.
  {
    const tenantRepository = getTenantRepository();
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const ownSource: Parameters<typeof configureTenantStatusSource>[0] = async (tenantId) => {
      if (!UUID_RE.test(tenantId)) return null;
      const tenant = await tenantRepository.findTenantById(tenantId);
      return tenant?.status ?? null;
    };
    configureTenantStatusSource(ownSource);
    // PRC-H008: Redis pub/sub so other replicas enforce a transition without waiting for the TTL.
    let statusBus: TenantStatusBus | undefined;
    if (rateLimitRedis) {
      statusBus = await startRedisTenantStatusBus(rateLimitRedis, app.log);
    }
    app.tenantService.onStatusChange(async (tenantId, status) => {
      noteTenantStatusChange(tenantId, status);
      if (suspendBlocksAuth && isBlockingTenantStatus(status)) {
        // PRC-H098: revoke every session issued up to now (refresh included) for this tenant.
        await tenantSessionRevocation.revokeTenantSessions(
          tenantId,
          Math.floor(Date.now() / 1000),
          DEFAULT_TENANT_SESSION_REVOCATION_TTL_SECONDS,
        );
      }
      await statusBus?.publish(tenantId, status);
    });
    app.addHook('onClose', async () => {
      // Only disarm the gate if this app's source is still the one installed.
      if (currentTenantStatusSource() === ownSource) configureTenantStatusSource(null);
      await statusBus?.close().catch(() => undefined);
    });
  }

  // PRC-M501: auth-domain audit (login/logout/refresh/ticket/MFA), which the
  // generic mutation audit below intentionally skips.
  registerAuthAudit(app);
  // D36: platform-operator console reads and write attempts, under the reserved
  // platform audit tenant. Never touches the mutation audit gate below.
  registerPlatformConsoleAudit(app);

  // W1-SEC-10 COMPLETE: prefer same-txn regulated audit (handler marks request).
  // Post-hoc onSend remains for unwired paths; production never degrades.
  //
  // PRC-M014: fail closed *before* the handler. For security-sensitive
  // production mutations that are not same-txn audited, probe (cached) audit
  // availability in preHandler and reject with 503 so nothing is committed.
  const auditGate = new AuditAvailabilityGate(async () => {
    await app.auditService.queryAuditLogs({
      tenantId: '00000000-0000-0000-0000-000000000000',
      page: 1,
      pageSize: 1,
    });
  });
  const auditRetryQueue = new MutationAuditRetryQueue(
    () => app.auditService,
    (input, error) =>
      app.log.error(
        { err: error, entityType: input.entityType, entityId: input.entityId },
        'mutation audit retry exhausted (PRC-M014) — manual reconciliation required',
      ),
  );
  // SEM-2: refused rows are counted on /metrics, and a burst of them re-closes
  // the gate so a systematic row-shape regression fails closed.
  const auditRejectionBreaker = new AuditRejectionBreaker();
  const auditRejectedRows = app.hasDecorator('metrics')
    ? app.metrics.counter({
        name: 'mutation_audit_rejected_rows_total',
        help: 'Post-hoc mutation audit rows refused by the audit store as invalid (not retried)',
        labelNames: ['operation'] as const,
      })
    : undefined;
  app.addHook('preHandler', async (request, reply) => {
    if (!shouldAuditMutation(request.method, request.url)) return;
    const path = request.url.split('?')[0]!;
    if (isAtomicMutationAuditPath(path)) return;
    if (!shouldFailClosedOnMutationAuditFailure({ path })) return;
    const rejecting = auditRejectionBreaker.tripped();
    if (!rejecting && (await auditGate.isAvailable())) return;
    request.log.error(
      { path, method: request.method, reason: rejecting ? 'audit-rows-rejected' : 'audit-down' },
      'audit unavailable; mutation refused before handler',
    );
    reply.header('retry-after', '5');
    return reply.status(503).send(MUTATION_AUDIT_UNAVAILABLE_BODY);
  });

  app.addHook('onSend', async (request, reply, payload) => {
    if (!shouldAuditMutation(request.method, request.url)) return payload;
    // Already committed domain + audit/outbox atomically — do not dual-write.
    if (wasRegulatedMutationAuditCommitted(request)) return payload;
    // PRC-M013: only state-changing outcomes are audited as mutations; a 4xx
    // (validation, 401/403, conflict) changed nothing and is not a CREATE row.
    if (!isAuditableMutationOutcome(reply.statusCode)) return payload;

    const user = request.user;
    if (!user) return payload;

    const path = request.url.split('?')[0]!;
    const operation = operationForMethod(request.method);
    const { beforeValues, afterValues } = buildAuditValues(operation, request);
    const input = {
      // PRT-T09-1 / D36: a platform operator's admitted write (tenant claim `platform`) is
      // audited under the reserved platform audit tenant; `platform` is not a uuid the
      // audit store can hold (UATENV-D38 review G1).
      tenantId: user.tenantId === PLATFORM_TENANT_CLAIM ? PLATFORM_AUDIT_TENANT_ID : user.tenantId,
      entityType: entityTypeForPath(path),
      entityId: resolveAuditEntityId(path, payload),
      operation,
      userId: user.sub,
      userName: user.displayName ?? user.email ?? user.sub,
      ipAddress: request.ip,
      beforeValues,
      afterValues,
      metadata: {
        method: request.method,
        path,
        statusCode: reply.statusCode,
        outcome: 'success',
        requestId: request.id,
      },
    };

    const outcome = await persistMutationAudit({
      auditService: app.auditService,
      path,
      input,
    });

    if (outcome.ok) return payload;

    request.log.error(
      { err: outcome.error, path, method: request.method },
      'mutation audit failed (W1-SEC-10)',
    );

    if (!outcome.failClosed) return payload;

    if (!outcome.retryable) {
      // UATENV-D40: the store refused this row as invalid; it is not down.
      // Retrying cannot succeed and tripping the gate would refuse unrelated
      // writes, so record the loss for reconciliation and keep the gate open.
      request.log.error(
        { err: outcome.error, path, method: request.method, requestId: request.id },
        'mutation audit row rejected (UATENV-D40) — not retried, manual reconciliation required',
      );
      auditRejectedRows?.inc({ operation });
      if (auditRejectionBreaker.record()) {
        request.log.error(
          { path, method: request.method },
          'mutation audit rejections over threshold (SEM-2) — refusing security-sensitive mutations',
        );
      }
      reply.header('x-audit-status', 'rejected');
      reply.header('x-audit-request-id', request.id);
      return payload;
    }

    // PRC-M014: the mutation already committed. Rewriting to 503 would make a
    // client retry and duplicate it, so keep the true status, flag the audit as
    // deferred, retry the row, and trip the gate so the next sensitive write is
    // refused up front.
    auditGate.markUnavailable();
    auditRetryQueue.enqueue(input);
    reply.header('x-audit-status', 'deferred');
    reply.header('x-audit-request-id', request.id);
    return payload;
  });

  // G-702 / G-712 / W1-SEC-02: every /api/v1 request is evaluated against the
  // RBAC registry. Reads still use coarse URL-segment + HTTP-method mapping.
  // Mutating verbs require an inventory-declared exact resource/action guard
  // and fail closed when the inventory has no covering rule.
  app.addHook('onRequest', async (request, reply) => {
    const method = request.method.toUpperCase();
    if (method === 'OPTIONS') return;

    const url = request.url.split('?')[0]!;
    if (!url.startsWith('/api/v1/')) return;
    if (isPublicRegistrationPath(url)) return;
    if (url.startsWith('/api/v1/auth/') || url === '/api/v1/auth') return;
    // Signed document download authenticates with its own HMAC token.
    if (url === '/api/v1/scholarships/document-downloads') return;
    // PR A T1.7: the Razorpay webhook authenticates with its HMAC signature.
    if (url === RAZORPAY_WEBHOOK_PATH) return;

    const user = request.user;
    if (!user) {
      return reply.status(401).send({
        code: 'UNAUTHORIZED',
        message: 'Authentication required',
        statusCode: 401,
      });
    }

    // DR4-1 / PRC-M027 / PRC-L298: credential principals are authorised here, before every
    // early return below (unguarded mutations, gateway utilities, self-service
    // reads, portal writes, platform-area grants): only their fixed allow-list.
    const credential = credentialKindOf(user);
    if (credential) {
      const decision = authorizeCredentialPrincipal({
        principal: user as unknown as { credential: typeof credential; scopes?: string[] },
        method,
        path: url,
        apiKeyScopeTable,
      });
      if (!decision.ok) {
        return reply.status(403).send({
          code: 'FORBIDDEN',
          message: decision.message,
          statusCode: 403,
        });
      }
      return;
    }

    const roles = user.roles ?? [];
    const isPlatformAdmin = roles.some((r) => {
      const id = typeof r === 'string' ? r : r.roleId;
      return PLATFORM_ADMIN_ROLE_IDS.has(id);
    });

    let resource: string | undefined;
    let action = actionForMethod(method);

    if (MUTATING_HTTP_METHODS.has(method)) {
      const gate = evaluateExactMutatingAuthzGate({
        method,
        url,
        isPlatformAdmin,
      });
      if (!gate.ok) {
        return reply.status(403).send({
          code: 'FORBIDDEN',
          message: gate.message,
          statusCode: 403,
        });
      }
      if (!gate.guard) return;
      resource = gate.guard.resource;
      action = gate.guard.action;
    } else {
      // PRC-L280: a READ of the tenant audit-log API resolves to the dedicated
      // `audit-read` resource (held by the tenant admin + platform admins),
      // not the platform-admin-only `platform` resource, so a tenant admin can
      // read its own audit trail. The audit route handler + RLS bind every row
      // to the caller's tenant; audit WRITES keep the `platform` guard via the
      // mutating-route overrides, so this does not widen audit writes.
      if (isAuditLogsReadPath(method, url)) {
        resource = AUDIT_READ_RESOURCE;
      } else {
        resource = resourceForApiPath(url);
        if (!resource) return;
      }
    }

    // Platform control plane: platform_admin / super-admin role only (G-104/G-702).
    if (resource === 'platform') {
      if (isPlatformAdmin) return;
      // PRC-H001: a narrower platform role (billing/security/ops_support/engineering)
      // may reach the platform-admin console routes it is permitted for; the
      // platform-admin-ui plugin re-checks the exact area (single source of truth).
      if (url.startsWith('/api/v1/')) {
        const consolePath = url.slice('/api/v1'.length);
        const area = areaForPlatformRoute(method, consolePath);
        if (area && hasAreaAccess(roles, area)) return;
      }
      return reply.status(403).send({
        code: 'FORBIDDEN',
        message: 'Platform administrator role required',
        statusCode: 403,
      });
    }

    if (resource === UNMAPPED_API_RESOURCE) {
      if (isPlatformAdmin) return;
      return reply.status(403).send({
        code: 'FORBIDDEN',
        message: 'No RBAC resource is mapped for this path (default-deny)',
        statusCode: 403,
      });
    }

    // Self-service resources every authenticated principal may read (own scope
    // is enforced inside the domain plugin).
    if (action === 'read' && SELF_SERVICE_READ_RESOURCES.has(resource)) return;
    // AIT-T01-010: self-service writes (own notification preferences, devices,
    // read marks); the package binds each write to the JWT subject.
    if (SELF_SERVICE_WRITE_RESOURCES.has(resource)) return;
    const authUser = {
      userId: user.sub,
      tenantId: user.tenantId,
      email: user.email,
      displayName: user.displayName,
      roles: user.roles,
      areas: user.areas,
      institutions: user.institutions,
    };

    const scopedResolver = asTenantScopedResolver(areaResolver);
    if (scopedResolver && authUser.tenantId) {
      await scopedResolver.ensureTenantLoaded(authUser.tenantId);
    }

    // PRC-H101: merge the tenant's custom roles for role ids the base registry
    // does not define, so console-defined roles grant/deny at the gateway.
    const callerRoleIds = roles.map((r) => (typeof r === 'string' ? r : r.roleId));
    const effectiveRegistry = await customRoleProvider.registryForRequest(
      rbacRegistry,
      authUser.tenantId,
      callerRoleIds,
    );

    const result = await evaluatePermission(
      authUser,
      resource,
      action,
      effectiveRegistry,
      areaResolver,
    );

    if (!result.granted) {
      return reply.status(403).send({
        code: 'FORBIDDEN',
        message: result.reason,
        statusCode: 403,
      });
    }
  });

  // 9. Register in-process domain plugins (monolith mode). These serve their
  // routes directly (Prisma-backed, RLS-safe) rather than being proxied.
  // PRC-M600: committed-mutation events for in-process subscribers (notification rules).
  const mutationEvents = new MutationEventBus();
  registerMutationEventHook(app, mutationEvents);
  // X2 (D-UFG-04): attendance -> notification absence alerts (in-process, off the write path).
  // F1: the one-SMS-per-student-per-day markers are shared through Redis when available.
  const absenceAlertRedis = rateLimitRedis;
  const absenceAlerts = new AbsenceAlertBus(
    absenceAlertRedis
      ? {
          sentMarkers: new RedisAbsenceAlertSentMarkers({
            set: (key, value, px, ttlMs, nx) => absenceAlertRedis.set(key, value, px, ttlMs, nx),
            del: (...keys) => absenceAlertRedis.del(...keys),
          }),
        }
      : {},
  );
  const inProcessPrefixes = await registerDomainPlugins(app, config, '/api/v1', {
    publicTenantResolver,
    mutationEvents,
    absenceAlerts,
  });

  // 10. Register service router for the remaining domains (proxies to
  // standalone services via SERVICE_ROUTES). In-process prefixes are excluded
  // so they don't conflict with the handlers registered above.
  // Parked prefixes are also excluded so SERVICE_ROUTES cannot silently
  // remount a package whose durable adapter and production evidence are absent.
  const proxyExcludedPrefixes = [
    ...new Set([...inProcessPrefixes, ...PARKED_GATEWAY_PREFIXES, ...(keycloak ? ['/auth'] : [])]),
  ];

  await app.register(providersPlugin, {
    prefix: '/api/v1',
    // PRC-L206: no sandbox (alg:none) IdP mint route in production unless ALLOW_SANDBOX_IDP=1.
    sandboxIdp: sandboxIdpEnabled(process.env, config.env),
  });
  await app.register(serviceRouterPlugin, {
    services: config.services,
    versionPrefix: '/api/v1',
    excludePrefixes: proxyExcludedPrefixes,
  });

  return app;
}

import type { JwtPayload } from '@proctira/auth';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import fp from 'fastify-plugin';

import {
  assertAccessTokenNotRevoked,
  createAccessTokenRevocationStore,
  type AccessTokenRevocationStore,
} from '../access-token-revocation.js';
import {
  resolveActiveInstitutionIds,
  type AssignmentQueryable,
} from '../institution-assignments.js';

import {
  KeycloakIdentityError,
  createSessionIdentityCache,
  identityInputFromClaims,
  linkKeycloakIdentityForSession,
  type KeycloakIdentityStore,
  type SessionIdentityCache,
} from './identity.js';
import {
  KeycloakJwksClient,
  KeycloakTokenError,
  decodeJwt,
  type KeycloakAuthConfig,
  verifyKeycloakAccessToken,
} from './verify.js';

export interface KeycloakAuthPluginOptions {
  config: KeycloakAuthConfig;
  excludePaths?: string[];
  identityStore?: KeycloakIdentityStore;
  /**
   * Access-token jti/sid denylist (W1-SEC-09).
   * Defaults via {@link createAccessTokenRevocationStore}: production requires
   * a shared store (fails closed without Redis / emergency allow).
   * Decorated on the Fastify instance so Keycloak `/logout` can revoke before
   * IdP end-session redirect (same store as authenticate checks).
   */
  revocationStore?: AccessTokenRevocationStore;
  /**
   * Database handle used to resolve the principal's `institutions[]` claim from
   * staff assignments active at request time (G-805 institution scope).
   *
   * Omit it and `institutions` stays empty, which is fail-closed: a principal with
   * no resolved institutions is school-bound to nothing rather than unscoped. See
   * `../institution-assignments.ts` for why this is resolved per request instead of
   * being carried in the token.
   */
  assignmentDb?: AssignmentQueryable;
  /**
   * PRC-L283: per-session linked-identity cache (default: 5 min TTL, bounded). Pass a cache with
   * `ttlMs: 0` semantics via {@link createSessionIdentityCache} to disable.
   */
  identityCache?: SessionIdentityCache;
}

function isExcludedPath(path: string, excludePaths: string[]): boolean {
  for (const excluded of excludePaths) {
    if (excluded.endsWith('/*')) {
      const prefix = excluded.slice(0, -2);
      if (path.startsWith(prefix)) return true;
    } else if (path === excluded) {
      return true;
    }
  }
  return false;
}

function readBearer(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) return undefined;
  return header.slice('Bearer '.length).trim() || undefined;
}

export const keycloakAuthPlugin = fp(
  async function keycloakAuthPluginImpl(
    fastify: FastifyInstance,
    options: KeycloakAuthPluginOptions,
  ) {
    const jwks = new KeycloakJwksClient(options.config.jwksUri);
    const revocationStore = options.revocationStore ?? createAccessTokenRevocationStore();
    const identityCache = options.identityCache ?? createSessionIdentityCache();

    // Fastify 5 decorateRequest requires a concrete default (GetterSetter).
    // Handlers overwrite `request.user` after JWT verification.
    fastify.decorateRequest('user', null as unknown as JwtPayload);

    if (!fastify.hasDecorator('accessTokenRevocationStore')) {
      fastify.decorate('accessTokenRevocationStore', revocationStore);
    }

    fastify.decorate(
      'authenticate',
      async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
        const token = readBearer(request);
        if (!token) {
          return reply.status(401).send({
            code: 'UNAUTHORIZED',
            message: 'Missing Keycloak access token',
            statusCode: 401,
          });
        }
        try {
          const payload = await hydrateKeycloakUser(token, options, jwks, request, identityCache);
          const revocation = await assertAccessTokenNotRevoked(
            { jti: payload.jti, sessionId: payload.sessionId },
            { store: revocationStore },
          );
          if (!revocation.ok) {
            // AIT-T08-003: store outage → 503 (retryable), same as jwtVerify below.
            if (revocation.reason === 'store_unavailable') {
              return reply.status(503).send({
                code: 'IDENTITY_UNAVAILABLE',
                message: 'Access token revocation check unavailable',
                statusCode: 503,
              });
            }
            return reply.status(401).send({
              code: 'TOKEN_REVOKED',
              message: 'Access token has been revoked',
              statusCode: 401,
              reason: revocation.reason,
            });
          }
          (request as FastifyRequest & { user: JwtPayload }).user = payload;
        } catch (error) {
          if (error instanceof KeycloakIdentityUnavailableError) {
            return reply.status(503).send({
              code: 'IDENTITY_UNAVAILABLE',
              message: error.message,
              statusCode: 503,
            });
          }
          const message =
            error instanceof KeycloakTokenError ? error.message : 'Invalid Keycloak token';
          return reply.status(401).send({
            code: 'UNAUTHORIZED',
            message,
            statusCode: 401,
          });
        }
      },
    );

    fastify.decorateRequest(
      'jwtVerify',
      async function jwtVerify(this: FastifyRequest): Promise<JwtPayload> {
        const token = readBearer(this);
        if (!token) throw new KeycloakTokenError('Missing Keycloak access token');
        const payload = await hydrateKeycloakUser(token, options, jwks, this, identityCache);
        const revocation = await assertAccessTokenNotRevoked(
          { jti: payload.jti, sessionId: payload.sessionId },
          { store: revocationStore },
        );
        if (!revocation.ok) {
          // AIT-T08-003: a revocation-store outage is a dependency failure (503,
          // retryable), not a dead token. Still fail-closed: no principal is set.
          if (revocation.reason === 'store_unavailable') {
            throw new KeycloakIdentityUnavailableError('Access token revocation check unavailable');
          }
          throw new KeycloakTokenError('Access token has been revoked');
        }
        (this as FastifyRequest & { user: JwtPayload }).user = payload;
        return payload;
      },
    );
  },
  {
    // Same capability name as `authPlugin` on purpose. These two are alternative
    // implementations of one contract — authenticate the request and decorate
    // `request.user` — and exactly one of them is registered (`app.ts` branches on
    // whether KEYCLOAK_* is configured). A Fastify plugin name denotes the capability a
    // dependent can rely on, so naming them differently made `rbacPlugin`'s
    // `dependencies: ['@proctira/backend-auth']` unsatisfiable in Keycloak mode and the
    // gateway refused to boot with
    //
    //   FST_ERR_PLUGIN_DEPENDENCY_NOT_REGISTERED: The dependency
    //   '@proctira/backend-auth' of plugin '@proctira/rbac' is not registered
    //
    // which meant the gateway only started in its documented *fallback* mode. Keycloak is
    // the platform IdP (ADR-001). `keycloak-boot.test.ts` in the gateway pins both modes,
    // discriminating them by the OIDC callback route and by `app.jwt`, which only
    // `authPlugin` creates.
    //
    // The shared name promises a *narrow* contract: authenticate the request and decorate
    // `request.user`. It is not full parity — `authPlugin` also registers @fastify/jwt
    // (`app.jwt`, `reply.jwtSign`) and decorates `authenticateLogout`, neither of which
    // exists here, and this plugin accepts an `excludePaths` option its `authenticate`
    // never reads (the gateway does its own exclusion in a global onRequest hook). Nothing
    // depends on those today, but a future dependent declaring
    // `dependencies: ['@proctira/backend-auth']` would typecheck and boot and then find
    // them undefined in Keycloak mode. Closing that delta is tracked separately.
    name: '@proctira/backend-auth',
    fastify: '5.x',
  },
);

/** Identity store failure while projecting a verified token (HTTP 503). */
export class KeycloakIdentityUnavailableError extends Error {
  readonly statusCode = 503;
  constructor(message = 'Identity service temporarily unavailable') {
    super(message);
    this.name = 'KeycloakIdentityUnavailableError';
  }
}

async function hydrateKeycloakUser(
  token: string,
  options: KeycloakAuthPluginOptions,
  jwks: KeycloakJwksClient,
  request: FastifyRequest,
  identityCache?: SessionIdentityCache,
): Promise<JwtPayload> {
  const payload = await verifyKeycloakAccessToken(token, options.config, jwks);
  if (options.identityStore) {
    try {
      const claims = decodeJwt(token).payload;
      // PRC-L283: the verified token's session id keys the linked-identity cache, so steady-state
      // requests skip the identity store; only a miss (first request of a session) reads it.
      const linked = await linkKeycloakIdentityForSession(
        identityInputFromClaims(claims, options.config.realm),
        options.identityStore,
        identityCache,
        typeof claims.sid === 'string' && claims.sid.length > 0 ? claims.sid : undefined,
      );
      // PRC-M538: the verified flag is about the token's email claim; it carries over
      // only when the linked identity uses that same address.
      payload.emailVerified =
        payload.emailVerified === true &&
        linked.email.trim().toLowerCase() === payload.email.trim().toLowerCase();
      payload.sub = linked.userId;
      payload.tenantId = linked.tenantId;
      payload.email = linked.email;
      payload.displayName = linked.displayName;
      payload.areas = linked.tenantId ? [{ areaId: 'ROOT', level: 0 }] : [];
    } catch (error) {
      // PRC-L283: fail closed. A mapping rejection (unverified email, no tenant)
      // is a 401; an unavailable identity store is a 503. Never continue with a
      // degraded, claim-derived principal.
      if (error instanceof KeycloakIdentityError) {
        throw new KeycloakTokenError(error.message);
      }
      request.log.error({ err: error }, 'Keycloak identity store unavailable; refusing request');
      throw new KeycloakIdentityUnavailableError();
    }
  }
  // G-805: resolve the institutions this principal may act for from staff
  // assignments active right now. Runs after identity linking because it needs the
  // resolved local userId and tenantId, not the raw Keycloak subject.
  //
  // A failure here leaves `institutions` empty rather than throwing. That is
  // fail-closed: `decideInstitutionScope` treats a principal with no institutions as
  // school-bound to nothing, so a database blip denies access instead of widening it.
  if (options.assignmentDb && payload.tenantId && payload.sub) {
    try {
      payload.institutions = await resolveActiveInstitutionIds(options.assignmentDb, {
        tenantId: payload.tenantId,
        userId: payload.sub,
      });
    } catch (error) {
      request.log.warn(
        { err: error, tenantId: payload.tenantId },
        'Failed to resolve institution assignments; principal left with no institution scope',
      );
    }
  }

  if (payload.tenantId) {
    (request as FastifyRequest & { tenantId?: string }).tenantId = payload.tenantId;
  }
  return payload;
}

export { isExcludedPath };

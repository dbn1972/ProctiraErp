/**
 * Postgres Keycloak identity store (G-704) on `control_plane_documents`.
 *
 * Records the tenant membership projected from Keycloak logins so linked
 * identities survive restarts. Tenant resolution is claim-driven when the
 * tenant is unknown (matching the in-memory store) unless `strictTenants` is
 * set, in which case unknown tenant ids/slugs are rejected.
 */
import { randomUUID } from 'node:crypto';

import {
  assertInMemoryFallbackAllowed,
  DocumentOwnershipConflictError,
  getSharedPgPool,
  PgDocumentCollection,
  type PgPoolWithConnect,
  type PgQueryable,
} from '@proctira/database';

import {
  InMemoryKeycloakIdentityStore,
  KeycloakIdentityError,
  type KeycloakIdentityStore,
} from './identity.js';

interface IdentityDoc {
  id: string;
  userId: string;
  tenantId: string;
  externalId: string;
  email: string;
  realm: string;
  lastUsedAt: Date;
}

interface UserDoc {
  id: string;
  tenantId: string;
  email: string;
  displayName: string;
  firstName: string;
  lastName: string;
  countryCode: string;
}

interface TenantDoc {
  id: string;
  slug?: string;
}

/**
 * UATENV-D23: the reserved tenant claim of platform operators (the admin console accepts only
 * this tenant, apps/admin-console verified-token.ts). It is not a tenant uuid, and
 * `control_plane_documents.tenant_id` is a uuid column, so platform operators' user and identity
 * documents are platform-owned rows (`tenant_id` NULL) instead of tenant-owned ones. Binding
 * `platform` as a tenant failed with `invalid input syntax for type uuid`, a 503 at sign-in.
 */
export const PLATFORM_OPERATOR_TENANT_ID = 'platform';

/** Document owner for a projected tenant id: NULL (platform-owned) for platform operators. */
function documentOwner(tenantId: string): string | null {
  return tenantId === PLATFORM_OPERATOR_TENANT_ID ? null : tenantId;
}

/**
 * PRT-T09-10: a token whose `tenant_id` has no `tenants` row (the document's tenant FK
 * fails) or names the reserved platform audit tenant (its restrictive RLS guard refuses the
 * row, reported as an ownership conflict) is a rejected mapping: 401
 * `IDENTITY_LINK_REJECTED`. It used to surface as a store outage (503 `IDENTITY_UNAVAILABLE`).
 */
async function refuseUnknownTenant<T>(tenantId: string, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    const pgError = error as { code?: unknown; constraint?: unknown } | null;
    const missingTenant =
      pgError?.code === '23503' && pgError.constraint === 'control_plane_documents_tenant_fk';
    if (missingTenant || error instanceof DocumentOwnershipConflictError) {
      throw new KeycloakIdentityError(`Unknown tenant_id in Keycloak token: ${tenantId}`);
    }
    throw error;
  }
}

export interface PgKeycloakIdentityStoreOptions {
  /** Reject unknown tenant ids / slugs instead of trusting the claim. */
  strictTenants?: boolean;
}

export class PgKeycloakIdentityStore implements KeycloakIdentityStore {
  private readonly identities: PgDocumentCollection<IdentityDoc>;
  private readonly users: PgDocumentCollection<UserDoc>;
  private readonly tenants: PgDocumentCollection<TenantDoc>;

  constructor(
    pool: PgPoolWithConnect | PgQueryable,
    private readonly options: PgKeycloakIdentityStoreOptions = {},
  ) {
    this.identities = new PgDocumentCollection<IdentityDoc>(pool, 'auth.keycloak_identities');
    this.users = new PgDocumentCollection<UserDoc>(pool, 'auth.keycloak_users');
    this.tenants = new PgDocumentCollection<TenantDoc>(pool, 'auth.keycloak_tenants');
  }

  async seedTenant(tenant: TenantDoc): Promise<void> {
    await this.tenants.put(tenant.id, tenant, null);
  }

  /**
   * Deliberately unscoped, and it cannot be otherwise.
   *
   * This resolves a Keycloak subject to the tenant that owns it, so the tenant id
   * is the *result* of the call, not an input -- it runs before any tenant context
   * exists. The safety property here is that `externalId` is a Keycloak `sub`,
   * which is opaque and unguessable; it is not RLS, and it is not a tenant
   * predicate. Adding one would break authentication.
   *
   * Recorded rather than fixed so it is not mistaken for an oversight when the
   * scope parameter becomes mandatory.
   */
  async findIdentity(externalId: string) {
    const row = await this.identities.get(externalId, { platformAdmin: true });
    return row
      ? { id: row.id, userId: row.userId, tenantId: row.tenantId, email: row.email }
      : null;
  }

  async touchIdentity(id: string): Promise<void> {
    const row = await this.identities.first({ id } as Partial<IdentityDoc>, null);
    if (!row) return;
    await this.identities.put(
      row.externalId,
      { ...row, lastUsedAt: new Date() },
      documentOwner(row.tenantId),
    );
  }

  async findUserByEmail(email: string, tenantId: string) {
    // PRC-H042: never search across tenants by email.
    if (!tenantId) return null;
    const normalized = email.trim().toLowerCase();
    // The key is already tenant-prefixed, so this was scoped in practice --
    // but only by string convention, enforced nowhere. Passing the scope makes
    // it a real SQL predicate, so a malformed or spoofed key cannot reach
    // another tenant's row. Verified the invariant holds in existing data: every
    // auth.keycloak_users id begins with its own tenant_id.
    // UATENV-D23: platform operators' users are platform-owned rows (tenant_id IS NULL).
    const owner = documentOwner(tenantId);
    const user = await this.users.get(
      `${tenantId}:${normalized}`,
      owner ? { tenantId: owner } : { platform: true },
    );
    return user ? this.publicUser(user) : null;
  }

  /**
   * PR A T1.8: tenant user by local user id, with a SQL tenant predicate. Platform
   * operators (platform-owned rows) are never returned: there is no tenant to scope
   * them to, and notifications never address them.
   */
  async findUserById(userId: string, tenantId: string) {
    if (!tenantId || !userId) return null;
    const owner = documentOwner(tenantId);
    if (!owner) return null;
    const user = await this.users.first({ id: userId } as Partial<UserDoc>, owner);
    return user && user.tenantId === tenantId ? this.publicUser(user) : null;
  }

  async findTenantById(id: string): Promise<{ id: string } | null> {
    // auth.keycloak_tenants is platform-owned: every row has a NULL tenant_id
    // (verified on the evaluation database -- 6 rows, 0 with a tenant_id). Scoping
    // to `platform` adds the predicate this lookup should always have had, so a
    // tenant-owned row can never be returned here even though `(collection, id)`
    // is otherwise a global key. See SEC_CONTROL_PLANE_DOCUMENT_ISOLATION.md.
    const seeded = await this.tenants.get(id, { platform: true });
    if (seeded) return { id: seeded.id };
    return this.options.strictTenants ? null : { id };
  }

  async findTenantBySlug(slug: string): Promise<{ id: string } | null> {
    const seeded = await this.tenants.first({ slug } as Partial<TenantDoc>, null);
    if (seeded) return { id: seeded.id };
    return this.options.strictTenants ? null : { id: `slug:${slug}` };
  }

  async createUser(input: {
    tenantId: string;
    email: string;
    displayName: string;
    firstName: string;
    lastName: string;
    countryCode: string;
  }) {
    const user: UserDoc = {
      id: randomUUID(),
      tenantId: input.tenantId,
      email: input.email.trim().toLowerCase(),
      displayName: input.displayName,
      firstName: input.firstName,
      lastName: input.lastName,
      countryCode: input.countryCode,
    };
    // PRC-L283: concurrent first logins converge on one user row.
    const winner = await refuseUnknownTenant(user.tenantId, () =>
      this.users.insertIfAbsent(
        `${user.tenantId}:${user.email}`,
        user,
        documentOwner(user.tenantId),
      ),
    );
    return this.publicUser(winner);
  }

  async createIdentity(input: {
    userId: string;
    tenantId: string;
    externalId: string;
    email: string;
    realm: string;
  }): Promise<void> {
    const doc: IdentityDoc = {
      id: randomUUID(),
      userId: input.userId,
      tenantId: input.tenantId,
      externalId: input.externalId,
      email: input.email.trim().toLowerCase(),
      realm: input.realm,
      lastUsedAt: new Date(),
    };
    // PRC-L283: first writer wins; a racing login cannot repoint the subject.
    await refuseUnknownTenant(input.tenantId, () =>
      this.identities.insertIfAbsent(input.externalId, doc, documentOwner(input.tenantId)),
    );
  }

  private publicUser(user: UserDoc) {
    return {
      id: user.id,
      tenantId: user.tenantId,
      email: user.email,
      displayName: user.displayName,
      countryCode: user.countryCode,
    };
  }
}

/** Postgres when DATABASE_URL is set, else in-memory (refused in production). */
export function createKeycloakIdentityStore(
  options: PgKeycloakIdentityStoreOptions & { databaseUrl?: string } = {},
): KeycloakIdentityStore {
  const pool = getSharedPgPool(options.databaseUrl);
  if (pool) return new PgKeycloakIdentityStore(pool, options);
  assertInMemoryFallbackAllowed('auth-keycloak-identity');
  return new InMemoryKeycloakIdentityStore();
}

/**
 * Postgres tenant-lifecycle repository (G-704) on `control_plane_documents`
 * (db/sql/022_control_plane_schema.sql) via PgDocumentCollection.
 *
 * Tenant rows and domains are platform-scoped documents (the control plane
 * owns them); usage, theme versions and branding drafts carry the tenant id
 * so RLS applies. Filtering/sorting mirrors InMemoryTenantRepository so the
 * service layer is unchanged.
 */
import { ConflictError, type PaginationOptions, type PaginatedResult } from '@proctira/common';
import {
  canonicalizeDocumentTenantId,
  PgDocumentCollection,
  reviveDates,
  withPgTenant,
  withPlatformScope,
  type PgPoolWithConnect,
  type PgQueryable,
} from '@proctira/database';
import { createLogger } from '@proctira/logging';
import { v4 as uuidv4 } from 'uuid';

import { DOMAIN_RECHECK_LOCK_KEY, domainHostLockKey } from './custom-domain-verification.js';
import type {
  DomainEntity,
  TenantBrandingDraftEntity,
  TenantEntity,
  TenantFilter,
  TenantRepository,
  TenantThemeVersionEntity,
  TenantUsageEntity,
} from './tenant-repository.js';

/** Shape of the `tenants` table columns the fallback reads. */
interface TenantTableRow {
  id: string;
  name: string;
  slug: string;
  status: string;
  config: unknown;
  legal_hold: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

/** `timestamp without time zone` comes back as a string from some drivers. */
function asDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(String(value));
}

/**
 * Tenant ids reach this repository from JWT claims and URL params. `tenants.id` is
 * `uuid`, so a malformed value raises 22P02 (a 500) instead of simply not matching.
 * Every statement that interpolates an id into a `::uuid` cast checks this first.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Column default of `tenants.timezone` (db/sql/065). */
const COLUMN_DEFAULT_TIMEZONE = 'UTC';

/**
 * AIT-T06-001: the IANA zone a new `tenants` row stores — the configured
 * `locale.timezone` (or a flat `timezone`) when the runtime accepts it, otherwise
 * the column default. Without this the row took DEFAULT 'UTC' while the config
 * named the school's zone. Same candidate rule as `@proctira/tenant`
 * `resolveTenantTimezoneDetailed`, which this package does not depend on.
 */
function configuredTimezone(config: unknown): string {
  const record =
    config && typeof config === 'object' ? (config as Record<string, unknown>) : undefined;
  const locale = record?.['locale'];
  const candidates = [
    record?.['timezone'],
    locale && typeof locale === 'object' ? (locale as Record<string, unknown>)['timezone'] : null,
  ];
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    try {
      Intl.DateTimeFormat(undefined, { timeZone: raw.trim() });
      return raw.trim();
    } catch {
      // not an IANA zone; try the next candidate
    }
  }
  return COLUMN_DEFAULT_TIMEZONE;
}

/**
 * The lifecycle states a `tenants.status` value is allowed to be.
 *
 * `@proctira/tenant` exports an `isValidUuid`/status helper set, but this package does
 * not depend on it and adding that edge for a regex and a tuple is not worth a new
 * cycle risk. The assertion below keeps this list from drifting from the union
 * instead: it stops compiling if a state is added to `TenantEntity['status']` and not
 * here.
 */
const TENANT_STATUSES = [
  'provisioning',
  'active',
  'suspended',
  'decommissioned',
] as const satisfies readonly TenantEntity['status'][];

type StatusesAreExhaustive =
  Exclude<TenantEntity['status'], (typeof TENANT_STATUSES)[number]> extends never ? true : never;
const _statusesAreExhaustive: StatusesAreExhaustive = true;
void _statusesAreExhaustive;

const logger = createLogger({ name: 'tenant-repository' });

export class PgTenantRepository implements TenantRepository {
  private readonly tenants: PgDocumentCollection<TenantEntity>;
  private readonly domains: PgDocumentCollection<DomainEntity>;
  private readonly usage: PgDocumentCollection<TenantUsageEntity>;
  private readonly themeVersions: PgDocumentCollection<TenantThemeVersionEntity>;
  private readonly brandingDrafts: PgDocumentCollection<TenantBrandingDraftEntity>;

  /** Retained for the `tenants`-table fallback in {@link findTenantById}. */
  private readonly pool: PgPoolWithConnect | PgQueryable;

  /**
   * Tenant ids already reported as fallback resolutions, so the signal is emitted once
   * per tenant per process rather than on every page load.
   */
  private readonly loggedFallbackTenants = new Set<string>();

  constructor(pool: PgPoolWithConnect | PgQueryable) {
    this.pool = pool;
    this.tenants = new PgDocumentCollection<TenantEntity>(pool, 'tenant.tenants');
    this.domains = new PgDocumentCollection<DomainEntity>(pool, 'tenant.domains');
    this.usage = new PgDocumentCollection<TenantUsageEntity>(pool, 'tenant.usage');
    this.themeVersions = new PgDocumentCollection<TenantThemeVersionEntity>(
      pool,
      'tenant.theme_versions',
    );
    this.brandingDrafts = new PgDocumentCollection<TenantBrandingDraftEntity>(
      pool,
      'tenant.branding_drafts',
    );
  }

  // ─── Tenant CRUD ─────────────────────────────────────────────────────────

  async createTenant(data: Omit<TenantEntity, 'createdAt' | 'updatedAt'>): Promise<TenantEntity> {
    const now = new Date();
    const entity: TenantEntity = { ...data, createdAt: now, updatedAt: now };
    // PRC-H099: the RLS-bound `tenants` row is what tenant-scoped tables FK to
    // and what RLS binds app.tenant_id against — write it first, under the new
    // tenant's own GUC (021 policy: id = app.tenant_id).
    //
    // The row may already exist: shared provisioning, registration, migrations and
    // seeds create `tenants` rows first and write the document afterwards (the
    // contract db/sql/100's FK encodes). That is not a conflict to fail on, so the
    // insert is idempotent and we remember whether this call created the row — only
    // a row we created may be discarded on rollback.
    let insertedRow = false;
    if (UUID_RE.test(entity.id)) {
      const res = await withPgTenant(this.assertPool(), entity.id, (client) =>
        client.query(
          `INSERT INTO tenants (id, name, slug, config, status, timezone, created_at, updated_at)
           VALUES ($1::uuid, $2, $3, $4::jsonb, $5, $7, $6, $6)
           ON CONFLICT (id) DO NOTHING
           RETURNING id`,
          [
            entity.id,
            entity.name,
            entity.slug,
            JSON.stringify(entity.config ?? {}),
            entity.status,
            now,
            configuredTimezone(entity.config),
          ],
        ),
      );
      insertedRow = res.rows.length > 0;
    }
    let stored: TenantEntity;
    try {
      stored = await this.tenants.put(entity.id, entity, null);
    } catch (err) {
      if (insertedRow) {
        await this.discardProvisioningTenant(entity.id).catch(() => undefined);
      }
      throw err;
    }
    // A pre-existing row now has an authoritative document; keep the columns both
    // stores hold (notably `legal_hold`, db/sql/067) in agreement, as updateTenant does.
    if (!insertedRow) await this.mirrorToTenantRow(stored);
    return stored;
  }

  /** PRC-H099: hard-delete a never-active tenant (row + document) on rollback. */
  async discardProvisioningTenant(id: string): Promise<boolean> {
    const doc = await this.tenants.get(id, { platform: true });
    if (doc && doc.status !== 'provisioning') return false;
    let removedRow = false;
    if (UUID_RE.test(id)) {
      const res = await withPgTenant(this.assertPool(), id, async (client) => {
        // PRT-T09-2: documents seeded for the never-active tenant (tenant.settings,
        // anything a failed seeder left) reference the row through
        // control_plane_documents_tenant_fk, so they go first, in the same
        // transaction, and only while the row is still a provisioning tenant.
        await client.query(
          `DELETE FROM control_plane_documents
            WHERE tenant_id = $1::uuid
              AND EXISTS (SELECT 1 FROM tenants
                           WHERE id = $1::uuid AND status = 'provisioning' AND NOT is_platform)`,
          [id],
        );
        return client.query(
          `DELETE FROM tenants WHERE id = $1::uuid AND status = 'provisioning' AND NOT is_platform RETURNING id`,
          [id],
        );
      });
      removedRow = res.rows.length > 0;
    }
    const removedDoc = doc ? await this.tenants.delete(id, { platform: true }) : false;
    return removedRow || removedDoc;
  }

  /**
   * Update a tenant, materialising a control-plane document for one that so far only
   * existed as a `tenants` row.
   *
   * The table fallback in {@link findTenantById} forced this. A read-only fallback
   * makes every mutator in `TenantService` pass its existence check and then get
   * `null` back from the write — `setLegalHold` returning 500 while not recording the
   * hold. Reading a wider set of tenants than you can write is worse than reading a
   * narrower one.
   *
   * So the first write to a table-only tenant creates its document, seeded from the
   * table row. From then on the document is authoritative for this tenant,
   * `listTenants` and `findTenantBySlug` can see it, and the lifecycle fields the
   * table cannot hold have somewhere to live.
   *
   * ## Why the write also goes back to the table
   *
   * Materialising a document alone would fork the record: the document would win every
   * read and nothing would ever write `tenants.name`, `status`, `config` or
   * `legal_hold` again, so a suspended tenant would keep `tenants.status = 'active'`
   * for good. That matters for one column in particular — `db/sql/067` designates
   * `tenants.legal_hold` as the flag a permanent delete must fail closed on, and a
   * hold recorded only in the control plane is not the flag that file describes.
   *
   * {@link mirrorToTenantRow} therefore writes the four columns the table owns back to
   * the row on every update. The document stays the source of truth for the lifecycle
   * fields the table has no columns for; the table stays correct for the ones it does.
   *
   * Still open, deliberately: `listTenants`, `countTenants` and `findTenantBySlug` are
   * document-only reads, so a tenant that has never been written to is not listable
   * even though it exists as a row. That is the same V2/V7 ownership question and is
   * not closed here — this makes the stores agree where both hold the same field.
   */
  async updateTenant(id: string, data: Partial<TenantEntity>): Promise<TenantEntity | null> {
    const existing =
      (await this.tenants.get(id, { platform: true })) ?? (await this.findTenantInTable(id));
    if (!existing) return null;
    const updated: TenantEntity = {
      id: existing.id,
      name: data.name ?? existing.name,
      slug: existing.slug,
      status: data.status ?? existing.status,
      plan: data.plan !== undefined ? data.plan : existing.plan,
      region: data.region !== undefined ? data.region : existing.region,
      config: data.config ?? existing.config,
      suspendedAt: data.suspendedAt !== undefined ? data.suspendedAt : existing.suspendedAt,
      suspendedReason:
        data.suspendedReason !== undefined ? data.suspendedReason : existing.suspendedReason,
      decommissionedAt:
        data.decommissionedAt !== undefined ? data.decommissionedAt : existing.decommissionedAt,
      dataRetentionUntil:
        data.dataRetentionUntil !== undefined
          ? data.dataRetentionUntil
          : existing.dataRetentionUntil,
      legalHold: data.legalHold !== undefined ? data.legalHold : (existing.legalHold ?? false),
      // PRC-M218: the sandbox flag is immutable once set.
      ...(existing.sandbox ? { sandbox: true } : {}),
      // PRC-L372: carry the decommission export obligation (only when one exists).
      ...((data.dataExport ?? existing.dataExport)
        ? { dataExport: data.dataExport !== undefined ? data.dataExport : existing.dataExport }
        : {}),
      createdAt: existing.createdAt,
      updatedAt: new Date(),
    };
    const stored = await this.tenants.put(id, updated, null);
    await this.mirrorToTenantRow(stored);
    return stored;
  }

  /**
   * Write the four columns the `tenants` table owns back to its row.
   *
   * Only `name`, `status`, `config` and `legal_hold` — those are the fields both
   * stores hold, so those are the ones that can disagree. `slug` is never changed by
   * `updateTenant`, and the six lifecycle fields have no columns here.
   *
   * A no-op when the row does not exist (a document predating PRC-H099, when
   * `createTenant` wrote no row), and it deliberately does not touch a soft-deleted row: a
   * permanently deleted tenant must not be un-deleted by a later write.
   */
  private async mirrorToTenantRow(tenant: TenantEntity): Promise<void> {
    if (!UUID_RE.test(tenant.id)) return;
    await withPgTenant(this.assertPool(), tenant.id, (client) =>
      client.query(
        `UPDATE tenants
            SET name = $2, status = $3, config = $4::jsonb, legal_hold = $5,
                updated_at = $6
          WHERE id = $1::uuid AND deleted_at IS NULL AND NOT is_platform`,
        [
          tenant.id,
          tenant.name,
          tenant.status,
          JSON.stringify(tenant.config ?? {}),
          tenant.legalHold ?? false,
          tenant.updatedAt,
        ],
      ),
    );
  }

  /**
   * Find a tenant, falling back to the `tenants` table when the control plane has
   * no document for it.
   *
   * ## Why a fallback is needed
   *
   * Tenant identity lives in two places and nothing reconciles them:
   *
   *   • `control_plane_documents` collection `tenant.tenants` — written only by
   *     `createTenant` here, i.e. only by the tenant-lifecycle service
   *   • the `tenants` **table** — what migrations, seeds and registration create,
   *     and what 20+ domain tables carry a validated `tenant_id` FK to
   *
   * A tenant created any way other than through this service therefore had no
   * document, so `findTenantById` returned null and every caller 404'd. The
   * user-visible effect was severe and silent: `apps/web`'s root layout fetches
   * `GET /api/v1/tenant/branding` on **every page**, so a real deployment logged
   *
   *   404 "Tenant with id '…' not found"
   *
   * on 159 of 193 pages. Confirmed live: when this was written the evaluation database
   * held 940 rows in `tenants` and 0 documents in collection `tenant.tenants`, so
   * `findTenantById` resolved none of them. (Those counts move as soon as anything is
   * written, since a write materialises a document — treat them as the point-in-time
   * measurement that motivated the fallback, not as a current invariant.)
   *
   * ## What the fallback does and does not do
   *
   * The document remains authoritative when present, so tenant-lifecycle state is
   * never overwritten by a table read. When absent, the row is mapped faithfully:
   * `id`, `name`, `slug`, `status`, `config`, `legalHold`, `createdAt` and
   * `updatedAt` come from real columns. The six lifecycle fields the table does not
   * track — `plan`, `region`, `suspendedAt`, `suspendedReason`, `decommissionedAt`,
   * `dataRetentionUntil` — are returned as `null`, which is the truthful answer
   * ("the control plane holds no lifecycle record for this tenant") rather than an
   * invented default.
   *
   * This does **not** close the underlying split, and is not meant to. Charter
   * findings V2 and V7 cover one identity with two owners; this makes reads coherent
   * so the product stops 404ing on every page, and leaves the ownership decision
   * open. A tenant read through the fallback will show `plan: null` even if a plan
   * exists elsewhere, so do not treat these fields as authoritative for billing.
   */
  async findTenantById(id: string): Promise<TenantEntity | null> {
    const doc = await this.tenants.get(id, { platform: true });
    if (doc) return doc;

    // A programming error — the wrong kind of pool — must not be mistaken for
    // "no such tenant", so it is raised before the containment below.
    this.assertPool();
    try {
      return await this.findTenantInTable(id);
    } catch (error) {
      // Contained on purpose. This is a secondary lookup behind a healthy document
      // store, and it sits on the every-page branding call: a table-specific failure
      // (a policy change, a lock, a privilege revocation) turning a 404 into a 500 on
      // every page is a worse outcome than answering "not found" loudly in the log.
      logger.error(
        { tenantId: id, err: error },
        'tenants-table fallback failed; treating the tenant as unresolved',
      );
      return null;
    }
  }

  /**
   * Read a tenant straight from the `tenants` table.
   *
   * Runs on the same pool as the document collections, but unlike them it must bind
   * `app.tenant_id` first — see the comment in the body for why an unscoped read
   * returns zero rows.
   */
  private async findTenantInTable(id: string): Promise<TenantEntity | null> {
    if (!UUID_RE.test(id)) return null;
    // D36: every `tenants` statement here filters `NOT is_platform`, so the reserved
    // platform audit tenant (db/sql/360) is never listed, resolved, renamed or deleted.
    // `tenants` has FORCE ROW LEVEL SECURITY with
    //   id::text = app.tenant_id  OR  app.platform_admin = '1'
    // so an unscoped read returns zero rows and this fallback would silently do
    // nothing — which is exactly how the first version of it failed.
    //
    // Binds `app.tenant_id` to the id being read rather than taking platform scope:
    // we are resolving precisely that tenant, so this satisfies the policy while
    // granting no visibility of any other tenant's row.
    //
    // `created_at`/`updated_at` are `timestamp without time zone`. Read raw, node-pg
    // builds a Date by interpreting them in the *process* timezone, so the same row
    // would resolve to a different instant under TZ=Asia/Kolkata than under UTC —
    // and disagree with the document path, which stores ISO-8601 with `Z`.
    // `AT TIME ZONE 'UTC'` makes the driver hand back an unambiguous instant.
    const result = await withPgTenant(this.assertPool(), id, (client) =>
      client.query(
        `SELECT id, name, slug, status, config, legal_hold,
                created_at AT TIME ZONE 'UTC' AS created_at,
                updated_at AT TIME ZONE 'UTC' AS updated_at
           FROM tenants
          WHERE id = $1::uuid AND deleted_at IS NULL AND NOT is_platform`,
        [id],
      ),
    );
    const row = (result.rows as TenantTableRow[])[0];
    if (!row) return null;
    const mapped = this.mapTableRow(row);
    // Once per tenant per process: which tenants have no control-plane record (warn so the
    // production LOG_LEVEL=warn overlay surfaces it).
    if (mapped && !this.loggedFallbackTenants.has(id)) {
      this.loggedFallbackTenants.add(id);
      logger.warn(
        { tenantId: id },
        'Tenant resolved from the tenants table; no control-plane record exists for it',
      );
    }
    return mapped;
  }

  /**
   * Map a `tenants` table row to a TenantEntity, or null when the row's status is outside the
   * lifecycle union (an undescribable state must not be reported as a safe one). Shared by the
   * id, slug and list reads so they classify rows identically.
   */
  private mapTableRow(row: TenantTableRow): TenantEntity | null {
    // `tenants.status` is varchar(20) with no CHECK constraint, so the column can
    // hold anything. Casting an unrecognised value into the union would make every
    // lifecycle gate read it as "not decommissioned, not suspended" — a tenant that
    // is not describable as any known state must not be reported as a safe one.
    const status = TENANT_STATUSES.find((candidate) => candidate === row.status);
    if (!status) {
      logger.error(
        { tenantId: row.id, status: row.status },
        'tenants row has a status outside the tenant lifecycle union; refusing to resolve it',
      );
      return null;
    }
    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      status,
      config: (row.config ?? {}) as TenantEntity['config'],
      legalHold: row.legal_hold,
      createdAt: asDate(row.created_at),
      updatedAt: asDate(row.updated_at),
      // Not columns on `tenants`. null means "not recorded", not "zero"/"none".
      plan: null,
      region: null,
      suspendedAt: null,
      suspendedReason: null,
      decommissionedAt: null,
      dataRetentionUntil: null,
    };
  }

  /**
   * Narrow the constructor's `PgPoolWithConnect | PgQueryable` to something
   * `withPgTenant` can actually bind a GUC on.
   *
   * `withPgTenant` only opens a transaction when `pool.connect` exists. Without one,
   * it calls `set_config(..., true)` — transaction-local — outside any transaction, so
   * the binding is discarded before the next statement runs. Under `FORCE ROW LEVEL
   * SECURITY` that does not error; it returns zero rows. A checked-out client or a
   * thin wrapper passed to this repository would therefore give `findTenantById` a
   * silent null for every tenant, which is precisely the failure this fallback exists
   * to end. Fail loudly instead.
   */
  private assertPool(): PgPoolWithConnect {
    const pool = this.pool as PgPoolWithConnect;
    if (typeof pool.connect !== 'function') {
      throw new Error(
        'PgTenantRepository: the tenants-table fallback needs a pool that can check out a ' +
          'client (withPgTenant cannot hold a transaction-local GUC without one). ' +
          'Construct it with a pg.Pool, not a client or a query-only wrapper.',
      );
    }
    return pool;
  }

  async findTenantBySlug(slug: string): Promise<TenantEntity | null> {
    // PRC-H100: the tenants table is the single source of truth for identity; a document, when
    // present, supplies the extra lifecycle metadata (plan/region/suspendedAt/...). A document
    // match wins because it carries those fields; otherwise fall back to the table so a
    // table-only tenant (created by migrations/seeds/registration, never through the lifecycle
    // service) is visible by slug instead of invisible.
    const docs = await this.tenants.all({ platform: true });
    const doc = docs.find((t) => t.slug.toLowerCase() === slug.toLowerCase());
    if (doc) return doc;

    this.assertPool();
    try {
      return await this.findTenantInTableBySlug(slug);
    } catch (error) {
      logger.error(
        { slug, err: error },
        'tenants-table slug lookup failed; treating the tenant as unresolved',
      );
      return null;
    }
  }

  /**
   * Read a tenant from the `tenants` table by slug under platform scope (slug lookup spans
   * tenants, so it cannot bind a single app.tenant_id). Deleted rows are excluded.
   */
  private async findTenantInTableBySlug(slug: string): Promise<TenantEntity | null> {
    const result = await withPlatformScope(this.assertPool(), (client) =>
      client.query(
        `SELECT id, name, slug, status, config, legal_hold,
                created_at AT TIME ZONE 'UTC' AS created_at,
                updated_at AT TIME ZONE 'UTC' AS updated_at
           FROM tenants
          WHERE lower(slug) = lower($1) AND deleted_at IS NULL AND NOT is_platform
          LIMIT 1`,
        [slug],
      ),
    );
    const row = (result.rows as TenantTableRow[])[0];
    return row ? this.mapTableRow(row) : null;
  }

  /** Read all non-deleted rows from the `tenants` table under platform scope. */
  private async listTenantsFromTable(): Promise<TenantTableRow[]> {
    const result = await withPlatformScope(this.assertPool(), (client) =>
      client.query(
        `SELECT id, name, slug, status, config, legal_hold,
                created_at AT TIME ZONE 'UTC' AS created_at,
                updated_at AT TIME ZONE 'UTC' AS updated_at
           FROM tenants
          WHERE deleted_at IS NULL AND NOT is_platform`,
      ),
    );
    return result.rows as TenantTableRow[];
  }

  async listTenants(
    filter: TenantFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<TenantEntity>> {
    // PRC-H100: merge control-plane documents (authoritative for lifecycle metadata) with the
    // canonical tenants table (authoritative for identity). A tenant present only in the table —
    // created by migrations/seeds/registration — must appear in the list, not be invisible.
    const docs = await this.tenants.all({ platform: true });
    const byId = new Map<string, TenantEntity>();
    for (const doc of docs) byId.set(doc.id, doc);

    try {
      const rows = await this.listTenantsFromTable();
      for (const row of rows) {
        const mapped = this.mapTableRow(row);
        // Documents win (they carry plan/region/lifecycle); only add table-only tenants.
        if (mapped && !byId.has(mapped.id)) byId.set(mapped.id, mapped);
      }
    } catch (error) {
      logger.error({ err: error }, 'tenants-table list failed; returning document view only');
    }

    let filtered = [...byId.values()];
    if (filter.status) filtered = filtered.filter((t) => t.status === filter.status);
    if (filter.region) filtered = filtered.filter((t) => t.region === filter.region);
    if (filter.search) {
      const search = filter.search.toLowerCase();
      filtered = filtered.filter(
        (t) => t.name.toLowerCase().includes(search) || t.slug.toLowerCase().includes(search),
      );
    }

    const sortBy = pagination.sortBy ?? 'createdAt';
    const sortOrder = pagination.sortOrder ?? 'desc';
    filtered.sort((a, b) => {
      const aVal = (a as unknown as Record<string, unknown>)[sortBy];
      const bVal = (b as unknown as Record<string, unknown>)[sortBy];
      if (aVal === bVal) return 0;
      if (aVal === null || aVal === undefined) return 1;
      if (bVal === null || bVal === undefined) return -1;
      const cmp = (aVal as number) < (bVal as number) ? -1 : 1;
      return sortOrder === 'asc' ? cmp : -cmp;
    });

    const totalItems = filtered.length;
    const start = (pagination.page - 1) * pagination.pageSize;
    return {
      data: filtered.slice(start, start + pagination.pageSize),
      meta: {
        page: pagination.page,
        pageSize: pagination.pageSize,
        totalItems,
        totalPages: Math.ceil(totalItems / pagination.pageSize),
      },
    };
  }

  /**
   * Permanently remove the tenant's control-plane record and mark its `tenants` row
   * deleted.
   *
   * The row soft-delete is required by {@link findTenantById}'s fallback, not
   * optional tidying. Deleting only the document used to be enough because the
   * document was the only thing a read consulted; now that a read falls back to the
   * table, a document-only delete would let a permanently deleted tenant reappear on
   * the next lookup — `TenantService.deleteTenant` would log "permanently deleted"
   * and a subsequent GET would return 200. The fallback filters `deleted_at IS NULL`,
   * so marking the row closes that hole.
   *
   * Soft, not hard: roughly a hundred tenant-owned tables carry a validated
   * `tenant_id` FK to `tenants(id)` (db/sql/100), so the row has to stay. (The
   * `tenant.tenants` document being removed here is not one of them — `createTenant`
   * writes it with a null `tenant_id` — but every domain row for the tenant is.)
   *
   * **Order matters.** These are separate transactions; there is no single unit of
   * work spanning the document store and the table. The row is marked first, so a
   * failure in between leaves the document present and the row marked, which reads
   * exactly as it did before this change: the document wins and the tenant resolves
   * with its full lifecycle state. The opposite order would leave the document gone
   * and the row live, resurrecting the tenant through the fallback with every
   * lifecycle field null — strictly worse than not having tried.
   *
   * The service layer gates this path on status `decommissioned`, a recorded and
   * elapsed retention deadline, no legal hold, and the destructive-delete guard.
   *
   * Scope of the guarantee: `findTenantById` will not return a permanently deleted
   * tenant. `findTenantBySlug`, `listTenants` and the tenant plugin's subdomain
   * lookup are unchanged document-only reads that do not consult `deleted_at`, so a
   * deleted tenant's slug stays reserved and can still resolve by subdomain. That is
   * pre-existing and tracked separately; it is not closed here.
   *
   * Returns true when either store had something to remove, so a tenant that only
   * ever existed as a table row is not reported as a no-op. `TenantService` cannot
   * currently reach that case — its permanent-delete gate needs a recorded retention
   * deadline, which only a document carries — but a direct repository caller can, and
   * silently answering false for a real deletion would be wrong either way.
   */
  async deleteTenant(id: string): Promise<boolean> {
    const removedRow = await this.softDeleteTenantRow(id);
    const removedDocument = await this.tenants.delete(id, { platform: true });
    if (!removedDocument && !removedRow) return false;
    const domains = await this.domains.where({ tenantId: id } as Partial<DomainEntity>, null);
    for (const d of domains) await this.domains.delete(d.id, { platform: true });
    await this.usage.delete(id, { tenantId: id });
    return true;
  }

  /** Marks the `tenants` row deleted. Idempotent; false when there was nothing to mark. */
  private async softDeleteTenantRow(id: string): Promise<boolean> {
    if (!UUID_RE.test(id)) return false;
    // RETURNING rather than rowCount: `PgQueryable.query` only types `rows`, so
    // reading rowCount off the index signature needs a cast.
    const result = await withPgTenant(this.assertPool(), id, (client) =>
      client.query(
        `UPDATE tenants
            SET deleted_at = now(), updated_at = now()
          WHERE id = $1::uuid AND deleted_at IS NULL AND NOT is_platform
        RETURNING id`,
        [id],
      ),
    );
    return result.rows.length > 0;
  }

  // ─── Domain Management ───────────────────────────────────────────────────

  addDomain(data: DomainEntity): Promise<DomainEntity> {
    return this.domains.put(data.id, data, null);
  }

  async removeDomain(tenantId: string, domainId: string): Promise<boolean> {
    const existing = await this.domains.get(domainId, { platform: true });
    if (!existing || existing.tenantId !== tenantId) return false;
    return this.domains.delete(domainId, { platform: true });
  }

  findDomainsByTenant(tenantId: string): Promise<DomainEntity[]> {
    return this.domains.where({ tenantId } as Partial<DomainEntity>, null);
  }

  async findDomainByName(domain: string): Promise<DomainEntity | null> {
    const all = await this.domains.all({ platform: true });
    return all.find((d) => d.domain.toLowerCase() === domain.toLowerCase()) ?? null;
  }

  /**
   * PRC-L369: exact-name lookup through JSONB containment, served by the
   * `control_plane_documents_data_gin` (jsonb_path_ops) index instead of a collection scan.
   */
  findDomainsByHostname(hostname: string): Promise<DomainEntity[]> {
    return this.domains.where({ domain: hostname } as Partial<DomainEntity>, null);
  }

  // ─── PRC-L169 domain verification (platform-owned `tenant.domains` documents) ──

  private static readonly DOMAINS = 'tenant.domains';

  private reviveDomain(data: unknown): DomainEntity {
    return reviveDates(data as DomainEntity);
  }

  private async writeDomain(client: PgQueryable, id: string, data: DomainEntity): Promise<void> {
    await client.query(
      `UPDATE control_plane_documents SET data = $3::jsonb, updated_at = now()
        WHERE collection = $1 AND id = $2 AND tenant_id IS NULL`,
      [PgTenantRepository.DOMAINS, id, JSON.stringify(data)],
    );
  }

  async setDomainVerificationToken(domainId: string, token: string): Promise<DomainEntity | null> {
    return withPlatformScope(this.assertPool(), async (client) => {
      const res = await client.query(
        `SELECT data FROM control_plane_documents
          WHERE collection = $1 AND id = $2 AND tenant_id IS NULL FOR UPDATE`,
        [PgTenantRepository.DOMAINS, domainId],
      );
      const row = res.rows[0] as { data: unknown } | undefined;
      if (!row) return null;
      const domain = this.reviveDomain(row.data);
      if (domain.verificationToken) return domain;
      const next = { ...domain, verificationToken: token };
      await this.writeDomain(client, domainId, next);
      return next;
    });
  }

  async verifyDomainExclusive(
    tenantId: string,
    domainId: string,
    verifiedAt: Date,
    verificationExpiresAt: Date,
  ): Promise<
    { status: 'verified'; domain: DomainEntity } | { status: 'conflict' } | { status: 'not_found' }
  > {
    return withPlatformScope(this.assertPool(), async (client) => {
      const own = await client.query(
        `SELECT data FROM control_plane_documents
          WHERE collection = $1 AND id = $2 AND tenant_id IS NULL`,
        [PgTenantRepository.DOMAINS, domainId],
      );
      const first = own.rows[0] as { data: unknown } | undefined;
      if (!first) return { status: 'not_found' as const };
      const hostname = String(this.reviveDomain(first.data).domain).toLowerCase();
      // Serialise every verifier of this hostname for the rest of the transaction. Row locks are
      // only taken after the advisory lock, so two verifiers can never deadlock on each other.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        domainHostLockKey(hostname),
      ]);
      const rows = await client.query(
        `SELECT id, data FROM control_plane_documents
          WHERE collection = $1 AND tenant_id IS NULL AND lower(data->>'domain') = $2
          FOR UPDATE`,
        [PgTenantRepository.DOMAINS, hostname],
      );
      const all = (rows.rows as Array<{ id: string; data: unknown }>).map((r) => ({
        id: String(r.id),
        domain: this.reviveDomain(r.data),
      }));
      const mine = all.find((r) => r.id === domainId);
      if (!mine || mine.domain.tenantId !== tenantId) return { status: 'not_found' as const };
      for (const other of all) {
        if (other.id === domainId || other.domain.verified !== true) continue;
        const expires = other.domain.verificationExpiresAt
          ? new Date(other.domain.verificationExpiresAt)
          : null;
        if (expires && expires.getTime() > verifiedAt.getTime()) {
          return { status: 'conflict' as const };
        }
        // A lapsed verification no longer blocks the hostname; clear it so it cannot resolve.
        await this.writeDomain(client, other.id, { ...other.domain, verified: false });
      }
      const next: DomainEntity = {
        ...mine.domain,
        domain: hostname,
        verified: true,
        verifiedAt,
        verificationExpiresAt,
        lastCheckedAt: verifiedAt,
        recheckClaimedAt: null,
      };
      await this.writeDomain(client, domainId, next);
      return { status: 'verified' as const, domain: next };
    });
  }

  async unverifyTenantDomains(tenantId: string): Promise<DomainEntity[]> {
    return withPlatformScope(this.assertPool(), async (client) => {
      const res = await client.query(
        `SELECT id, data FROM control_plane_documents
          WHERE collection = $1 AND tenant_id IS NULL AND data @> $2::jsonb
          FOR UPDATE`,
        [PgTenantRepository.DOMAINS, JSON.stringify({ tenantId, verified: true })],
      );
      const changed: DomainEntity[] = [];
      for (const r of res.rows as Array<{ id: string; data: unknown }>) {
        const next = { ...this.reviveDomain(r.data), verified: false, verificationExpiresAt: null };
        await this.writeDomain(client, String(r.id), next);
        changed.push(next);
      }
      return changed;
    });
  }

  async claimDomainsForRecheck(params: {
    now: Date;
    recheckBefore: Date;
    claimLeaseBefore: Date;
    limit: number;
    onLocked?: () => Promise<void>;
  }): Promise<DomainEntity[] | null> {
    // DR4-8: claim only, then COMMIT. Network checks run after this transaction ends.
    return withPlatformScope(this.assertPool(), async (client) => {
      const lock = await client.query(`SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok`, [
        DOMAIN_RECHECK_LOCK_KEY,
      ]);
      if ((lock.rows[0] as { ok?: boolean } | undefined)?.ok !== true) return null;
      await params.onLocked?.();
      const res = await client.query(
        `SELECT id, data FROM control_plane_documents
          WHERE collection = $1 AND tenant_id IS NULL
            AND data @> '{"verified": true}'::jsonb
            AND COALESCE(data->>'lastCheckedAt', data->>'verifiedAt', '') < $2
            AND (data->>'recheckClaimedAt' IS NULL OR data->>'recheckClaimedAt' < $3)
          ORDER BY COALESCE(data->>'lastCheckedAt', data->>'verifiedAt', '') ASC
          LIMIT $4
          FOR UPDATE SKIP LOCKED`,
        [
          PgTenantRepository.DOMAINS,
          params.recheckBefore.toISOString(),
          params.claimLeaseBefore.toISOString(),
          params.limit,
        ],
      );
      const claimed: DomainEntity[] = [];
      for (const r of res.rows as Array<{ id: string; data: unknown }>) {
        const next = { ...this.reviveDomain(r.data), recheckClaimedAt: params.now };
        await this.writeDomain(client, String(r.id), next);
        claimed.push(next);
      }
      return claimed;
    });
  }

  async recordDomainRecheck(
    domainId: string,
    result: { passed: boolean; now: Date; verificationExpiresAt: Date },
  ): Promise<DomainEntity | null> {
    return withPlatformScope(this.assertPool(), async (client) => {
      const res = await client.query(
        `SELECT data FROM control_plane_documents
          WHERE collection = $1 AND id = $2 AND tenant_id IS NULL FOR UPDATE`,
        [PgTenantRepository.DOMAINS, domainId],
      );
      const row = res.rows[0] as { data: unknown } | undefined;
      if (!row) return null;
      const current = this.reviveDomain(row.data);
      const next: DomainEntity = result.passed
        ? {
            ...current,
            lastCheckedAt: result.now,
            recheckClaimedAt: null,
            verificationExpiresAt: result.verificationExpiresAt,
          }
        : {
            ...current,
            verified: false,
            verificationExpiresAt: null,
            lastCheckedAt: result.now,
            recheckClaimedAt: null,
          };
      await this.writeDomain(client, domainId, next);
      return next;
    });
  }

  /**
   * PRC-L369: exact slug lookup for the public resolver — documents through the GIN index,
   * then the `tenants.slug` unique index. Never a scan of every tenant.
   */
  async findTenantBySlugExact(slug: string): Promise<TenantEntity | null> {
    const docs = await this.tenants.where({ slug } as Partial<TenantEntity>, null);
    const doc = docs.find((t) => t.slug === slug);
    if (doc) return doc;
    try {
      const result = await withPlatformScope(this.assertPool(), (client) =>
        client.query(
          `SELECT id, name, slug, status, config, legal_hold,
                  created_at AT TIME ZONE 'UTC' AS created_at,
                  updated_at AT TIME ZONE 'UTC' AS updated_at
             FROM tenants
            WHERE slug = $1 AND deleted_at IS NULL AND NOT is_platform
            LIMIT 1`,
          [slug],
        ),
      );
      const row = (result.rows as TenantTableRow[])[0];
      return row ? this.mapTableRow(row) : null;
    } catch (error) {
      logger.error({ slug, err: error }, 'tenants-table exact slug lookup failed; unresolved');
      return null;
    }
  }

  // ─── Usage Tracking ──────────────────────────────────────────────────────

  async getOrCreateUsage(tenantId: string): Promise<TenantUsageEntity> {
    const existing = await this.usage.get(tenantId, { tenantId });
    if (existing) return existing;
    const now = new Date();
    const periodEnd = new Date(now);
    periodEnd.setMonth(periodEnd.getMonth() + 1);
    const entity: TenantUsageEntity = {
      tenantId,
      storageUsedBytes: 0,
      storageLimitBytes: -1,
      activeUsers: 0,
      totalUsers: 0,
      userLimit: -1,
      apiCallsCurrent: 0,
      apiCallsLimit: -1,
      periodStart: now,
      periodEnd,
      lastUpdated: now,
    };
    return this.usage.put(tenantId, entity, tenantId);
  }

  async updateUsage(
    tenantId: string,
    data: Partial<TenantUsageEntity>,
  ): Promise<TenantUsageEntity> {
    const existing = await this.getOrCreateUsage(tenantId);
    const updated: TenantUsageEntity = {
      ...existing,
      ...data,
      tenantId,
      lastUpdated: new Date(),
    };
    return this.usage.put(tenantId, updated, tenantId);
  }

  // ─── Theme Versioning (append-only) ──────────────────────────────────────

  async insertThemeVersion(
    data: Omit<TenantThemeVersionEntity, 'id' | 'revision' | 'publishedAt'> & {
      id?: string;
      publishedAt?: Date;
    },
  ): Promise<TenantThemeVersionEntity> {
    // PRC-M389: allocate max + 1 under a per-tenant transaction advisory lock, in the same
    // transaction as the insert, so parallel publishes cannot mint the same revision.
    // db/sql/263's partial unique index backs this for any writer; a 23505 (e.g. a writer
    // that skipped the lock) is retried once, then surfaced as ConflictError.
    const tenantId = canonicalizeDocumentTenantId(data.tenantId);
    const id = data.id ?? uuidv4();
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await withPgTenant(this.assertPool(), tenantId, async (client) => {
          await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
            `tenant.theme_versions:${tenantId}`,
          ]);
          const max = await client.query(
            `SELECT COALESCE(max((data->>'revision')::int), 0) AS max_revision
               FROM control_plane_documents
              WHERE collection = 'tenant.theme_versions' AND tenant_id = $1`,
            [tenantId],
          );
          const maxRevision = Number(
            (max.rows[0] as { max_revision?: unknown } | undefined)?.max_revision ?? 0,
          );
          const entity: TenantThemeVersionEntity = {
            id,
            tenantId: data.tenantId,
            revision: maxRevision + 1,
            tokens: structuredClone(data.tokens),
            publishedAt: data.publishedAt ?? new Date(),
            publishedBy: data.publishedBy,
          };
          const inserted = await client.query(
            `INSERT INTO control_plane_documents (collection, id, tenant_id, data)
             VALUES ('tenant.theme_versions', $1, $2, $3::jsonb)
             RETURNING data`,
            [id, tenantId, JSON.stringify(entity)],
          );
          return reviveDates((inserted.rows[0] as { data: TenantThemeVersionEntity }).data);
        });
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code !== '23505') throw err;
        if (attempt >= 1) {
          throw new ConflictError(
            `Theme version could not be allocated for tenant '${data.tenantId}'; retry`,
          );
        }
      }
    }
  }

  async findThemeVersion(
    tenantId: string,
    revision: number,
  ): Promise<TenantThemeVersionEntity | null> {
    const rows = await this.themeVersions.byTenant(tenantId);
    return rows.find((r) => r.revision === revision) ?? null;
  }

  async listThemeVersions(tenantId: string): Promise<TenantThemeVersionEntity[]> {
    const rows = await this.themeVersions.byTenant(tenantId);
    return rows.sort((a, b) => a.revision - b.revision);
  }

  async findLatestThemeVersion(tenantId: string): Promise<TenantThemeVersionEntity | null> {
    const sorted = await this.listThemeVersions(tenantId);
    return sorted.length === 0 ? null : sorted[sorted.length - 1]!;
  }

  // ─── Theme Drafts ────────────────────────────────────────────────────────

  upsertBrandingDraft(
    data: Omit<TenantBrandingDraftEntity, 'savedAt'> & { savedAt?: Date },
  ): Promise<TenantBrandingDraftEntity> {
    const entity: TenantBrandingDraftEntity = {
      tenantId: data.tenantId,
      tokens: structuredClone(data.tokens),
      savedAt: data.savedAt ?? new Date(),
      savedBy: data.savedBy,
    };
    return this.brandingDrafts.put(data.tenantId, entity, data.tenantId);
  }

  findBrandingDraft(tenantId: string): Promise<TenantBrandingDraftEntity | null> {
    return this.brandingDrafts.get(tenantId, { tenantId });
  }

  deleteBrandingDraft(tenantId: string): Promise<boolean> {
    return this.brandingDrafts.delete(tenantId, { tenantId });
  }
}

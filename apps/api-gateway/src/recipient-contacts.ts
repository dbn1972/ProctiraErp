/**
 * Recipient contacts for live notification delivery and SMS OTP.
 *
 * Email (PR A T1.8, D8): the Keycloak identity projection (auth.keycloak_users, tenant
 * scoped) when Keycloak is configured; otherwise live email fails closed.
 *
 * Phone (UAT X2): a read-only lookup over contact phones the school record already
 * holds. No new table or write path:
 *   1. staff: the tenant's staff row linked to the login (`staff.user_id`), not deleted,
 *      not offboarded, not INACTIVE; phone in `custom_data.__profile.contactPhone`.
 *   2. guardian: guardian entries (`students.custom_data.__profile.guardians[]`) on
 *      students the login is actively linked to (`parent_child_links`), whose
 *      `contactEmail` equals the login email (case-insensitive). Guardian entries carry
 *      no user id, so the email is the only shared key.
 * Each step must yield exactly one distinct valid E.164 number; zero or several moves on,
 * and nothing found is `null` ("No phone number on file", delivery fails closed). Every
 * query runs under `withPgTenant` (RLS GUC) and also filters on `tenant_id`. The number
 * is personal data: it is never logged, thrown, or put in a URL; a query error logs only
 * the tenant id and the error code.
 */
import { createKeycloakIdentityStore, loadKeycloakAuthConfig } from '@proctira/backend-auth';
import type { RecipientContactResolver } from '@proctira/backend-notification';
import {
  getSharedPgPool,
  withPgTenant,
  type PgPoolWithConnect,
  type PgQueryable,
} from '@proctira/database';

const E164 = /^\+[1-9]\d{7,14}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** E.164 after stripping spaces, hyphens, dots and brackets; anything else is null. */
export function toE164(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const compact = raw.replace(/[\s\-.()]/g, '');
  return E164.test(compact) ? compact : null;
}

export type RecipientPhoneLookup = (tenantId: string, userId: string) => Promise<string | null>;

export interface RecipientPhoneSources {
  /** Raw contact phone values of the tenant's active staff row linked to `userId`. */
  staffPhones(tenantId: string, userId: string): Promise<unknown[]>;
  /** Raw contact phone values of guardian entries matching `email` on actively linked students. */
  guardianPhones(tenantId: string, userId: string, email: string): Promise<unknown[]>;
}

export interface RecipientContactLog {
  warn(obj: Record<string, unknown>, msg: string): void;
}

const STAFF_PHONE_SQL = `SELECT custom_data->'__profile'->>'contactPhone' AS phone
  FROM staff
 WHERE tenant_id = $1::uuid AND user_id = $2::uuid
   AND deleted_at IS NULL AND offboard_status IS NULL
   AND coalesce(custom_data->'__profile'->>'status', 'ACTIVE') <> 'INACTIVE'
 LIMIT 5`;

const GUARDIAN_PHONE_SQL = `SELECT g->>'contactPhone' AS phone
  FROM parent_child_links l
  JOIN students s ON s.tenant_id = l.tenant_id AND s.id = l.student_id AND s.deleted_at IS NULL
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(s.custom_data->'__profile'->'guardians') = 'array'
         THEN s.custom_data->'__profile'->'guardians' ELSE '[]'::jsonb END) AS g
 WHERE l.tenant_id = $1::uuid AND l.parent_user_id = $2 AND l.status = 'active'
   AND lower(g->>'contactEmail') = lower($3)
 LIMIT 20`;

const phonesOf = (rows: unknown[]) => rows.map((r) => (r as { phone?: unknown }).phone);

/** Postgres-backed sources (RLS-scoped reads); null when no database is configured. */
export function pgRecipientPhoneSources(
  pool: PgPoolWithConnect | PgQueryable | null = getSharedPgPool(),
): RecipientPhoneSources | null {
  if (!pool) return null;
  return {
    staffPhones: (tenantId, userId) =>
      withPgTenant(pool, tenantId, async (client) =>
        phonesOf((await client.query(STAFF_PHONE_SQL, [tenantId, userId])).rows),
      ),
    guardianPhones: (tenantId, userId, email) =>
      withPgTenant(pool, tenantId, async (client) =>
        phonesOf((await client.query(GUARDIAN_PHONE_SQL, [tenantId, userId, email])).rows),
      ),
  };
}

/** The single distinct valid E.164 number among `raw`, else null. */
function onlyNumber(raw: unknown[]): string | null {
  const numbers = new Set(raw.map(toE164).filter((n): n is string => n !== null));
  const [only] = numbers;
  return numbers.size === 1 && only ? only : null;
}

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[0-9A-Z_]{1,32}$/.test(code) ? code : 'LOOKUP_FAILED';
}

export function createRecipientPhoneLookup(options: {
  sources: RecipientPhoneSources | null;
  findUserEmail?: (tenantId: string, userId: string) => Promise<string | null>;
  log?: RecipientContactLog;
}): RecipientPhoneLookup {
  const { sources, findUserEmail, log } = options;
  return async (tenantId, userId) => {
    if (!sources || !tenantId || !userId) return null;
    try {
      if (UUID.test(userId)) {
        const staff = onlyNumber(await sources.staffPhones(tenantId, userId));
        if (staff) return staff;
      }
      const email = (await findUserEmail?.(tenantId, userId))?.trim();
      if (!email) return null;
      return onlyNumber(await sources.guardianPhones(tenantId, userId, email));
    } catch (err) {
      // Fail closed. Log only the tenant and the error code: the message may echo data.
      log?.warn({ tenantId, code: errorCode(err) }, 'recipient phone lookup failed');
      return null;
    }
  };
}

export interface RecipientContactDeps {
  findUser?: (userId: string, tenantId: string) => Promise<{ email?: string | null } | null>;
  lookupPhone?: RecipientPhoneLookup;
}

export function createNotificationContactResolver(
  deps: RecipientContactDeps = {},
): RecipientContactResolver {
  return {
    email: async (tenantId, userId) => (await deps.findUser?.(userId, tenantId))?.email ?? null,
    phone: async (tenantId, userId) => (await deps.lookupPhone?.(tenantId, userId)) ?? null,
  };
}

/** Contact resolver for notifications and the phone lookup for SMS OTP. */
export function createRecipientContactsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  log?: RecipientContactLog,
): { contactResolver: RecipientContactResolver; lookupPhone: RecipientPhoneLookup } {
  const identityStore = loadKeycloakAuthConfig(env) ? createKeycloakIdentityStore() : null;
  const findUser = identityStore?.findUserById?.bind(identityStore);
  const lookupPhone = createRecipientPhoneLookup({
    sources: pgRecipientPhoneSources(),
    findUserEmail: async (tenantId, userId) => (await findUser?.(userId, tenantId))?.email ?? null,
    log,
  });
  return {
    contactResolver: createNotificationContactResolver({ findUser, lookupPhone }),
    lookupPhone,
  };
}

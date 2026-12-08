/**
 * PRC-L104 — per-tenant IANA timezone for domain calendar-date rules (exam 7-day window, …).
 *
 * Priority: the admin-console tenant settings (`tenant.settings.timezone`, what the school
 * edits), then the first-class `tenants.timezone` column / legacy config keys. Without Postgres
 * there is no tenant record to read and the platform default applies. Results are cached
 * briefly per tenant; a lookup failure propagates (the caller answers 5xx) rather than silently
 * evaluating a school's dates in the wrong zone.
 */
import { PgTenantSettingsStore } from '@proctira/backend-tenant';
import { getSharedPgPool, withPgTenant, type PgPoolWithConnect } from '@proctira/database';
import { DEFAULT_TENANT_TIMEZONE, resolveTenantTimezoneDetailed } from '@proctira/tenant';

export type TenantTimeZoneResolver = (tenantId: string) => Promise<string>;

export interface TenantTimeZoneSources {
  /** Admin settings document `timezone`, or null when none is stored. */
  settingsTimezone(tenantId: string): Promise<unknown>;
  /** `tenants.timezone` column and `tenants.config`, or null when the row is absent. */
  tenantRow(tenantId: string): Promise<{ timezone?: unknown; config?: unknown } | null>;
}

export function createTenantTimeZoneResolver(options: {
  sources: TenantTimeZoneSources | null;
  ttlMs?: number;
  now?: () => number;
}): TenantTimeZoneResolver {
  const ttlMs = options.ttlMs ?? 60_000;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { zone: string; expiresAt: number }>();
  return async (tenantId: string) => {
    const sources = options.sources;
    if (!sources || !tenantId) return DEFAULT_TENANT_TIMEZONE;
    const hit = cache.get(tenantId);
    if (hit && hit.expiresAt > now()) return hit.zone;
    const fromSettings = resolveTenantTimezoneDetailed({
      settings: { timezone: await sources.settingsTimezone(tenantId) },
    });
    let zone = fromSettings.timezone;
    if (fromSettings.fellBack) {
      const row = await sources.tenantRow(tenantId);
      const config =
        row?.config && typeof row.config === 'object' && !Array.isArray(row.config)
          ? (row.config as Record<string, unknown>)
          : null;
      // AIT-T06-001: the configured zone wins over the column. db/sql/065 backfilled
      // the column from config once and then set DEFAULT 'UTC', so rows inserted
      // later without the column (seed 006, older createTenant) say 'UTC' while
      // config names the school's zone.
      const fromConfig = resolveTenantTimezoneDetailed({ config });
      zone = fromConfig.fellBack
        ? resolveTenantTimezoneDetailed({ timezone: row?.timezone }).timezone
        : fromConfig.timezone;
    }
    cache.set(tenantId, { zone, expiresAt: now() + ttlMs });
    return zone;
  };
}

/** Calendar date (YYYY-MM-DD) of `instant` in an IANA timezone. */
export function calendarDateInZone(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** `YYYY-MM-DD` moved by whole calendar days. */
export function shiftCalendarDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Topic 12 / PRC-M008: dashboard attendance rates cover the 30 calendar days that end on the
 * tenant's today (inclusive). docs/requirements/ATTENDANCE_CALENDAR_RULES.md.
 */
export const ATTENDANCE_RATE_WINDOW_DAYS = 30;

/** The tenant's today plus the dashboard attendance window that ends on it. */
export async function tenantAttendanceWindow(
  resolveTimeZone: TenantTimeZoneResolver,
  tenantId: string,
  now: Date = new Date(),
): Promise<{ today: string; windowStart: string }> {
  const today = calendarDateInZone(now, await resolveTimeZone(tenantId));
  return { today, windowStart: shiftCalendarDate(today, -(ATTENDANCE_RATE_WINDOW_DAYS - 1)) };
}

let sharedResolver: TenantTimeZoneResolver | null = null;
/** One Postgres-backed resolver for gateway-local routes that have no injected one. */
export function sharedTenantTimeZoneResolver(): TenantTimeZoneResolver {
  sharedResolver ??= createTenantTimeZoneResolver({ sources: pgTenantTimeZoneSources() });
  return sharedResolver;
}

/** Postgres-backed sources (RLS-scoped reads); null when no database is configured. */
export function pgTenantTimeZoneSources(
  pool: PgPoolWithConnect | null = getSharedPgPool(),
): TenantTimeZoneSources | null {
  if (!pool) return null;
  const settings = new PgTenantSettingsStore(pool);
  return {
    settingsTimezone: async (tenantId) => (await settings.get(tenantId))?.timezone ?? null,
    tenantRow: async (tenantId) =>
      withPgTenant(pool, tenantId, async (client) => {
        const result = await client.query(
          `SELECT timezone, config FROM tenants WHERE id = $1::uuid LIMIT 1`,
          [tenantId],
        );
        return (result.rows[0] as { timezone?: unknown; config?: unknown } | undefined) ?? null;
      }),
  };
}

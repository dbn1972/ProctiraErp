/**
 * Notification preferences + device registration store.
 *
 * In-memory by default; when DATABASE_URL is set, persists prefs/devices
 * via raw `pg` against db/sql/005_notifications_schema.sql.
 */
import { randomUUID } from 'node:crypto';

import {
  assertInMemoryFallbackAllowed,
  getSharedPgPool,
  withPgTenant,
  type PgQueryable,
} from '@proctira/database';

export type NotificationChannel = 'email' | 'in_app' | 'push' | 'webhook' | 'sms';
export type NotificationCategory =
  'academic' | 'attendance' | 'examination' | 'workflow' | 'system';
export type DigestFrequency = 'immediate' | 'daily' | 'weekly';

export interface CategoryPreference {
  category: NotificationCategory;
  channels: Record<NotificationChannel, boolean>;
}

export interface QuietHours {
  enabled: boolean;
  startTime: string;
  endTime: string;
  days: number[];
}

export interface NotificationPreferencesData {
  categories: CategoryPreference[];
  digestFrequency: DigestFrequency;
  quietHours: QuietHours;
}

export interface NotificationDevice {
  id: string;
  tenantId: string;
  userId: string;
  platform: 'ios' | 'android' | 'web';
  pushToken: string;
  createdAt: Date;
  updatedAt: Date;
}

const DEFAULT_CHANNELS: Record<NotificationChannel, boolean> = {
  email: true,
  in_app: true,
  push: true,
  webhook: false,
  sms: false,
};

const DEFAULT_CATEGORIES: NotificationCategory[] = [
  'academic',
  'attendance',
  'examination',
  'workflow',
  'system',
];

/**
 * PRC-L269: per-category mandatory delivery channels, enforced by the backend (the web
 * preferences screen locks the same toggles). System and workflow alerts (account/security,
 * approvals, mandatory notices) always deliver in-app, so a user cannot silence them
 * entirely. Topic 14: the owner may extend this list of critical categories.
 */
export const MANDATORY_CATEGORY_CHANNELS: Readonly<
  Partial<Record<NotificationCategory, readonly NotificationChannel[]>>
> = Object.freeze({
  system: Object.freeze(['in_app'] as const),
  workflow: Object.freeze(['in_app'] as const),
});

export function isMandatoryChannel(
  category: NotificationCategory,
  channel: NotificationChannel,
): boolean {
  return MANDATORY_CATEGORY_CHANNELS[category]?.includes(channel) ?? false;
}

/** PRC-L269: a mandatory channel always reads (and is stored) as enabled. */
export function applyMandatoryChannels(
  prefs: NotificationPreferencesData,
): NotificationPreferencesData {
  return {
    ...prefs,
    categories: prefs.categories.map((pref) => {
      const mandatory = MANDATORY_CATEGORY_CHANNELS[pref.category];
      if (!mandatory || mandatory.every((channel) => pref.channels[channel])) return pref;
      const channels = { ...pref.channels };
      for (const channel of mandatory) channels[channel] = true;
      return { ...pref, channels };
    }),
  };
}

export function defaultPreferences(): NotificationPreferencesData {
  return {
    categories: DEFAULT_CATEGORIES.map((category) => ({
      category,
      channels: { ...DEFAULT_CHANNELS },
    })),
    digestFrequency: 'immediate',
    quietHours: {
      enabled: false,
      startTime: '22:00',
      endTime: '07:00',
      days: [0, 1, 2, 3, 4, 5, 6],
    },
  };
}

function mergePreferences(
  base: NotificationPreferencesData,
  patch: Partial<NotificationPreferencesData>,
): NotificationPreferencesData {
  return applyMandatoryChannels({
    categories: patch.categories ?? base.categories,
    digestFrequency: patch.digestFrequency ?? base.digestFrequency,
    quietHours: patch.quietHours ?? base.quietHours,
  });
}

export interface NotificationPrefsStore {
  getPreferences(tenantId: string, userId: string): Promise<NotificationPreferencesData>;
  updatePreferences(
    tenantId: string,
    userId: string,
    patch: Partial<NotificationPreferencesData>,
  ): Promise<NotificationPreferencesData>;
  registerDevice(
    input: Omit<NotificationDevice, 'id' | 'createdAt' | 'updatedAt'> & { id?: string },
  ): Promise<NotificationDevice>;
  listDevices(tenantId: string, userId: string): Promise<NotificationDevice[]>;
  /** PRC-L332: deletes the device only when it belongs to `userId` in `tenantId`. */
  deleteDevice(tenantId: string, userId: string, deviceId: string): Promise<boolean>;
}

export class InMemoryNotificationPrefsStore implements NotificationPrefsStore {
  private prefs = new Map<string, NotificationPreferencesData>();
  private devices = new Map<string, NotificationDevice>();

  private key(tenantId: string, userId: string): string {
    return `${tenantId}:${userId}`;
  }

  async getPreferences(tenantId: string, userId: string): Promise<NotificationPreferencesData> {
    return this.prefs.get(this.key(tenantId, userId)) ?? defaultPreferences();
  }

  async updatePreferences(
    tenantId: string,
    userId: string,
    patch: Partial<NotificationPreferencesData>,
  ): Promise<NotificationPreferencesData> {
    const current = await this.getPreferences(tenantId, userId);
    const next = mergePreferences(current, patch);
    this.prefs.set(this.key(tenantId, userId), next);
    return next;
  }

  async registerDevice(
    input: Omit<NotificationDevice, 'id' | 'createdAt' | 'updatedAt'> & { id?: string },
  ): Promise<NotificationDevice> {
    for (const [id, existing] of this.devices) {
      if (existing.tenantId === input.tenantId && existing.pushToken === input.pushToken) {
        const updated: NotificationDevice = {
          ...existing,
          userId: input.userId,
          platform: input.platform,
          updatedAt: new Date(),
        };
        this.devices.set(id, updated);
        return { ...updated };
      }
    }
    const now = new Date();
    const entity: NotificationDevice = {
      id: input.id ?? randomUUID(),
      tenantId: input.tenantId,
      userId: input.userId,
      platform: input.platform,
      pushToken: input.pushToken,
      createdAt: now,
      updatedAt: now,
    };
    this.devices.set(entity.id, entity);
    return { ...entity };
  }

  async listDevices(tenantId: string, userId: string): Promise<NotificationDevice[]> {
    return [...this.devices.values()]
      .filter((d) => d.tenantId === tenantId && d.userId === userId)
      .map((d) => ({ ...d }));
  }

  async deleteDevice(tenantId: string, userId: string, deviceId: string): Promise<boolean> {
    const existing = this.devices.get(deviceId);
    if (!existing || existing.tenantId !== tenantId || existing.userId !== userId) return false;
    this.devices.delete(deviceId);
    return true;
  }
}

export function isPgNotificationPrefsEnabled(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

/**
 * Postgres-backed store. Every query runs inside {@link withPgTenant} so the
 * RLS policies on notification_preferences / notification_devices
 * (db/sql/015_rls_policies.sql) see `app.tenant_id`; without it FORCE RLS
 * rejects the insert with "new row violates row-level security policy".
 */
export function createPgNotificationPrefsStore(
  pool: PgQueryable = getSharedPgPool()!,
): NotificationPrefsStore {
  const scoped = <T>(tenantId: string, fn: (client: PgQueryable) => Promise<T>) =>
    withPgTenant(pool, tenantId, fn);

  return {
    async getPreferences(tenantId, userId) {
      const result = await scoped(tenantId, (client) =>
        client.query(
          `SELECT categories, digest_frequency, quiet_hours
         FROM notification_preferences
         WHERE tenant_id = $1 AND user_id = $2`,
          [tenantId, userId],
        ),
      );
      const row = result.rows[0] as
        | {
            categories: CategoryPreference[];
            digest_frequency: DigestFrequency;
            quiet_hours: QuietHours;
          }
        | undefined;
      if (!row) return defaultPreferences();
      // PRC-L269: rows saved before the backend lock still report mandatory channels on.
      return applyMandatoryChannels({
        categories: row.categories,
        digestFrequency: row.digest_frequency,
        quietHours: row.quiet_hours,
      });
    },

    async updatePreferences(tenantId, userId, patch) {
      const current = await this.getPreferences(tenantId, userId);
      const next = mergePreferences(current, patch);
      await scoped(tenantId, (client) =>
        client.query(
          `INSERT INTO notification_preferences
           (tenant_id, user_id, categories, digest_frequency, quiet_hours, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, $5::jsonb, now())
         ON CONFLICT (tenant_id, user_id) DO UPDATE SET
           categories = EXCLUDED.categories,
           digest_frequency = EXCLUDED.digest_frequency,
           quiet_hours = EXCLUDED.quiet_hours,
           updated_at = now()`,
          [
            tenantId,
            userId,
            JSON.stringify(next.categories),
            next.digestFrequency,
            JSON.stringify(next.quietHours),
          ],
        ),
      );
      return next;
    },

    async registerDevice(input) {
      const id = input.id ?? randomUUID();
      const result = await scoped(input.tenantId, (client) =>
        client.query(
          `INSERT INTO notification_devices
           (id, tenant_id, user_id, platform, push_token, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, now(), now())
         ON CONFLICT (tenant_id, push_token) DO UPDATE SET
           user_id = EXCLUDED.user_id,
           platform = EXCLUDED.platform,
           updated_at = now()
         RETURNING id, tenant_id, user_id, platform, push_token, created_at, updated_at`,
          [id, input.tenantId, input.userId, input.platform, input.pushToken],
        ),
      );
      const row = result.rows[0] as {
        id: string;
        tenant_id: string;
        user_id: string;
        platform: 'ios' | 'android' | 'web';
        push_token: string;
        created_at: Date;
        updated_at: Date;
      };
      return {
        id: row.id,
        tenantId: row.tenant_id,
        userId: row.user_id,
        platform: row.platform,
        pushToken: row.push_token,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    },

    async listDevices(tenantId, userId) {
      const result = await scoped(tenantId, (client) =>
        client.query(
          `SELECT id, tenant_id, user_id, platform, push_token, created_at, updated_at
         FROM notification_devices
         WHERE tenant_id = $1 AND user_id = $2
         ORDER BY updated_at DESC`,
          [tenantId, userId],
        ),
      );
      return (
        result.rows as Array<{
          id: string;
          tenant_id: string;
          user_id: string;
          platform: 'ios' | 'android' | 'web';
          push_token: string;
          created_at: Date;
          updated_at: Date;
        }>
      ).map((row) => ({
        id: row.id,
        tenantId: row.tenant_id,
        userId: row.user_id,
        platform: row.platform,
        pushToken: row.push_token,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));
    },

    async deleteDevice(tenantId, userId, deviceId) {
      const result = await scoped(tenantId, (client) =>
        client.query(
          `DELETE FROM notification_devices WHERE tenant_id = $1 AND user_id = $2 AND id = $3`,
          [tenantId, userId, deviceId],
        ),
      );
      return ((result.rowCount as number | null | undefined) ?? 0) > 0;
    },
  };
}

export function createNotificationPrefsStore(): NotificationPrefsStore {
  if (isPgNotificationPrefsEnabled()) {
    return createPgNotificationPrefsStore();
  }
  assertInMemoryFallbackAllowed('notification-prefs');
  return new InMemoryNotificationPrefsStore();
}

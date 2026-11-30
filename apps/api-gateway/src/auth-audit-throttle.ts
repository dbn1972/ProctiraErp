/**
 * UATENV-D36 / #805 security N3 — cluster-wide throttle for successful-refresh
 * audit rows.
 *
 * A successful refresh writes at most one audit row per user per window. The
 * window used to live in a per-replica Map, so N gateway replicas wrote up to N
 * rows per user per window. With REDIS_URL set the slot is claimed with
 * `SET <key> 1 NX PX <ttl>`, which is shared by every replica. Without Redis
 * (dev, test, single-replica emergency) the bounded in-memory map remains.
 *
 * Sign-in must never block on this: a Redis error falls back to the in-memory
 * map for that call (at worst one row per replica, still bounded).
 */
import Redis from 'ioredis';

/** Minimal Redis surface the throttle needs (ioredis satisfies it; tests use a fake). */
export interface RefreshThrottleRedis {
  set(key: string, value: string, px: 'PX', ttlMs: number, nx: 'NX'): Promise<'OK' | null>;
  del(key: string): Promise<number>;
  disconnect(): void;
}

export interface RefreshAuditThrottle {
  readonly mode: 'redis' | 'memory';
  /** True when this call claimed the slot for `key`; false while a row is inside the window. */
  claimRefreshSlot(key: string, ttlMs: number): Promise<boolean>;
  /** Give the slot back (the audit write failed, so the next refresh retries). */
  releaseRefreshSlot(key: string): Promise<void>;
  close(): Promise<void>;
}

/** Redis key namespace for refresh slots: `<prefix><tenant>:<user>`. */
export const REFRESH_SLOT_KEY_PREFIX = 'proctira:auth-audit:refresh:';

/** Bound on the in-memory throttle state. */
const MEMORY_MAX_TRACKED = 10_000;

/** Process-local throttle (the pre-N3 behaviour), bounded to MEMORY_MAX_TRACKED keys. */
export function createMemoryRefreshThrottle(
  now: () => number = Date.now,
  maxTracked = MEMORY_MAX_TRACKED,
): RefreshAuditThrottle {
  const lastRow = new Map<string, number>();
  return {
    mode: 'memory',
    claimRefreshSlot(key, ttlMs) {
      const at = now();
      const last = lastRow.get(key);
      if (last !== undefined && at - last < ttlMs) return Promise.resolve(false);
      lastRow.delete(key);
      if (lastRow.size >= maxTracked) {
        for (const [k, seen] of lastRow) {
          if (at - seen >= ttlMs) lastRow.delete(k);
        }
        // Still full: drop the oldest entry (Map keeps insertion order).
        const oldest = lastRow.keys().next();
        if (lastRow.size >= maxTracked && !oldest.done) lastRow.delete(oldest.value);
      }
      lastRow.set(key, at);
      return Promise.resolve(true);
    },
    releaseRefreshSlot(key) {
      lastRow.delete(key);
      return Promise.resolve();
    },
    close() {
      lastRow.clear();
      return Promise.resolve();
    },
  };
}

/**
 * Cluster-wide throttle over Redis. Any Redis failure on a claim falls back to
 * `fallback` (in-memory) for that call and reports the error to `onError`.
 */
export function createRedisRefreshThrottle(
  redis: RefreshThrottleRedis,
  options: {
    fallback?: RefreshAuditThrottle;
    onError?: (err: unknown) => void;
  } = {},
): RefreshAuditThrottle {
  const fallback = options.fallback ?? createMemoryRefreshThrottle();
  const onError = options.onError ?? (() => undefined);
  return {
    mode: 'redis',
    async claimRefreshSlot(key, ttlMs) {
      try {
        const result = await redis.set(`${REFRESH_SLOT_KEY_PREFIX}${key}`, '1', 'PX', ttlMs, 'NX');
        return result === 'OK';
      } catch (err) {
        onError(err);
        return fallback.claimRefreshSlot(key, ttlMs);
      }
    },
    async releaseRefreshSlot(key) {
      await fallback.releaseRefreshSlot(key);
      try {
        await redis.del(`${REFRESH_SLOT_KEY_PREFIX}${key}`);
      } catch (err) {
        onError(err);
      }
    },
    async close() {
      await fallback.close();
      try {
        redis.disconnect();
      } catch {
        // ignore disconnect errors on shutdown
      }
    },
  };
}

/**
 * ioredis client for the throttle, with the same options as the rate-limit
 * client (`createRateLimitRedisClient`). It connects in the background and is
 * never awaited, so a Redis outage cannot delay gateway boot or sign-in.
 */
export function createRefreshThrottleRedisClient(redisUrl: string): Redis {
  const redis = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    connectTimeout: 5_000,
    enableOfflineQueue: false,
    lazyConnect: true,
    commandTimeout: 2_000,
  });
  // Errors surface per command (and fall back); never as an unhandled 'error' event.
  redis.on('error', () => undefined);
  redis.connect().catch(() => undefined);
  return redis;
}

/**
 * Pick the throttle for this gateway: Redis when REDIS_URL is set, otherwise
 * the in-memory map.
 */
export function createRefreshAuditThrottle(
  env: { REDIS_URL?: string | undefined },
  options: {
    onError?: (err: unknown) => void;
    createClient?: (redisUrl: string) => RefreshThrottleRedis;
  } = {},
): RefreshAuditThrottle {
  const redisUrl = env.REDIS_URL?.trim();
  if (!redisUrl) return createMemoryRefreshThrottle();
  const client = (options.createClient ?? createRefreshThrottleRedisClient)(redisUrl);
  return createRedisRefreshThrottle(client, { onError: options.onError });
}

import { randomBytes } from 'node:crypto';

import type { APIRequestContext, APIResponse } from '@playwright/test';

/**
 * Generates a unique student-name suffix so that concurrent test runs don't
 * collide on uniqueness constraints in the backend.
 */
export function uniqueSuffix(): string {
  return randomBytes(4).toString('hex');
}

/**
 * Generates a unique grade `order` within the Postgres `smallint` range
 * (`1..32767`).
 *
 * PRC-M280 made grade `order` unique per tenant (a duplicate order collapses
 * two grades into one rollover slot). Live E2E specs share one TENANT_A against
 * a per-run Postgres, and several specs/tests create a throwaway grade, so a
 * hard-coded `order` collides with `409 CONFLICT`. Draw a high-entropy value
 * (mirroring {@link uniqueSuffix}) so concurrent shards and repeated tests do
 * not clash; the rare collision self-heals on Playwright's test retry, which
 * re-runs the fixture and redraws. No spec asserts on the order value itself —
 * only that creation succeeds and tenant isolation holds.
 */
export function uniqueGradeOrder(): number {
  // 2 random bytes → 0..65535; map into 1..32767 (smallint, non-zero).
  return (randomBytes(2).readUInt16BE(0) % 32767) + 1;
}

/**
 * A {@link uniqueGradeOrder} draw that no grade in the caller's tenant uses yet, read from
 * `GET /grades`. A persistent stack (UAT) keeps every grade earlier runs created, so a blind
 * draw collides more often with every run and the nightly has no retries (E3C-N4b review F-7).
 */
export async function unusedGradeOrder(
  request: APIRequestContext,
  gatewayUrl: string,
  headers: Record<string, string>,
): Promise<number> {
  const res = await request.get(`${gatewayUrl}/api/v1/grades`, { headers });
  if (res.status() !== 200) throw new Error(`GET /grades: ${res.status()} ${await res.text()}`);
  const used = new Set(((await res.json()) as Array<{ order: number }>).map((g) => g.order));
  for (;;) {
    const order = uniqueGradeOrder();
    if (!used.has(order)) return order;
  }
}

/**
 * Draws a random one-year (April–March) window far enough in the future
 * that it can never overlap the 2026 baseline seeded year
 * (tools/e2e/seed-e2e-tenants.sql) or the shared "current" year from
 * {@link ensureSharedAcademicYear}.
 *
 * Several specs each need their OWN distinct, not-shared academic year (e.g.
 * to test creation/rollover/hierarchy behavior in isolation) rather than
 * reusing the one shared "current" year. Before PRC-L122's per-tenant
 * overlap guard, hardcoding a fixed future window (e.g. 2038-04-01..
 * 2039-03-31) was safe since nothing checked for collisions. With the guard
 * live, two specs sharing one tenant that both hardcode the SAME window
 * collide with each other, and a spec calling its own helper more than once
 * per run collides with itself.
 *
 * Mirrors {@link uniqueGradeOrder}'s approach to the identical class of
 * problem: draw from a wide enough space that a real collision is
 * vanishingly unlikely, and let a rare one self-heal on Playwright's retry
 * rather than coordinating shared state across every caller.
 *
 * The space was 60 years (2040..2099). Specs 41 and 43 share TENANT_A and
 * draw several windows per run, so two draws landing on the same year was a
 * birthday-problem event, not a rare one: audit merge train 5 (PR #684) lost
 * a first attempt of 43's mark-taught test to `409 Academic year window
 * overlaps existing year 'E2E Adm Year …' (2052-04-01..2053-03-31)`.
 */
export function uniqueFarFutureYearWindow(): { startDate: string; endDate: string } {
  const year = uniqueFarFutureStartYear();
  return { startDate: `${year}-04-01`, endDate: `${year + 1}-03-31` };
}
/**
 * Start year of `span` consecutive April–March windows drawn like
 * {@link uniqueFarFutureYearWindow}, for specs that derive term, holiday or
 * rollover-target dates from their own year. Fixed windows collide with years
 * an earlier run left behind on a persistent stack (UAT, E3C-N4b: spec 38's
 * 2030/2032/2034 years answered 409 CONFLICT on every run after the first).
 */
export function uniqueFarFutureStartYear(span = 1): number {
  // 2040..(9999 - span): nowhere near the rolling baseline/shared year
  // (today - 180 .. today + 184 days, SP-R2). The last window ends in March of
  // start + span, and the gateway's `format: 'date'` accepts 4-digit years only.
  return 2040 + (randomBytes(2).readUInt16BE(0) % (7960 - span));
}

/**
 * `POST /academic-periods` for one year with `data` in a fresh
 * {@link uniqueFarFutureYearWindow}. A persistent stack (UAT) keeps every year earlier runs
 * created, so a blind draw can overlap one and answer 409 CONFLICT; draw a new window and post
 * again (up to 5 attempts, like spec 38's `createYears`) instead of failing a nightly that has
 * no retries (E3C-N4b review S3-2). Returns the last response; the caller checks its status.
 */
export async function postFarFutureYear(
  request: APIRequestContext,
  gatewayUrl: string,
  headers: Record<string, string>,
  data: Record<string, unknown>,
): Promise<APIResponse> {
  for (let attempt = 1; ; attempt += 1) {
    const res = await request.post(`${gatewayUrl}/api/v1/academic-periods`, {
      headers,
      data: { ...data, ...uniqueFarFutureYearWindow() },
    });
    if (res.status() !== 409 || attempt >= 5) return res;
  }
}

export interface TestStudent {
  firstName: string;
  lastName: string;
  fullName: string;
  dateOfBirth: string; // ISO yyyy-mm-dd
  gender: 'Male' | 'Female';
}

export function makeTestStudent(prefix = 'E2E'): TestStudent {
  const suffix = uniqueSuffix();
  const firstName = `${prefix}First${suffix}`;
  const lastName = `${prefix}Last${suffix}`;
  return {
    firstName,
    lastName,
    fullName: `${firstName} ${lastName}`,
    dateOfBirth: '2010-05-15',
    gender: 'Female',
  };
}

export interface SeedConfig {
  /**
   * Base URL of the API gateway. When unset the seeder no-ops so tests can run
   * against pre-seeded fixtures.
   */
  gatewayUrl?: string;
  tenantSubdomain?: string;
  authToken?: string;
}

/**
 * SP-R2: the shared year spans E2E_AY_DAYS_BEFORE days before today to
 * E2E_AY_DAYS_AFTER days after (365 days). Must match the E2E-AY row in
 * tools/e2e/seed-e2e-tenants.sql (CURRENT_DATE - 180 .. CURRENT_DATE + 184);
 * tools/scripts/run-e2e-backend-ready.test.mjs checks both.
 */
const E2E_AY_DAYS_BEFORE = 180;
const E2E_AY_DAYS_AFTER = 184;

/** UTC `YYYY-MM-DD` window of the shared academic year for `now`. */
export function rollingAcademicYearWindow(now: Date = new Date()): {
  startDate: string;
  endDate: string;
} {
  const day = 24 * 60 * 60 * 1000;
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return {
    startDate: iso(today - E2E_AY_DAYS_BEFORE * day),
    endDate: iso(today + E2E_AY_DAYS_AFTER * day),
  };
}

/**
 * Gets-or-creates the single tenant-wide "current" academic year shared by
 * every live-gated E2E spec.
 *
 * PRC-L122 made academic-year windows overlap-checked at the `tenantId`
 * level (`AcademicPeriod` has no per-institution scoping column — years are
 * tenant-wide by design). Before that guard shipped, every spec safely
 * created its own throwaway "current year" fixture with a now-centered
 * window (`isoDate(-30)..isoDate(300)`, etc.) because nothing checked for
 * collisions. All of those windows span "today" by construction, so with the
 * guard live the first spec to run against the shared E2E tenant wins and
 * every later spec's create call 409s.
 *
 * Mirrors {@link uniqueGradeOrder}'s approach to the same class of problem
 * (specs sharing one tenant against one per-run Postgres) but inverted:
 * `order` values are cheap to make non-colliding by drawing wider, so each
 * spec keeps creating its own; academic years are a single tenant-wide
 * concept by design, so the fix is to share one instead of avoiding overlap.
 *
 * Idempotent and race-tolerant: a list-then-create-on-miss has an inherent
 * TOCTOU gap when specs run in parallel shards, so a losing create's 409 is
 * treated as "another spec already created it" and resolved by re-fetching
 * rather than failing — the same self-heals-on-retry posture already
 * documented on {@link uniqueGradeOrder}.
 *
 * Filters the list query (and the create-race retry) to `status=active`.
 * Specs 41 and 43 each create their own `kind: 'year'` fixture with
 * `status: 'inactive'` on purpose (see {@link uniqueFarFutureYearWindow}),
 * so an unfiltered `?kind=year` list can return one of those instead of the
 * real shared active year — every later caller then inherits an inactive
 * period id and 422s as soon as it tries an operation that requires an
 * active period (e.g. marking attendance). Years can also be archived by
 * rollover, so `active` is the only status a caller of this helper can use.
 */
export async function ensureSharedAcademicYear(
  request: APIRequestContext,
  gatewayUrl: string,
  headers: Record<string, string>,
): Promise<{ id: string; startDate: string; endDate: string }> {
  const list = await request.get(`${gatewayUrl}/api/v1/academic-periods?kind=year&status=active`, {
    headers,
  });
  if (list.ok()) {
    const years = (await list.json()) as Array<{
      id: string;
      startDate: string;
      endDate: string;
    }>;
    const [first] = years;
    if (first) {
      return { id: first.id, startDate: first.startDate, endDate: first.endDate };
    }
  }

  const suffix = uniqueSuffix();
  const create = await request.post(`${gatewayUrl}/api/v1/academic-periods`, {
    headers,
    data: {
      name: `E2E Shared Year ${suffix}`,
      code: `E2E-SHARED-AY-${suffix}`,
      ...rollingAcademicYearWindow(),
      status: 'active',
    },
  });

  if (create.status() === 201) {
    const body = (await create.json()) as { id: string; startDate: string; endDate: string };
    return { id: body.id, startDate: body.startDate, endDate: body.endDate };
  }

  if (create.status() === 409) {
    // Another spec/shard won the create race (code collision or the
    // PRC-L122 overlap guard firing against a year created concurrently).
    // Re-fetch rather than failing — the loser just needs the winner's row.
    const retry = await request.get(
      `${gatewayUrl}/api/v1/academic-periods?kind=year&status=active`,
      { headers },
    );
    if (retry.ok()) {
      const years = (await retry.json()) as Array<{
        id: string;
        startDate: string;
        endDate: string;
      }>;
      const [first] = years;
      if (first) {
        return { id: first.id, startDate: first.startDate, endDate: first.endDate };
      }
    }
  }

  throw new Error(
    `ensureSharedAcademicYear: create failed (${create.status()}): ${await create.text()}`,
  );
}

/**
 * Posts setup data through the backend gateway when configured. When the
 * gateway URL is missing this is a no-op and the test relies on pre-seeded
 * data from the demo backend.
 */
export async function seedTestData(config: SeedConfig = {}): Promise<void> {
  const gatewayUrl =
    config.gatewayUrl ?? process.env.E2E_GATEWAY_URL ?? process.env.API_GATEWAY_URL;
  if (!gatewayUrl) {
    // eslint-disable-next-line no-console
    console.warn(
      '[e2e] seedTestData: no gateway URL configured (set E2E_GATEWAY_URL); skipping seeding',
    );
    return;
  }

  const tenant = config.tenantSubdomain ?? process.env.E2E_TENANT_A_SUBDOMAIN ?? 'tenant-a';
  const token = config.authToken ?? process.env.E2E_SEED_TOKEN;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Tenant': tenant,
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  // Best-effort seeding: ping the gateway to confirm reachability. Detailed
  // setup data is environment-specific and lives in the demo backend's seed
  // scripts; this hook only verifies the gateway is up before the suite runs.
  try {
    const response = await fetch(`${gatewayUrl.replace(/\/$/, '')}/health`, { headers });
    if (!response.ok) {
      // eslint-disable-next-line no-console
      console.warn(`[e2e] seedTestData: gateway health check returned ${response.status}`);
    }
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn('[e2e] seedTestData: gateway unreachable, continuing', error);
  }
}

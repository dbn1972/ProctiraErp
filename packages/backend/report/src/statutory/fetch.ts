/**
 * Statutory data access: the same pool, RLS and error contract as
 * `fetchCatalogueTable` (providers.ts), except that demo data is never served.
 * A statutory output built from synthetic rows would look like a real return,
 * so a missing pool is always ReportDataUnavailableError, even with
 * REPORT_DEMO_DATA=1.
 */
import { AppError } from '@proctira/common';
import { getSharedPgPool, withPgTenant, type PgQueryable } from '@proctira/database';

import { ReportDataUnavailableError } from '../providers.js';

import type { StatutoryReportKey } from './types.js';

export async function withStatutoryClient<T>(
  tenantId: string,
  key: StatutoryReportKey,
  fn: (client: PgQueryable) => Promise<T>,
): Promise<T> {
  const pool = getSharedPgPool();
  if (!pool) {
    throw new ReportDataUnavailableError(
      'Report data source is not configured (no database pool); statutory reports are never built from demo data',
    );
  }
  try {
    return await withPgTenant(pool, tenantId, fn);
  } catch (error: unknown) {
    // ValidationError / NotFoundError (and the 503 above) keep their status.
    if (error instanceof AppError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new ReportDataUnavailableError(`Report query failed for '${key}': ${message}`, error);
  }
}

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ValidationError } from '@proctira/common';

import { InMemoryReportBlobStore } from './blob-store.js';
import { CatalogueService, MAX_CATALOGUE_REPORT_ROWS } from './catalogue-service.js';
import * as providers from './providers.js';
import { InMemoryReportStore } from './report-store.js';

const TENANT = '00000000-0000-4000-8000-000000000001';

describe('W2-RPT-01 report row caps (behavioral)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('catalogue generate throws when fetched rows exceed the hard cap', async () => {
    vi.spyOn(providers, 'fetchCatalogueTable').mockResolvedValue({
      columns: [{ name: 'id', label: 'ID' }],
      rows: Array.from({ length: MAX_CATALOGUE_REPORT_ROWS + 1 }, (_, i) => ({ id: String(i) })),
    });
    const service = new CatalogueService(new InMemoryReportStore(), new InMemoryReportBlobStore());
    await expect(
      service.generate(TENANT, 'tester', { reportKey: 'students_roster', format: 'csv' }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

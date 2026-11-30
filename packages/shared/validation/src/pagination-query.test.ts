import { PAGINATION_DEFAULTS } from '@proctira/common';
import { describe, expect, it } from 'vitest';

import {
  resolveOptInPagination,
  resolvePaginationQuery,
  sliceToPage,
  validatePaginationQuery,
} from './pagination-query.js';

describe('validatePaginationQuery (W3-D1 pagination caps)', () => {
  it('skips validation when neither page nor pageSize is present', () => {
    const result = validatePaginationQuery({});
    expect(result).toEqual({ success: true, skipped: true });
  });

  it('accepts pageSize at the platform max', () => {
    const result = validatePaginationQuery({ pageSize: '100' });
    expect(result.success).toBe(true);
    if (result.success && !('skipped' in result)) {
      expect(result.data.pageSize).toBe(PAGINATION_DEFAULTS.MAX_PAGE_SIZE);
    }
  });

  it('rejects pageSize above the platform max', () => {
    const result = validatePaginationQuery({ pageSize: '500' });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors.some((e) => e.field === 'pageSize')).toBe(true);
    }
  });

  it('rejects invalid page values', () => {
    const result = validatePaginationQuery({ page: '0' });
    expect(result.success).toBe(false);
  });

  it('documents that manual Number() parsing accepts unbounded pageSize', () => {
    const legacyPageSize = Number('9999') || 20;
    expect(legacyPageSize).toBe(9999);
    expect(legacyPageSize).toBeGreaterThan(PAGINATION_DEFAULTS.MAX_PAGE_SIZE);
  });
});

describe('resolvePaginationQuery', () => {
  it('applies defaults when params are omitted', () => {
    const result = resolvePaginationQuery({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({
        page: PAGINATION_DEFAULTS.PAGE,
        pageSize: PAGINATION_DEFAULTS.PAGE_SIZE,
      });
    }
  });

  it('caps pageSize via schema maximum', () => {
    const result = resolvePaginationQuery({ pageSize: '250' });
    expect(result.success).toBe(false);
  });
});

describe('PaginationSchema integer bounds (PRC-L359)', () => {
  it.each(['1.5', '0', '-1', 'abc', 'Infinity'])(
    'rejects page=%s with a page field error',
    (page) => {
      const result = validatePaginationQuery({ page });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errors.some((e) => e.field === 'page')).toBe(true);
      }
    },
  );

  it('rejects fractional pageSize', () => {
    const result = validatePaginationQuery({ pageSize: '10.5' });
    expect(result.success).toBe(false);
  });

  it('still accepts integer strings', () => {
    const result = validatePaginationQuery({ page: '2', pageSize: '25' });
    expect(result.success).toBe(true);
    if (result.success && !('skipped' in result)) {
      expect(result.data).toEqual({ page: 2, pageSize: 25 });
    }
  });
});

describe('blank pagination values (PRC-L360)', () => {
  it("validatePaginationQuery: pageSize='' yields the default", () => {
    const result = validatePaginationQuery({ pageSize: '' });
    expect(result.success).toBe(true);
    expect('skipped' in result).toBe(false);
    if (result.success && !('skipped' in result)) {
      expect(result.data).toEqual({
        page: PAGINATION_DEFAULTS.PAGE,
        pageSize: PAGINATION_DEFAULTS.PAGE_SIZE,
      });
    }
  });

  it("resolvePaginationQuery: pageSize='' yields the default", () => {
    const result = resolvePaginationQuery({ pageSize: '', page: '' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({
        page: PAGINATION_DEFAULTS.PAGE,
        pageSize: PAGINATION_DEFAULTS.PAGE_SIZE,
      });
    }
  });

  it('blank page with explicit pageSize still validates pageSize', () => {
    const result = validatePaginationQuery({ page: '', pageSize: '500' });
    expect(result.success).toBe(false);
  });
});

describe('resolveOptInPagination / sliceToPage (topic 11)', () => {
  it('is unpaged when neither page nor pageSize is sent', () => {
    expect(resolveOptInPagination({})).toEqual({ paged: false });
    expect(resolveOptInPagination({ status: 'open' })).toEqual({ paged: false });
  });

  it('pages with defaults when only one parameter is sent', () => {
    expect(resolveOptInPagination({ page: '2' })).toEqual({ paged: true, page: 2, pageSize: 20 });
    expect(resolveOptInPagination({ pageSize: '5' })).toEqual({
      paged: true,
      page: 1,
      pageSize: 5,
    });
  });

  it('rejects pageSize above 100 and non-integers', () => {
    expect(resolveOptInPagination({ pageSize: '101' })).toMatchObject({ paged: 'invalid' });
    expect(resolveOptInPagination({ page: '1.5' })).toMatchObject({ paged: 'invalid' });
  });

  it('slices one page and reports totals over the whole list', () => {
    const rows = Array.from({ length: 7 }, (_, i) => i);
    expect(sliceToPage(rows, 2, 3)).toEqual({
      data: [3, 4, 5],
      meta: { page: 2, pageSize: 3, totalItems: 7, totalPages: 3 },
    });
    expect(sliceToPage(rows, 4, 3).data).toEqual([]);
    expect(sliceToPage([], 1, 3).meta).toEqual({
      page: 1,
      pageSize: 3,
      totalItems: 0,
      totalPages: 0,
    });
  });
});

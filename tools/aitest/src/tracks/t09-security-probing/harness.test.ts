import { describe, expect, it } from 'vitest';
import type { ApiRoute } from '../../foundation/index.js';
import { moduleOf, sampleRoutes } from './harness.js';

function route(method: ApiRoute['method'], path: string): ApiRoute {
  return { method, path, params: [], mutating: method !== 'GET', source: 'openapi' };
}

describe('t09 harness route sampling', () => {
  it('moduleOf extracts the first path segment after /api/v1', () => {
    expect(moduleOf('/api/v1/students/:id')).toBe('students');
    expect(moduleOf('/api/v1/fees/invoices')).toBe('fees');
    expect(moduleOf('/health')).toBe('root');
  });

  it('samples up to N read and N write routes per module', () => {
    const routes: ApiRoute[] = [
      route('GET', '/api/v1/students'),
      route('GET', '/api/v1/students/:id'),
      route('GET', '/api/v1/students/:id/history'),
      route('POST', '/api/v1/students'),
      route('PUT', '/api/v1/students/:id'),
      route('DELETE', '/api/v1/students/:id'),
      route('GET', '/api/v1/fees/invoices'),
      route('POST', '/api/v1/fees/invoices'),
    ];
    const { read, write } = sampleRoutes(routes, 2);
    // students module: 2 reads kept out of 3, fees: 1 read.
    expect(read.filter((r) => r.path.startsWith('/api/v1/students')).length).toBe(2);
    expect(read.filter((r) => r.path.startsWith('/api/v1/fees')).length).toBe(1);
    // students writes: 2 kept out of 3, fees: 1.
    expect(write.filter((r) => r.path.startsWith('/api/v1/students')).length).toBe(2);
    expect(write.filter((r) => r.path.startsWith('/api/v1/fees')).length).toBe(1);
  });
});

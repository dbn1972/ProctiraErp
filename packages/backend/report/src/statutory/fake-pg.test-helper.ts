/**
 * Test-only fake PgQueryable: answers each statement from the first route whose
 * pattern matches its SQL, and records every call so a test can check that the
 * tenant id is bound as $1. Not imported by production code.
 */
import type { PgQueryable } from '@proctira/database';

export interface FakeRoute {
  match: RegExp;
  rows: (values: unknown[]) => unknown[];
}

export interface FakePg extends PgQueryable {
  calls: Array<{ text: string; values: unknown[] }>;
}

export function fakePg(routes: FakeRoute[]): FakePg {
  const calls: FakePg['calls'] = [];
  return {
    calls,
    query: async (text: string, values: unknown[] = []) => {
      calls.push({ text, values });
      const route = routes.find((r) => r.match.test(text));
      return { rows: route ? route.rows(values) : [] };
    },
  };
}

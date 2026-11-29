/**
 * The per-case oracle and the triage paths of the harness: a non-empty 2xx for
 * a foreign/guessed path id is flagged (not passed silently), attacker-side
 * state changes are localised and kept, and triage.csv is written.
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ApiResponse, TenantSnapshot } from '../../foundation/index.js';
import { evaluateResponse } from './expect.js';
import { localiseDiffs, writeTriage } from './harness.js';
import type { LeakIndex } from './leak-detector.js';

const VICTIM = '00000000-0000-4000-8000-00000000a501';
const ATTACKER = '00000000-0000-4000-8000-000000000001';
const FOREIGN_ID = 'ab25a529-838e-59fd-a859-bfde670b1d2b';
const index: LeakIndex = {
  victimTenantId: VICTIM,
  victimSlug: 'sunrise-public-school',
  attackerTenantId: ATTACKER,
  victimStrings: ['Aanya Agarwal'],
};
const res = (status: number, json: unknown): ApiResponse => ({
  status,
  headers: {},
  text: json === undefined ? '' : JSON.stringify(json),
  ...(json === undefined ? {} : { json }),
  ms: 1,
});
const pathCase = {
  idKind: 'foreign' as const,
  sentIds: [],
  position: 'path' as const,
  attackId: FOREIGN_ID,
};

describe('t02 evaluateResponse', () => {
  it('flags a non-empty 2xx for a foreign path id without failing it', () => {
    const e = evaluateResponse(pathCase, res(200, { cleared: true, outstanding: 3 }), index);
    expect(e).toMatchObject({ pass: true, flag: 'unexpected-2xx' });
    expect(e.detail).toMatch(/non-empty body for a foreign path id/);
  });

  it('does not flag an empty 2xx, a query-position id or a refusal', () => {
    expect(
      evaluateResponse(pathCase, res(200, { data: [], total: 0 }), index).flag,
    ).toBeUndefined();
    expect(
      evaluateResponse({ ...pathCase, position: 'query' }, res(200, { data: [{ a: 1 }] }), index)
        .flag,
    ).toBeUndefined();
    expect(evaluateResponse(pathCase, res(404, { error: 'not found' }), index)).toEqual({
      pass: true,
      detail: 'status 404',
    });
  });

  it('fails a victim marker before any flag', () => {
    const e = evaluateResponse(pathCase, res(200, { id: FOREIGN_ID, tenantId: VICTIM }), index);
    expect(e).toMatchObject({ pass: false, failureKind: 'leak' });
    expect(e.flag).toBeUndefined();
  });
});

describe('t02 localiseDiffs', () => {
  const snapOf = (state: Record<string, number>, tenantId: string): TenantSnapshot => ({
    tenantId,
    takenAt: '',
    tables: Object.fromEntries(
      Object.entries(state).map(([t, n]) => [t, { count: n, digest: String(n) }]),
    ),
  });

  it('records attacker-only diffs per route batch', async () => {
    const victim: Record<string, number> = { students: 1 };
    const attacker: Record<string, number> = { notes: 0, students: 2 };
    const batches = [
      ['POST /a', ['a1']],
      ['POST /b', ['b1', 'b2']],
    ] as const;
    const loc = await localiseDiffs(batches, {
      victim: async () => snapOf({ ...victim }, VICTIM),
      attacker: async () => snapOf({ ...attacker }, ATTACKER),
      send: async (cases) => {
        if (cases[0] === 'b1') attacker['notes'] = (attacker['notes'] ?? 0) + 1;
      },
    });
    expect(loc.victim).toEqual([]);
    expect(loc.attacker).toEqual([{ rk: 'POST /b', cases: ['b1', 'b2'], tables: ['notes'] }]);
  });

  it('records victim diffs and skips tenants that were not asked for', async () => {
    const victim: Record<string, number> = { invoices: 1 };
    const loc = await localiseDiffs([['DELETE /x', ['x1']]] as const, {
      victim: async () => snapOf({ ...victim }, VICTIM),
      attacker: null,
      send: async () => {
        victim['invoices'] = 0;
      },
    });
    expect(loc.victim).toEqual([{ rk: 'DELETE /x', cases: ['x1'], tables: ['invoices'] }]);
    expect(loc.attacker).toEqual([]);
  });
});

describe('t02 writeTriage', () => {
  it('writes a CSV with a header even when empty', () => {
    const out = mkdtempSync(join(tmpdir(), 't02-triage-'));
    const file = writeTriage(
      {
        triage: [
          {
            kind: 'unexpected-2xx',
            caseId: 'idor:A->S:GET /x/:id:path.id:foreign',
            route: 'GET /x/:id',
            detail: 'status 200, non-empty body',
            body: '{"a":1,"b":"c, d"}',
          },
        ],
      },
      out,
    );
    expect(readFileSync(file, 'utf8').split('\n')).toEqual([
      'kind,case_id,route,detail,body',
      'unexpected-2xx,idor:A->S:GET /x/:id:path.id:foreign,GET /x/:id,"status 200, non-empty body","{""a"":1,""b"":""c, d""}"',
      '',
    ]);
    const empty = writeTriage({ triage: [] }, mkdtempSync(join(tmpdir(), 't02-triage-')));
    expect(readFileSync(empty, 'utf8')).toBe('kind,case_id,route,detail,body\n');
  });
});

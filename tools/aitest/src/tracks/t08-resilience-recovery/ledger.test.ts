import { describe, expect, it } from 'vitest';

import { gracefulResponse, gracefulSummary, isHang } from './graceful.js';
import {
  authMisreports,
  falseFailures,
  ledgerVerdict,
  sampleEntries,
  statusHistogram,
  unackedMarkers,
  type LedgerEntry,
} from './ledger.js';
import { classifyNetError } from './load.js';
import { outboxVerdict } from './outbox.js';

const e = (marker: string, status: number, o: Partial<LedgerEntry> = {}): LedgerEntry => ({
  marker,
  kind: 'circular',
  gateway: 0,
  phase: 'fault',
  status,
  startedAt: 0,
  ms: 10,
  ...o,
});

describe('ledgerVerdict', () => {
  it('flags an acknowledged marker without a row as lost', () => {
    const v = ledgerVerdict([e('m1', 201), e('m2', 201)], new Map([['m1', 1]]));
    expect(v.acked).toBe(2);
    expect(v.lostAcked).toEqual(['m2']);
    expect(v.duplicates).toEqual([]);
  });

  it('counts a marker once across replays and accepts any 2xx attempt as the ack', () => {
    const v = ledgerVerdict(
      [e('m1', 503), e('m1', 201, { phase: 'replay' }), e('m2', 0, { error: 'refused' })],
      new Map([['m1', 1]]),
    );
    expect(v.writes).toBe(2);
    expect(v.acked).toBe(1);
    expect(v.lostAcked).toEqual([]);
    expect(v.unackedMissing).toEqual(['m2']);
  });

  it('reports duplicates and rows committed without an ack', () => {
    const v = ledgerVerdict(
      [e('m1', 201), e('m2', 0, { error: 'timeout' })],
      new Map([
        ['m1', 2],
        ['m2', 1],
      ]),
    );
    expect(v.duplicates).toEqual([{ marker: 'm1', rows: 2 }]);
    expect(v.committedUnacked).toEqual(['m2']);
    expect(v.unackedMissing).toEqual([]);
  });

  it('unackedMarkers returns the first attempt of each never-acked marker', () => {
    const list = unackedMarkers([e('a', 503), e('a', 0), e('b', 201), e('c', 0), e('b', 503)]);
    expect(list.map((x) => [x.marker, x.status])).toEqual([
      ['a', 503],
      ['c', 0],
    ]);
  });

  it('authMisreports picks 401/403 answers to valid-token writes', () => {
    expect(
      authMisreports([e('a', 401), e('b', 503), e('c', 403), e('d', 201)]).map((x) => x.marker),
    ).toEqual(['a', 'c']);
  });

  it('falseFailures counts committed writes answered 4xx, not 5xx/timeouts or later-acked ones', () => {
    const rows = new Map([
      ['a', 1],
      ['b', 1],
      ['c', 1],
      ['d', 0],
    ]);
    const list = falseFailures(
      [e('a', 401), e('b', 503), e('c', 422), e('c', 201), e('d', 409)],
      rows,
    );
    expect(list.map((x) => x.marker)).toEqual(['a']);
  });

  it('sampleEntries keeps one failed example per kind and status', () => {
    const list = sampleEntries([
      e('a', 503),
      e('b', 503),
      e('c', 201),
      e('d', 0, { error: 'reset' }),
      e('f', 503, { kind: 'fee-invoice' }),
    ]);
    expect(list.map((x) => x.marker)).toEqual(['a', 'd', 'f']);
  });

  it('statusHistogram sorts by count and names transport errors', () => {
    expect(
      statusHistogram([
        { status: 201 },
        { status: 503 },
        { status: 201 },
        { status: 0, error: 'refused' },
      ]),
    ).toBe('201x2 0(refused)x1 503x1');
  });
});

describe('graceful errors', () => {
  it('accepts a JSON 503 without internals', () => {
    expect(
      gracefulResponse({
        status: 503,
        contentType: 'application/json; charset=utf-8',
        body: '{"code":"SERVICE_UNAVAILABLE","message":"Try again shortly","statusCode":503}',
      }).ok,
    ).toBe(true);
  });

  it.each([
    [
      'stack frame',
      '{"message":"boom","stack":"Error: boom\\n    at Pool.connect (/app/node_modules/pg-pool/index.js:45:11)"}',
    ],
    ['driver error code', '{"message":"connect ECONNREFUSED 127.0.0.1:34350"}'],
    ['internal host:port', '{"message":"cannot reach localhost:5432"}'],
    ['connection string', '{"message":"postgresql://proctira_app@db/proctira failed"}'],
    ['ORM or driver message', `{"message":"Can't reach database server at db:5432"}`],
    ['source path', '{"message":"failed in /home/ec2-user/app/src/x.ts"}'],
  ])('rejects a body that leaks a %s', (name, body) => {
    const r = gracefulResponse({ status: 500, contentType: 'application/json', body });
    expect(r.ok).toBe(false);
    expect(r.why).toContain(name);
  });

  it('in development mode ignores only the INTERNAL_ERROR message the error handler keeps on purpose', () => {
    const dev = { devInternalMessages: true };
    const body =
      '{"code":"INTERNAL_ERROR","message":"Connection terminated unexpectedly","statusCode":500}';
    expect(gracefulResponse({ status: 500, contentType: 'application/json', body }).ok).toBe(false);
    expect(gracefulResponse({ status: 500, contentType: 'application/json', body }, dev).ok).toBe(
      true,
    );
    const other =
      '{"code":"DB_DOWN","message":"Connection terminated unexpectedly","statusCode":503}';
    expect(
      gracefulResponse({ status: 503, contentType: 'application/json', body: other }, dev).ok,
    ).toBe(false);
    const stack = '{"code":"INTERNAL_ERROR","message":"x","stack":"at Foo (/app/src/x.ts:1:2)"}';
    expect(
      gracefulResponse({ status: 500, contentType: 'application/json', body: stack }, dev).ok,
    ).toBe(false);
  });

  it('rejects a 5xx that is not JSON, but not a 4xx without internals', () => {
    expect(
      gracefulResponse({ status: 502, contentType: 'text/html', body: '<html>Bad Gateway</html>' })
        .ok,
    ).toBe(false);
    expect(
      gracefulResponse({ status: 500, contentType: 'application/json', body: 'not json' }).ok,
    ).toBe(false);
    expect(gracefulResponse({ status: 409, contentType: 'text/plain', body: 'conflict' }).ok).toBe(
      true,
    );
  });

  it('a timeout is a hang; refused connections count only on gateways meant to serve', () => {
    expect(isHang({ status: 0, error: 'timeout' })).toBe(true);
    expect(isHang({ status: 503 })).toBe(false);
    const s = gracefulSummary(
      [
        e('a', 0, { error: 'refused', gateway: 1 }),
        e('b', 0, { error: 'timeout', gateway: 0, ms: 15_000 }),
        e('c', 201, { gateway: 0 }),
        e('d', 500, {
          gateway: 0,
          contentType: 'application/json',
          bodySnippet: '{"message":"connect ECONNRESET"}',
        }),
      ],
      new Set([0]),
    );
    expect(s.checked).toBe(3);
    expect(s.hangs).toBe(1);
    expect(s.bad.map((b) => b.marker)).toEqual(['b', 'd']);
  });
});

describe('classifyNetError', () => {
  it('maps fetch failures to timeout / refused / reset / other', () => {
    expect(classifyNetError(Object.assign(new Error('t'), { name: 'TimeoutError' }))).toBe(
      'timeout',
    );
    expect(
      classifyNetError(
        Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }),
      ),
    ).toBe('refused');
    expect(
      classifyNetError(
        Object.assign(new TypeError('fetch failed'), {
          cause: { code: 'UND_ERR_SOCKET', message: 'other side closed' },
        }),
      ),
    ).toBe('reset');
    expect(classifyNetError(new Error('weird'))).toBe('other');
  });
});

describe('outboxVerdict', () => {
  it('separates published, failed, pending, undelivered and duplicate deliveries', () => {
    const v = outboxVerdict(
      ['a', 'b', 'c', 'd'],
      [
        { id: 'a', status: 'published', attempts: 1, last_error: null },
        { id: 'b', status: 'published', attempts: 3, last_error: null },
        { id: 'c', status: 'failed', attempts: 10, last_error: 'not connected' },
        { id: 'd', status: 'processing', attempts: 2, last_error: null },
      ],
      ['a', 'b', 'b', 'x'],
    );
    expect(v.published).toBe(2);
    expect(v.failed.map((r) => r.id)).toEqual(['c']);
    expect(v.stillPending.map((r) => r.id)).toEqual(['d']);
    expect(v.notDelivered).toEqual(['c', 'd']);
    expect(v.duplicateDeliveries).toBe(1);
  });
});

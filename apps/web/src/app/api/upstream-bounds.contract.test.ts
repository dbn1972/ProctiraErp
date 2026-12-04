/**
 * @vitest-environment node
 *
 * PRC-M134: every direct upstream `fetch` in an `app/api` route handler is bounded by a
 * timeout, and the download proxies do not buffer a whole non-ok upstream body.
 *
 * The static half reads every `route.ts` under `app/api` and checks each direct `fetch(`
 * call carries a `signal`. Calls through `proxyToGateway` / `fetchFromGateway` are not
 * direct and already apply `AbortSignal.timeout`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const API_DIR = __dirname;

function routeFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) routeFiles(full, out);
    else if (entry === 'route.ts') out.push(full);
  }
  return out;
}

/** Text of each direct `fetch(...)` call, from `fetch(` to its matching `)`. */
export function directFetchCalls(source: string): string[] {
  const calls: string[] = [];
  const pattern = /(^|[^A-Za-z0-9_.$])fetch\(/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const start = match.index + match[1]!.length;
    let depth = 0;
    let end = start + 'fetch'.length;
    for (; end < source.length; end += 1) {
      const ch = source[end];
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    calls.push(source.slice(start, end + 1));
  }
  return calls;
}

describe('PRC-M134: route-handler upstream calls are bounded', () => {
  it('finds direct fetch calls (guards the scanner)', () => {
    expect(directFetchCalls('await fetch(url, { signal: s })')).toHaveLength(1);
    expect(directFetchCalls('await fetchFromGateway(path)')).toHaveLength(0);
    expect(directFetchCalls('await safeFetch(path)')).toHaveLength(0);
    const total = routeFiles(API_DIR).reduce(
      (n, file) => n + directFetchCalls(readFileSync(file, 'utf8')).length,
      0,
    );
    expect(total).toBeGreaterThan(10);
  });

  it('passes a timeout signal on every direct fetch', () => {
    const unbounded: string[] = [];
    for (const file of routeFiles(API_DIR)) {
      for (const call of directFetchCalls(readFileSync(file, 'utf8'))) {
        if (!/\bsignal\b/.test(call)) unbounded.push(relative(API_DIR, file));
      }
    }
    expect(unbounded).toEqual([]);
  });

  it('passes non-ok upstream bodies on through readTextCapped, not .text()', () => {
    const whole: string[] = [];
    for (const file of routeFiles(API_DIR)) {
      if (/const body = await \w+\.text\(\)/.test(readFileSync(file, 'utf8'))) {
        whole.push(relative(API_DIR, file));
      }
    }
    expect(whole).toEqual([]);
  });
});

const getSessionContext = vi.fn();
vi.mock('@/lib/api/gateway', () => ({
  GATEWAY_BASE_URL: 'http://gateway.test',
  GATEWAY_API_PREFIX: '/api/v1',
  getSessionContext: () => getSessionContext(),
}));

const ORIGINAL_FETCH = global.fetch;
const STUDENT = '0b6f1e9c-5a43-4c4e-9d0a-1f2e3d4c5b6a';

/** A stream of `chunks` chunks of `size` bytes, counting how many were pulled. */
function countingStream(chunks: number, size: number): { body: ReadableStream; pulled(): number } {
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= chunks) {
        controller.close();
        return;
      }
      pulled += 1;
      controller.enqueue(new Uint8Array(size).fill(0x61));
    },
  });
  return { body, pulled: () => pulled };
}

describe('PRC-M134: id-card download proxy', () => {
  beforeEach(() => {
    getSessionContext.mockResolvedValue({ tenantId: 't-1', accessToken: 'tok' });
  });
  afterEach(() => {
    global.fetch = ORIGINAL_FETCH;
    vi.restoreAllMocks();
  });

  it('answers 504 when the gateway does not respond in time', async () => {
    global.fetch = vi.fn((_url: unknown, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return Promise.reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
    }) as typeof fetch;
    const { GET } = await import('./students/[id]/id-card/route');
    const res = await GET(new Request('http://web.test'), {
      params: Promise.resolve({ id: STUDENT }),
    });
    expect(res.status).toBe(504);
    expect(await res.json()).toMatchObject({ code: 'UPSTREAM_TIMEOUT' });
  });

  it('does not read a whole oversized error body', async () => {
    // 200 chunks of 16 KiB = 3.2 MiB; the cap is 64 KiB, so at most 5 chunks are needed.
    const stream = countingStream(200, 16 * 1024);
    global.fetch = vi.fn(async () => new Response(stream.body, { status: 500 })) as typeof fetch;
    const { GET } = await import('./students/[id]/id-card/route');
    const res = await GET(new Request('http://web.test'), {
      params: Promise.resolve({ id: STUDENT }),
    });
    expect(res.status).toBe(500);
    expect((await res.text()).length).toBeLessThanOrEqual(64 * 1024);
    expect(stream.pulled()).toBeLessThanOrEqual(6);
  });
});

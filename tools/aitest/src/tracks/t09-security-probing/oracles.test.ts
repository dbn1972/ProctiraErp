import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { ResultsRecorder, type ApiResponse } from '../../foundation/index.js';

import { gitleaksVerdict } from './gitleaks-verdict.js';
import {
  inconclusiveReason,
  isSessionEnding,
  paced,
  ReachTally,
  recordReach,
  retryDelayMs,
} from './harness.js';
import { evaluate } from './injection.js';
import { classify } from './jwt.js';
import type { Payload } from './payloads.js';
import { lockoutVerdict } from './ratelimit.js';
import { idpHonoursNextHop, judgeRedirect } from './redirect-payloads.js';
import { classifyUpload } from './uploads.js';

const outDir = mkdtempSync(join(tmpdir(), 'aitt09-oracles-'));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const newRecorder = () => new ResultsRecorder(outDir, 't09-test', { pending: new Map() });

function res(status: number, o: Partial<ApiResponse> = {}): ApiResponse {
  return { status, headers: {}, text: '', ms: 5, ...o };
}

const sqlPayload: Payload = { id: 'sql-or-1-1', cls: 'sql', value: "' OR 1=1--" };
const sleepPayload: Payload = { id: 'sql-pgsleep', cls: 'sql-sleep', value: 'x', sleepSeconds: 3 };

describe('t09 reach accounting', () => {
  it('auth, RBAC, limiter and transport answers are inconclusive', () => {
    for (const s of [0, 401, 403, 429]) expect(inconclusiveReason(s)).toBeDefined();
    for (const s of [200, 201, 400, 404, 413, 422, 431, 500]) {
      expect(inconclusiveReason(s)).toBeUndefined();
    }
  });

  it('recordReach fails a phase where too few probes reached a handler', () => {
    const r = newRecorder();
    const low = new ReachTally();
    for (const s of [401, 401, 401, 200]) low.add(s);
    const high = new ReachTally();
    for (const s of [200, 404, 400, 429]) high.add(s);
    recordReach(r, 'low', low);
    recordReach(r, 'high', high);
    recordReach(r, 'empty', new ReachTally());
    const out = Object.fromEntries(r.summary().cases.map((c) => [c.caseId, c.outcome]));
    expect(out).toEqual({
      'sec:low:reached-handler': 'fail',
      'sec:high:reached-handler': 'pass',
      'sec:empty:reached-handler': 'fail',
    });
  });

  it('retryDelayMs reads Retry-After, then X-RateLimit-Reset, capped', () => {
    expect(retryDelayMs({ 'retry-after': '2' })).toBe(2250);
    expect(retryDelayMs({ 'x-ratelimit-reset': '10' })).toBe(10250);
    expect(retryDelayMs({ 'retry-after': '600' })).toBe(65250);
    expect(retryDelayMs({})).toBe(60_000);
  });

  it('paced retries a 429 and returns the handler answer', async () => {
    const answers = [429, 429, 200];
    let calls = 0;
    const out = await paced(async () => {
      const status = answers[calls++] ?? 200;
      return { status, headers: { 'retry-after': '0' } };
    });
    expect(out.status).toBe(200);
    expect(calls).toBe(3);
  });

  it('paced gives up after the retries and returns the 429', async () => {
    let calls = 0;
    const out = await paced(async () => {
      calls++;
      return { status: 429, headers: { 'retry-after': '0' } };
    }, 2);
    expect(out.status).toBe(429);
    expect(calls).toBe(3);
  });
});

describe('t09 injection oracle', () => {
  it('a refusal at the auth or limiter layer is a skip, not a pass', () => {
    for (const s of [401, 403, 429, 0]) expect(evaluate(sqlPayload, res(s)).ok).toBe('skip');
  });

  it('a handler answer without effect passes; a crash or slow sleep fails', () => {
    expect(evaluate(sqlPayload, res(400)).ok).toBe(true);
    expect(evaluate(sqlPayload, res(404)).ok).toBe(true);
    expect(evaluate(sqlPayload, res(500))).toMatchObject({ ok: false, finding: true });
    expect(evaluate(sleepPayload, res(200, { ms: 3100 }))).toMatchObject({ ok: false });
    expect(evaluate(sleepPayload, res(401, { ms: 3100 })).ok).toBe('skip');
  });
});

describe('t09 upload oracle', () => {
  it('auth-layer and limiter answers are skips', () => {
    for (const s of [401, 403, 429, 0]) expect(classifyUpload(s, '').ok).toBe('skip');
  });

  it('handler rejection passes; crash and traversal echo fail', () => {
    expect(classifyUpload(400, '').ok).toBe(true);
    expect(classifyUpload(413, '').ok).toBe(true);
    expect(classifyUpload(201, '{"key":"abc"}', '../').ok).toBe(true);
    expect(classifyUpload(502, '').ok).toBe(false);
    expect(classifyUpload(201, '{"key":"../../etc/passwd"}', '../')).toMatchObject({
      ok: false,
      echoesTraversal: true,
    });
  });
});

describe('t09 JWT tamper oracle', () => {
  const v = { name: 'wrong-iss', why: 'test' };
  it('only 401/403 count as a refusal', () => {
    expect(classify(v, { status: 401 }).ok).toBe(true);
    expect(classify(v, { status: 403 }).ok).toBe(true);
    for (const s of [200, 400, 404, 431, 500]) expect(classify(v, { status: s }).ok).toBe(false);
  });

  it('the oversized token may also be refused by the HTTP parser', () => {
    const big = { name: 'oversized-claims', why: 'test' };
    expect(classify(big, { status: 431 }).ok).toBe(true);
    expect(classify(big, { status: 413 }).ok).toBe(true);
    expect(classify(big, { status: 404 }).ok).toBe(false);
  });
});

describe('t09 lockout oracle', () => {
  it('fails when the correct password still works after the wrong attempts', () => {
    expect(lockoutVerdict([400, 400, 400], { ok: true }).ok).toBe(false);
  });

  it('passes when the correct password is refused', () => {
    expect(lockoutVerdict([401, 401], { ok: false, error: 'invalid_grant' }).ok).toBe(true);
  });

  it('is inconclusive when no wrong attempt was refused', () => {
    expect(lockoutVerdict([0, 0, 0], { ok: true }).ok).toBe('skip');
  });
});

describe('t09 redirect oracle', () => {
  const gw = 'http://127.0.0.1:34900';
  const idp = 'http://127.0.0.1:34907';
  const evil = 'https://evil.test';

  it('session-ending routes are recognised (kept out of the sample)', () => {
    expect(isSessionEnding('/api/v1/auth/logout')).toBe(true);
    expect(isSessionEnding('/api/v1/auth/login')).toBe(false);
  });

  it('a Keycloak bounce with a server-chosen next hop is safe', () => {
    const loc = `${idp}/realms/proctira/protocol/openid-connect/auth?client_id=g&redirect_uri=${encodeURIComponent(`${gw}/api/v1/auth/callback`)}`;
    expect(judgeRedirect(loc, gw, evil, [idp]).kind).toBe('safe');
  });

  it('a Keycloak bounce that forwards the probe asks the IdP', () => {
    const loc = `${idp}/realms/proctira/protocol/openid-connect/logout?client_id=g&post_logout_redirect_uri=${encodeURIComponent(evil)}`;
    expect(judgeRedirect(loc, gw, evil, [idp])).toEqual({ kind: 'ask-idp', nextHop: evil });
  });

  it('any other origin is unsafe, same origin is safe', () => {
    expect(judgeRedirect(evil, gw, evil, [idp]).kind).toBe('unsafe');
    expect(judgeRedirect(`${idp}/x`, gw, evil, []).kind).toBe('unsafe');
    expect(judgeRedirect('/dashboard', gw, evil, [idp]).kind).toBe('safe');
  });

  it('the IdP honours a forwarded target unless it refuses it', () => {
    expect(idpHonoursNextHop(400, undefined, 'Invalid redirect uri', evil)).toBe(false);
    expect(idpHonoursNextHop(200, undefined, 'Invalid parameter: redirect_uri', evil)).toBe(false);
    expect(idpHonoursNextHop(200, undefined, 'Do you want to log out?', evil)).toBe(true);
    expect(idpHonoursNextHop(302, `${evil}/x`, '', evil)).toBe(true);
    expect(idpHonoursNextHop(302, `${idp}/login?next=${evil}`, '', evil)).toBe(false);
  });
});

describe('t09 gitleaks verdict', () => {
  it('a missing or unparsable report is a failed scan, never 0 findings', () => {
    expect(gitleaksVerdict({ status: 0 }, undefined)).toMatchObject({ ran: true, failed: true });
    expect(gitleaksVerdict({ status: 1 }, '{oops')).toMatchObject({ ran: true, failed: true });
    expect(gitleaksVerdict({ status: 0 }, '{}')).toMatchObject({ ran: true, failed: true });
  });

  it('no docker is a skip; a JSON array report is the result', () => {
    expect(gitleaksVerdict({ error: 'ENOENT', status: null }, undefined).ran).toBe(false);
    const ok = gitleaksVerdict({ status: 1 }, '[{"RuleID":"x","File":"a.ts"}]');
    expect(ok).toMatchObject({ ran: true, note: 'exit 1' });
    expect(ok.failed).toBeUndefined();
    expect(ok.findings).toHaveLength(1);
  });
});

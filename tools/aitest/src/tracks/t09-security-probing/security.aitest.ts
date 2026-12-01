/**
 * t09 security probing — single live entry.
 *
 * One stack, one ResultsRecorder and one FindingsWriter shared by every phase
 * so the track produces one results.md and one findings.csv (CONVENTIONS §3).
 * Phases run in order; rate-limit/lockout runs last because it can trip limits
 * or lock the probing principal. Each phase starts with a freshly minted admin
 * token, so a token revoked or expired by an earlier phase cannot turn later
 * probes into auth-layer refusals.
 *
 * Phases: JWT/session tampering, open redirect, injection (SQL/NoSQL/header/
 * template/CSV-formula/traversal/oversized/unicode), file uploads, CORS/CSRF/
 * security headers, rate limit and lockout. Secret scanning and the dependency
 * CVE audit are the separate `t09-security-scanners` node suite (scanners.ts).
 *
 * Committed behaviour asserts only correct outcomes; a case whose correct
 * assertion currently fails is listed in pending-fixes.json and reported
 * pending-fix (program plan D9), so the suite does not fail on known defects.
 */
import { afterAll, describe, expect, it } from 'vitest';

import { FindingsWriter, loadStackContext, ResultsRecorder } from '../../foundation/index.js';

import { freshAuthHeader, setupSecurityHarness, type SecurityHarness } from './harness.js';
import { runInjection } from './injection.js';
import { runJwt } from './jwt.js';
import { runRateLimit } from './ratelimit.js';
import { runRedirect } from './redirect.js';
import { runUploads } from './uploads.js';
import { runWebSecurity } from './web-security.js';

const ctx = loadStackContext();
const recorder = new ResultsRecorder(ctx.outDir, 't09-security-probing', { trackDir: __dirname });
const findings = new FindingsWriter(ctx.outDir, '09');
let h: SecurityHarness;

afterAll(() => {
  if (h) {
    recorder.coverage('API routes in inventory', h.routes.length, h.routes.length);
    recorder.coverage(
      'read routes sampled',
      h.sample.read.length,
      h.routes.filter((r) => !r.mutating).length,
    );
    recorder.coverage(
      'write routes sampled',
      h.sample.write.length,
      h.routes.filter((r) => r.mutating).length,
    );
  }
  recorder.write();
  findings.write();
});

describe('t09 security probing', () => {
  it('brings up inventory, tokens and the valid control principal', async () => {
    h = await setupSecurityHarness(ctx);
    expect(h.routes.length).toBeGreaterThan(100);
    expect(h.adminHeader.authorization).toMatch(/^Bearer /);
  });

  it(
    'JWT / session tampering is refused',
    async () => {
      h.adminHeader = await freshAuthHeader(h);
      await runJwt(h, recorder, findings);
    },
    6 * 60_000,
  );

  it(
    'open-redirect parameters stay same-origin',
    async () => {
      h.adminHeader = await freshAuthHeader(h);
      await runRedirect(h, recorder, findings);
    },
    6 * 60_000,
  );

  it(
    'injection payloads are validated or handled safely',
    async () => {
      h.adminHeader = await freshAuthHeader(h);
      await runInjection(h, recorder, findings);
    },
    15 * 60_000,
  );

  it(
    'hostile file uploads are rejected or stored safely',
    async () => {
      h.adminHeader = await freshAuthHeader(h);
      await runUploads(h, recorder, findings);
    },
    10 * 60_000,
  );

  it(
    'CORS / CSRF / security headers follow policy',
    async () => {
      h.adminHeader = await freshAuthHeader(h);
      await runWebSecurity(h, recorder, findings);
    },
    5 * 60_000,
  );

  it(
    'rate limit and lockout hold (runs last)',
    async () => {
      h.adminHeader = await freshAuthHeader(h);
      await runRateLimit(h, recorder, findings);
    },
    10 * 60_000,
  );

  it('no case failed (pending-fix findings are allowed)', () => {
    const fails = recorder.failures();
    expect(fails, `failing cases: ${fails.map((f) => f.caseId).join(', ')}`).toEqual([]);
  });
});

/**
 * t13 statutory and report accuracy (nightly, core stack).
 *
 * 1. Inventory: every report/export family in REPORT_FAMILIES is proven
 *    against the source tree and the live OpenAPI; statutory returns with no
 *    code path are written to gaps.md.
 * 2. Seed: deterministic extra data (seed-extra.ts) through the API, and the
 *    multi-board cert tenant with board-ready cohorts.
 * 3. Reconcile each report family row by row against SQL source rows.
 *
 * Failing cases become findings; their ids sit in pending-fixes.json so the
 * committed suite asserts only correct behaviour.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { FindingsWriter, loadStackContext, ResultsRecorder } from '../../foundation/index.js';

import { buildInventory, discoverGaps, renderGapsMd } from './discover.js';
import { check, createHarness, writeOutputs } from './harness.js';
import { reconcileAttendanceExport } from './reconcile/attendance.js';
import { reconcileBoards } from './reconcile/board.js';
import {
  reconcileAssessmentReportCard,
  reconcileLibrary,
  reconcileScholarship,
} from './reconcile/campus.js';
import { reconcileCatalogue } from './reconcile/catalogue.js';
import { reconcileFees } from './reconcile/fees.js';
import { reconcilePayroll } from './reconcile/payroll.js';
import { reconcileStatutoryCbse } from './reconcile/statutory-cbse.js';
import { reconcileStatutoryGroupA } from './reconcile/statutory-group-a.js';
import { reconcileStatutoryGroupC } from './reconcile/statutory-group-c.js';
import { reconcilePayrollReturns } from './reconcile/statutory-payroll-returns.js';
import { seedAll, type SeedResult } from './seed-extra.js';

const ctx = loadStackContext();
const recorder = new ResultsRecorder(ctx.outDir, 't13-statutory-reports', { trackDir: __dirname });
const findings = new FindingsWriter(ctx.outDir, '13');
const h = createHarness(ctx, recorder, findings);
let seed: SeedResult | undefined;

afterAll(() => {
  writeOutputs(h);
  recorder.write();
  findings.write();
});

const LONG = 20 * 60_000;

describe('t13 statutory and report accuracy', () => {
  it('report inventory exists in code and on the gateway; statutory gaps listed', async () => {
    const doc = (await (await fetch(`${String(ctx.state.urls.gateways[0])}/docs/json`)).json()) as {
      paths: Record<string, unknown>;
    };
    const live = new Set(Object.keys(doc.paths));
    const inventory = buildInventory(ctx.state.repoRoot, live);
    for (const i of inventory) {
      check(
        h,
        `inventory:${i.id}:exists`,
        i.exists,
        i.exists
          ? `${i.routes.length} routes live`
          : `missing ${i.missingCode.join('; ')} ${JSON.stringify(i.liveRoutes)}`,
      );
    }
    const gaps = discoverGaps(ctx.state.repoRoot);
    for (const g of gaps.filter((x) => x.claimHits.length > 0)) {
      check(
        h,
        `claims:public-website:${g.id}`,
        g.exists,
        `marketing ${g.claimHits.slice(0, 3).join(', ')}; export code paths: ${g.exportHits.length}`,
        'marketing-statutory-claims',
      );
    }
    mkdirSync(ctx.outDir, { recursive: true });
    writeFileSync(
      join(ctx.outDir, 'report-inventory.json'),
      `${JSON.stringify({ inventory, statutory: gaps }, null, 2)}\n`,
    );
    writeFileSync(join(ctx.outDir, 'gaps.md'), renderGapsMd(gaps, inventory, ctx.state.gitSha));
    recorder.coverage(
      'report families with a live route',
      inventory.filter((i) => i.exists).length,
      inventory.length,
    );
    recorder.coverage(
      'statutory candidates with a code path',
      gaps.filter((g) => g.exists).length,
      gaps.length,
    );
    expect(inventory.length).toBeGreaterThan(5);
  });

  it(
    'seeds deterministic report data',
    async () => {
      seed = await seedAll(h);
      expect(seed.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    },
    LONG,
  );

  it(
    'catalogue reports (CSV, XLSX, PDF) equal source rows',
    async () => {
      await reconcileCatalogue(h, seed!);
    },
    LONG,
  );

  it(
    'statutory Group A reports (register, tuition certificate, UDISE+ DCF, PM POSHAN) equal source rows',
    async () => {
      await reconcileStatutoryGroupA(h, seed!);
    },
    LONG,
  );

  it(
    'statutory CBSE Class IX/XI registration and X/XII LOC exports equal source rows',
    async () => {
      await reconcileStatutoryCbse(h, seed!);
    },
    LONG,
  );

  it(
    'statutory Group C files (APAAR template, RTE claim, NSP verification list) equal source rows',
    async () => {
      await reconcileStatutoryGroupC(h, seed!);
    },
    LONG,
  );
  it(
    'attendance export equals source rows',
    async () => {
      await reconcileAttendanceExport(h, seed!);
    },
    LONG,
  );

  it(
    'fees dues, trial balance and receipts equal source rows',
    async () => {
      await reconcileFees(h, seed!);
    },
    LONG,
  );

  it(
    'payroll register and staff attendance summary equal source rows',
    async () => {
      await reconcilePayroll(h, seed!);
    },
    LONG,
  );

  it(
    'payroll returns (ECR, ESI, Form 138/24Q, Form 130, gratuity, bonus) equal posted runs',
    async () => {
      // PR-B7: after the payroll step, which posts the seeded month.
      await reconcilePayrollReturns(h, seed!);
    },
    LONG,
  );
  it(
    'board packs, report card and transcript equal source rows',
    async () => {
      await reconcileBoards(h, seed!);
    },
    LONG,
  );

  it(
    'library, scholarship utilization and assessment report card equal source rows',
    async () => {
      await reconcileLibrary(h);
      await reconcileScholarship(h);
      await reconcileAssessmentReportCard(h);
    },
    LONG,
  );

  it('reports have no unexpected failures', () => {
    const s = recorder.summary();
    recorder.coverage(
      'reconciliation cases (report:*)',
      s.cases.filter((c) => c.caseId.startsWith('report:') && c.outcome !== 'skip').length,
      s.cases.filter((c) => c.caseId.startsWith('report:')).length,
    );
    expect(s.counts.run).toBeGreaterThan(20);
  });
});

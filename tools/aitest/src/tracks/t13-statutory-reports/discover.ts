/**
 * Report inventory and statutory gap discovery.
 *
 * REPORT_FAMILIES lists every report/export the code serves (found by reading
 * the route registrations); `buildInventory` proves each one against the source
 * tree (file + route string present) and, when given, the live OpenAPI paths.
 * STATUTORY_CANDIDATES lists Indian school statutory and board returns; a
 * candidate exists only when an export/generator term matches non-test source
 * code. Data-capture fields (e.g. a UDISE code input) and marketing pages are
 * reported separately so a field or a claim is never mistaken for a report.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export interface ReportFamily {
  id: string;
  name: string;
  /** Statutory / board submission (true) or operational report (false). */
  statutory: boolean;
  module: string;
  /** Gateway routes (OpenAPI form, `{param}`). */
  routes: string[];
  /** Source files that must exist and contain `marker`. */
  code: Array<{ file: string; marker: string }>;
  /** Output formats served. */
  formats: string[];
  /** Case-id prefix of the reconciliation in the live suite. */
  reconciledBy: string;
}

export const REPORT_FAMILIES: readonly ReportFamily[] = [
  {
    id: 'catalogue',
    name: 'Report catalogue: students roster, attendance summary, fee dues, enrolment by grade, exam results',
    statutory: false,
    module: 'report',
    routes: [
      '/api/v1/reports/generate',
      '/api/v1/reports/artifacts/{id}/download',
      '/api/v1/reports/catalogue',
    ],
    code: [
      { file: 'packages/backend/report/src/catalogue.ts', marker: "'students_roster'" },
      { file: 'packages/backend/report/src/providers.ts', marker: 'loadExamResults' },
      { file: 'packages/backend/report/src/generators.ts', marker: 'generateXlsx' },
    ],
    formats: ['CSV', 'XLSX', 'PDF'],
    reconciledBy: 'report:catalogue:',
  },
  {
    id: 'attendance-export',
    name: 'Attendance report export (student, class, institution scope)',
    statutory: false,
    module: 'attendance',
    routes: ['/api/v1/attendance/reports/export'],
    code: [{ file: 'packages/backend/attendance/src/routes.ts', marker: '/reports/export' }],
    formats: ['JSON'],
    reconciledBy: 'report:attendance-export:',
  },
  {
    id: 'fees-dues',
    name: 'Fee dues report (by class, by status, overdue list)',
    statutory: false,
    module: 'fees',
    routes: ['/api/v1/fees/reports/dues'],
    code: [{ file: 'packages/backend/fees/src/fees-plugin.ts', marker: '/reports/dues' }],
    formats: ['JSON', 'CSV'],
    reconciledBy: 'report:fees-dues:',
  },
  {
    id: 'fees-trial-balance',
    name: 'Fees ledger trial balance',
    statutory: false,
    module: 'fees',
    routes: ['/api/v1/fees/ledger/trial-balance'],
    code: [{ file: 'packages/backend/fees/src/fees-plugin.ts', marker: '/ledger/trial-balance' }],
    formats: ['JSON'],
    reconciledBy: 'report:fees-trial-balance:',
  },
  {
    id: 'fees-receipts',
    name: 'Fee receipts register',
    statutory: false,
    module: 'fees',
    routes: ['/api/v1/fees/receipts'],
    code: [{ file: 'packages/backend/fees/src/fees-plugin.ts', marker: '/receipts`' }],
    formats: ['JSON'],
    reconciledBy: 'report:fees-receipts:',
  },
  {
    id: 'scholarship-utilization',
    name: 'Scholarship utilization report',
    statutory: false,
    module: 'scholarship',
    routes: ['/api/v1/scholarships/reports/utilization'],
    code: [{ file: 'packages/backend/scholarship/src/routes.ts', marker: 'reports/utilization' }],
    formats: ['JSON'],
    reconciledBy: 'report:scholarship-utilization:',
  },
  {
    id: 'payroll-export',
    name: 'Payroll register export (gross, LOP deductions, net)',
    statutory: false,
    module: 'staff',
    routes: ['/api/v1/staff/payroll/export'],
    code: [
      { file: 'packages/backend/staff/src/hr-routes.ts', marker: '/payroll/export' },
      { file: 'packages/backend/staff/src/payroll-compute.ts', marker: 'lossOfPayDeductionCents' },
    ],
    formats: ['JSON', 'CSV'],
    reconciledBy: 'report:payroll:',
  },
  {
    // PR-B6: EPF, ESI, PT and TDS on the payroll register (needs CA verification).
    id: 'payroll-statutory',
    name: 'Payroll statutory deductions (EPF, ESI, PT, TDS) and statutory settings',
    statutory: true,
    module: 'staff',
    routes: ['/api/v1/staff/payroll/statutory-settings'],
    code: [
      {
        file: 'packages/backend/staff/src/statutory/statutory-routes.ts',
        marker: '/payroll/statutory-settings',
      },
      {
        file: 'packages/backend/staff/src/statutory/payroll-statutory.ts',
        marker: 'computeRowStatutory',
      },
    ],
    formats: ['JSON', 'CSV'],
    reconciledBy: 'report:payroll:statutory:',
  },
  // PR-B7: payroll returns from posted runs (needs CA verification; format unverified).
  {
    id: 'statutory-epf-ecr',
    name: 'EPF ECR monthly member file (format unverified against official spec)',
    statutory: true,
    module: 'staff',
    routes: [
      '/api/v1/staff/payroll-returns/epf-ecr',
      '/api/v1/staff/payroll-returns/epf-ecr/summary',
    ],
    code: [
      {
        file: 'packages/backend/staff/src/statutory/returns/returns-routes.ts',
        marker: '/payroll-returns/${kind}',
      },
      { file: 'packages/backend/staff/src/statutory/returns/epf-ecr.ts', marker: 'buildEpfEcr' },
    ],
    formats: ['TXT', 'JSON'],
    reconciledBy: 'report:statutory:epf-ecr:',
  },
  {
    id: 'statutory-esi-contribution',
    name: 'ESI monthly contribution sheet (format unverified against official spec)',
    statutory: true,
    module: 'staff',
    routes: [
      '/api/v1/staff/payroll-returns/esi-contribution',
      '/api/v1/staff/payroll-returns/esi-contribution/summary',
    ],
    code: [
      {
        file: 'packages/backend/staff/src/statutory/returns/returns-routes.ts',
        marker: '/payroll-returns/${kind}',
      },
      {
        file: 'packages/backend/staff/src/statutory/returns/esi-contribution.ts',
        marker: 'buildEsiContribution',
      },
    ],
    formats: ['XLSX', 'JSON'],
    reconciledBy: 'report:statutory:esi:',
  },
  {
    id: 'statutory-tds-quarterly',
    name: 'TDS on salary quarterly data, Form 138 / Form 24Q (not an FVU file)',
    statutory: true,
    module: 'staff',
    routes: [
      '/api/v1/staff/payroll-returns/tds-quarterly',
      '/api/v1/staff/payroll-returns/tds-quarterly/summary',
    ],
    code: [
      {
        file: 'packages/backend/staff/src/statutory/returns/returns-routes.ts',
        marker: '/payroll-returns/${kind}',
      },
      {
        file: 'packages/backend/staff/src/statutory/returns/tds-quarterly.ts',
        marker: 'buildTdsDeductees',
      },
    ],
    formats: ['XLSX', 'JSON'],
    reconciledBy: 'report:statutory:tds-quarterly:',
  },
  {
    id: 'statutory-form130',
    name: 'Form 130 / Form 16 Part B (salary and tax figures)',
    statutory: true,
    module: 'staff',
    routes: [
      '/api/v1/staff/payroll-returns/form-130-part-b',
      '/api/v1/staff/payroll-returns/form-130-part-b/summary',
    ],
    code: [
      {
        file: 'packages/backend/staff/src/statutory/returns/returns-routes.ts',
        marker: '/payroll-returns/${kind}',
      },
      {
        file: 'packages/backend/staff/src/statutory/returns/form130-part-b.ts',
        marker: 'buildForm130PartB',
      },
    ],
    formats: ['PDF', 'JSON'],
    reconciledBy: 'report:statutory:form130:',
  },
  {
    id: 'statutory-gratuity',
    name: 'Gratuity provision register (liability estimate)',
    statutory: true,
    module: 'staff',
    routes: [
      '/api/v1/staff/payroll-returns/gratuity-provision',
      '/api/v1/staff/payroll-returns/gratuity-provision/summary',
    ],
    code: [
      {
        file: 'packages/backend/staff/src/statutory/returns/returns-routes.ts',
        marker: '/payroll-returns/${kind}',
      },
      {
        file: 'packages/backend/staff/src/statutory/returns/gratuity.ts',
        marker: 'computeGratuity',
      },
    ],
    formats: ['XLSX', 'JSON'],
    reconciledBy: 'report:statutory:gratuity:',
  },
  {
    id: 'statutory-bonus',
    name: 'Bonus register (Payment of Bonus Act)',
    statutory: true,
    module: 'staff',
    routes: [
      '/api/v1/staff/payroll-returns/bonus-register',
      '/api/v1/staff/payroll-returns/bonus-register/summary',
    ],
    code: [
      {
        file: 'packages/backend/staff/src/statutory/returns/returns-routes.ts',
        marker: '/payroll-returns/${kind}',
      },
      { file: 'packages/backend/staff/src/statutory/returns/bonus.ts', marker: 'computeBonus' },
    ],
    formats: ['XLSX', 'JSON'],
    reconciledBy: 'report:statutory:bonus:',
  },
  {
    id: 'staff-attendance-summary',
    name: 'Staff attendance summary (monthly)',
    statutory: false,
    module: 'staff',
    routes: ['/api/v1/staff/attendance/summary'],
    code: [{ file: 'packages/backend/staff/src/hr-routes.ts', marker: '/attendance/summary' }],
    formats: ['JSON'],
    reconciledBy: 'report:staff-attendance-summary:',
  },
  {
    id: 'board-export',
    name: 'Board marksheet and exam results packs (CBSE, ICSE, MH-STATE)',
    statutory: true,
    module: 'gradebook',
    routes: [
      '/api/v1/gradebook/board-exports',
      '/api/v1/gradebook/board-exports/{id}/download',
      '/api/v1/gradebook/board-packs',
    ],
    code: [
      {
        file: 'packages/backend/gradebook/src/board-export-generator.ts',
        marker: 'buildMarksheetCsv',
      },
      { file: 'packages/backend/gradebook/src/board-pack-registry.ts', marker: "'MH-STATE'" },
    ],
    formats: ['CSV', 'JSON', 'HTML', 'pack JSON'],
    reconciledBy: 'report:board:',
  },
  {
    id: 'gradebook-report-card',
    name: 'Gradebook report card (HTML artefact)',
    statutory: false,
    module: 'gradebook',
    routes: ['/api/v1/gradebook/report-cards', '/api/v1/gradebook/report-cards/{id}/download'],
    code: [
      {
        file: 'packages/backend/gradebook/src/gradebook-service.ts',
        marker: 'createReportCardJob',
      },
    ],
    formats: ['HTML'],
    reconciledBy: 'report:report-card:',
  },
  {
    id: 'transcript',
    name: 'Signed transcript',
    statutory: false,
    module: 'gradebook',
    routes: ['/api/v1/gradebook/transcripts/issue', '/api/v1/gradebook/transcripts/{id}/download'],
    code: [{ file: 'packages/backend/gradebook/src/transcript-artifact.ts', marker: 'export' }],
    formats: ['JSON', 'HTML'],
    reconciledBy: 'report:transcript:',
  },
  {
    id: 'assessment-report-card',
    name: 'Assessment report card PDF (templates, jobs, worker)',
    statutory: false,
    module: 'assessment',
    routes: ['/api/v1/report-cards/generate', '/api/v1/report-cards/jobs/{jobId}/download'],
    code: [
      { file: 'packages/backend/assessment/src/report-card-pdf-generator.ts', marker: 'export' },
    ],
    formats: ['PDF'],
    reconciledBy: 'report:assessment-report-card:',
  },
  ...(
    [
      {
        id: 'statutory-attendance-register',
        name: 'Monthly attendance register (class x month, student x day)',
        file: 'packages/backend/report/src/statutory/providers/attendance-register.ts',
        marker: 'loadAttendanceRegister',
        formats: ['PDF', 'XLSX', 'CSV'],
        reconciledBy: 'report:statutory:attendance-register:',
      },
      {
        id: 'statutory-tuition-fee-certificate',
        name: 'Tuition fee certificate (tuition component, per student per financial year)',
        file: 'packages/backend/report/src/statutory/providers/tuition-fee-certificate.ts',
        marker: 'loadTuitionCertificate',
        formats: ['PDF', 'CSV', 'XLSX'],
        reconciledBy: 'report:statutory:tuition-certificate:',
      },
      {
        id: 'statutory-udise-plus-dcf',
        name: 'UDISE+ DCF workbook with export-gaps sheet',
        file: 'packages/backend/report/src/statutory/providers/udise-plus-dcf.ts',
        marker: 'loadUdiseDcf',
        formats: ['XLSX'],
        reconciledBy: 'report:statutory:udise:',
      },
      {
        id: 'statutory-pm-poshan',
        name: 'PM POSHAN daily and monthly counts (students present)',
        file: 'packages/backend/report/src/statutory/providers/pm-poshan.ts',
        marker: 'loadPoshanCounts',
        formats: ['XLSX', 'CSV', 'PDF'],
        reconciledBy: 'report:statutory:pm-poshan:',
      },
      {
        id: 'statutory-cbse-registration',
        name: 'CBSE Class IX/XI registration data (candidates + gaps)',
        file: 'packages/backend/report/src/statutory/providers/cbse-candidates.ts',
        marker: 'loadCbseCandidates',
        formats: ['XLSX', 'CSV'],
        reconciledBy: 'report:statutory:cbse-registration:',
      },
      {
        id: 'statutory-cbse-loc',
        name: 'CBSE Class X/XII List of Candidates (candidates + gaps)',
        file: 'packages/backend/report/src/statutory/providers/cbse-candidates.ts',
        marker: 'loadCbseCandidates',
        formats: ['XLSX', 'CSV'],
        reconciledBy: 'report:statutory:cbse-loc:',
      },
      // PR-C8: Group C files (format unverified against official spec; no portal integration).
      {
        id: 'statutory-apaar',
        name: 'APAAR ID data template (students, PEN, consent; Aadhaar left blank)',
        file: 'packages/backend/report/src/statutory/providers/apaar-template.ts',
        marker: 'loadApaarTemplate',
        formats: ['XLSX', 'CSV'],
        reconciledBy: 'report:statutory:apaar:',
      },
      {
        id: 'statutory-rte',
        name: 'RTE 12(1)(c) reimbursement claim sheet (needs CA verification)',
        file: 'packages/backend/report/src/statutory/providers/rte-claim.ts',
        marker: 'loadRteClaim',
        formats: ['XLSX', 'CSV', 'PDF'],
        reconciledBy: 'report:statutory:rte:',
      },
      {
        id: 'statutory-nsp',
        name: 'NSP scholarship institute verification list',
        file: 'packages/backend/report/src/statutory/providers/nsp-verification.ts',
        marker: 'loadNspVerification',
        formats: ['XLSX', 'CSV', 'PDF'],
        reconciledBy: 'report:statutory:nsp:',
      },
    ] as const
  ).map((f): ReportFamily => ({
    id: f.id,
    name: f.name,
    statutory: true,
    module: 'report',
    routes: [
      '/api/v1/reports/statutory/generate',
      '/api/v1/reports/statutory/artifacts/{id}/download',
      '/api/v1/reports/statutory/catalogue',
    ],
    code: [
      { file: f.file, marker: f.marker },
      { file: 'packages/backend/report/src/statutory/registry.ts', marker: 'STATUTORY_REPORTS' },
    ],
    formats: [...f.formats],
    reconciledBy: f.reconciledBy,
  })),
  {
    id: 'library-fines',
    name: 'Library fines summary and overdue list',
    statutory: false,
    module: 'library',
    routes: ['/api/v1/library/fines/summary', '/api/v1/library/overdues'],
    code: [{ file: 'packages/backend/library/src/routes.ts', marker: 'fines/summary' }],
    formats: ['JSON'],
    reconciledBy: 'report:library:',
  },
];

export interface StatutoryCandidate {
  id: string;
  name: string;
  authority: string;
  /** Terms that indicate a generator/export of this return. */
  exportTerms: RegExp;
  /** Terms that indicate data capture only (fields, ids). */
  fieldTerms?: RegExp;
}

export const STATUTORY_CANDIDATES: readonly StatutoryCandidate[] = [
  {
    id: 'udise-plus-dcf',
    name: 'UDISE+ data capture format (school profile, enrolment, teachers, facilities)',
    authority: 'Ministry of Education, UDISE+',
    exportTerms: /udise[^\n]{0,40}\b(export|dcf|return|submission)\b|\bdcf[_ -]?export/i,
    fieldTerms: /udise/i,
  },
  {
    id: 'apaar-id',
    name: 'APAAR ID bulk generation / verification file',
    authority: 'Ministry of Education, APAAR (One Nation One Student ID)',
    exportTerms: /apaar[^\n]{0,40}(export|bulk|generate|file|upload)/i,
    fieldTerms: /apaar/i,
  },
  {
    id: 'cbse-loc-registration',
    name: 'CBSE List of Candidates (LOC) / Class IX-XI registration export',
    authority: 'CBSE',
    exportTerms:
      /list[_ -]?of[_ -]?candidates|\bloc[_ -]?(export|file|submission)\b|board[_ -]?registration[_ -]?export/i,
  },
  {
    id: 'cbse-oasis-saras',
    name: 'CBSE OASIS school data / SARAS affiliation data export',
    authority: 'CBSE',
    exportTerms: /(?<!urn:)\boasis\b(?!:names)|\bsaras\b/i,
  },
  {
    id: 'attendance-register-daywise',
    name: 'Monthly attendance register (student × day grid) for inspection',
    authority: 'State education department / board affiliation bye-laws',
    exportTerms:
      /attendance[_ -]?register[^\n]{0,40}(export|pdf|csv|generate)|monthly[_ -]?register/i,
    fieldTerms: /attendance[_ -]?register/i,
  },
  {
    id: 'pf-ecr',
    name: 'EPF electronic challan-cum-return (ECR)',
    authority: 'EPFO (Employees’ Provident Funds Act, 1952)',
    exportTerms: /\becr\b|epfo|provident[_ -]?fund|\bepf\b[^\n]{0,30}(export|return|challan)/i,
    fieldTerms: /\buan\b|\bepf\b|provident/i,
  },
  {
    id: 'esi-contribution',
    name: 'ESI monthly contribution return',
    authority: 'ESIC (Employees’ State Insurance Act, 1948)',
    exportTerms: /\besic\b|state[_ -]?insurance|\besi[_ -]?(contribution|return|challan)/i,
    fieldTerms: /\besi(c)?[_ -]?(number|no)\b|\bip[_ -]?number\b/i,
  },
  {
    id: 'professional-tax',
    name: 'Professional Tax deduction and return',
    authority: 'State Professional Tax Acts',
    exportTerms: /professional[_ -]?tax|\bp[_ -]?tax[_ -]?(return|challan)/i,
  },
  {
    id: 'tds-24q-form16',
    name: 'TDS on salary: Form 24Q quarterly return and Form 16',
    authority: 'Income Tax Department (Income-tax Act, s.192)',
    exportTerms: /\btds\b|form[_ -]?24q|form[_ -]?16\b|income[_ -]?tax[^\n]{0,30}(deduct|return)/i,
    fieldTerms: /pan[_ -]?(number|no)\b/i,
  },
  {
    id: 'gratuity-bonus',
    name: 'Gratuity and statutory bonus registers',
    authority: 'Payment of Gratuity Act, 1972; Payment of Bonus Act, 1965',
    exportTerms: /gratuity|bonus[_ -]?register/i,
  },
  {
    id: 'tuition-fee-certificate',
    name: 'Tuition fee certificate for income-tax deduction (s.80C)',
    authority: 'Income Tax Department',
    exportTerms: /tuition[_ -]?fee[_ -]?certificate|\b80c\b/i,
  },
  {
    id: 'rte-reimbursement',
    name: 'RTE 25% quota admissions and reimbursement claim',
    authority: 'RTE Act, 2009 s.12(1)(c); state RTE portals',
    exportTerms: /\brte\b[^\n]{0,40}(claim|reimburs|quota|report)|right[_ -]?to[_ -]?education/i,
  },
  {
    id: 'pm-poshan',
    name: 'PM POSHAN (mid-day meal) daily/monthly beneficiary report',
    authority: 'Ministry of Education, PM POSHAN',
    exportTerms: /mid[_ -]?day[_ -]?meal|pm[_ -]?poshan|\bmdm\b/i,
  },
  {
    id: 'nsp-scholarship',
    name: 'National Scholarship Portal verification / disbursement file',
    authority: 'National Scholarship Portal',
    exportTerms: /national[_ -]?scholarship[_ -]?portal|\bnsp[_ -]?(export|file|verification)/i,
  },
  {
    id: 'state-portal',
    name: 'State school portal returns (e.g. SARAL, Shala Darpan)',
    authority: 'State education departments',
    exportTerms: /\bsaral\b|shala[_ -]?darpan/i,
  },
];

/** Code paths only: db/seeds holds demo data, not report generators. */
const CODE_DIRS = ['packages', 'apps', 'workers', 'db/sql', 'tools/scripts'];
/** Marketing/brochure pages: matches here are claims, not code paths. */
const CLAIM_DIRS = ['apps/public-website/src'];
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.next',
  'coverage',
  '.turbo',
  'e2e',
  '__tests__',
]);
const CODE_EXT = /\.(ts|tsx|mts|mjs|js|sql|prisma|sh)$/;
const TEST_FILE = /\.(test|spec|live\.test|aitest)\.[a-z]+$|\.test\.|\.spec\./;

export function listSourceFiles(
  root: string,
  dirs: readonly string[],
  skip: readonly string[] = [],
): string[] {
  const out: string[] = [];
  const walk = (abs: string) => {
    let entries: string[];
    try {
      entries = readdirSync(abs);
    } catch {
      return;
    }
    for (const e of entries) {
      if (SKIP_DIRS.has(e)) continue;
      const p = join(abs, e);
      const rel = relative(root, p);
      if (skip.some((s) => rel.startsWith(s))) continue;
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(p);
      else if (CODE_EXT.test(e) && !TEST_FILE.test(e)) out.push(rel);
    }
  };
  for (const d of dirs) walk(join(root, d));
  return out.sort();
}

export function searchFiles(root: string, files: readonly string[], re: RegExp): string[] {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  const hits: string[] = [];
  for (const f of files) {
    const text = readFileSync(join(root, f), 'utf8');
    for (const [i, line] of text.split('\n').entries()) {
      if (new RegExp(re.source, flags).test(line)) hits.push(`${f}:${i + 1}`);
    }
  }
  return hits;
}

export interface GapEntry {
  id: string;
  name: string;
  authority: string;
  exists: boolean;
  exportHits: string[];
  fieldHits: string[];
  claimHits: string[];
  searched: { exportTerms: string; fieldTerms: string | null; dirs: string[] };
}

export function discoverGaps(root: string, candidates = STATUTORY_CANDIDATES): GapEntry[] {
  const code = listSourceFiles(root, CODE_DIRS, CLAIM_DIRS);
  const claims = listSourceFiles(root, CLAIM_DIRS);
  return candidates.map((c) => {
    const exportHits = searchFiles(root, code, c.exportTerms);
    return {
      id: c.id,
      name: c.name,
      authority: c.authority,
      exists: exportHits.length > 0,
      exportHits,
      fieldHits: c.fieldTerms ? searchFiles(root, code, c.fieldTerms) : [],
      claimHits: searchFiles(root, claims, c.fieldTerms ?? c.exportTerms),
      searched: {
        exportTerms: c.exportTerms.source,
        fieldTerms: c.fieldTerms?.source ?? null,
        dirs: CODE_DIRS.map((d) => `${d}/** (non-test source)`),
      },
    };
  });
}

export interface InventoryEntry extends ReportFamily {
  exists: boolean;
  missingCode: string[];
  liveRoutes: Record<string, boolean> | null;
}

export function buildInventory(root: string, livePaths?: ReadonlySet<string>): InventoryEntry[] {
  return REPORT_FAMILIES.map((f) => {
    const missingCode = f.code
      .filter((c) => {
        try {
          return !readFileSync(join(root, c.file), 'utf8').includes(c.marker);
        } catch {
          return true;
        }
      })
      .map((c) => `${c.file} (${c.marker})`);
    const liveRoutes = livePaths
      ? Object.fromEntries(f.routes.map((r) => [r, livePaths.has(r)]))
      : null;
    const routesOk = liveRoutes ? Object.values(liveRoutes).every(Boolean) : true;
    return { ...f, exists: missingCode.length === 0 && routesOk, missingCode, liveRoutes };
  });
}

export function renderGapsMd(
  gaps: readonly GapEntry[],
  inventory: readonly InventoryEntry[],
  sha: string,
): string {
  const missing = gaps.filter((g) => !g.exists);
  const lines = [
    '# t13 statutory report gaps',
    '',
    `Generated by \`tools/aitest/src/tracks/t13-statutory-reports/discover.ts\` at commit \`${sha.slice(0, 12)}\`.`,
    'A statutory return counts as existing only when an export or generator term matches non-test source code under',
    '`packages/`, `apps/`, `workers/`, `db/sql/` or `tools/scripts/`. Data-capture fields and marketing pages',
    '(`apps/public-website/src`) are listed separately: a field or a claim is not a report.',
    'No statutory format here was checked against an official specification; formats that exist were reconciled only',
    'against what the code itself defines (board-pack-registry.ts, payroll-compute.ts).',
    '',
    `## Missing statutory returns (${missing.length} of ${gaps.length} candidates)`,
    '',
    '| Id | Return | Authority | Data fields found in code | Marketing claims | Searched (export terms) |',
    '|---|---|---|---|---|---|',
    ...missing.map(
      (g) =>
        `| ${g.id} | ${g.name} | ${g.authority} | ${g.fieldHits.length ? `${g.fieldHits.length}: ${g.fieldHits.slice(0, 3).join(', ')}` : 'none'} | ${g.claimHits.length ? g.claimHits.slice(0, 3).join(', ') : 'none'} | \`${g.searched.exportTerms.replace(/\|/g, '\\|')}\` |`,
    ),
    '',
    '## Statutory candidates with a code path',
    '',
    ...(gaps.filter((g) => g.exists).length
      ? gaps.filter((g) => g.exists).map((g) => `- ${g.id}: ${g.exportHits.slice(0, 5).join(', ')}`)
      : ['- none']),
    '',
    '## Report and export inventory (what exists and was reconciled)',
    '',
    '| Id | Report | Statutory/board | Formats | Exists | Reconciled by case prefix |',
    '|---|---|---|---|---|---|',
    ...inventory.map(
      (i) =>
        `| ${i.id} | ${i.name} | ${i.statutory ? 'yes' : 'no'} | ${i.formats.join(', ')} | ${i.exists ? 'yes' : `no (${i.missingCode.join('; ')})`} | \`${i.reconciledBy}\` |`,
    ),
    '',
    `Search directories: ${CODE_DIRS.join(', ')} (tests, e2e, node_modules, dist, .next excluded).`,
    '',
  ];
  return lines.join('\n');
}

/**
 * Statutory PR-C8: APAAR ID data template, RTE 12(1)(c) claim sheet and NSP
 * verification list on the cert tenant (CBSE-NOI-02), reconciled cell by cell
 * against SQL source rows with the rules recomputed in recompute.ts (no import
 * of @proctira/backend-report).
 *
 * Cases (all must pass; none is pending, decision q):
 * - report:statutory:apaar:{rows,gaps,no-aadhaar,about-label}
 * - report:statutory:rte:<AY>:{rows,gaps,total}, report:statutory:rte:rate-not-configured-refused
 * - report:statutory:nsp:<program>:{rows,gaps,no-income}
 * - report:statutory:<id>:{roles,csv:labels,tenant-only,audit-row}
 */
import { CERT, check, principalFor, q, raw, skip, staff, type T13 } from '../harness.js';
import { parseCsv, readXlsxSheets, type XlsxCell } from '../parse.js';
import {
  APAAR_HEADER,
  expectedApaar,
  expectedNsp,
  expectedRteClaim,
  isRteChild,
  NSP_HEADER,
  RTE_HEADER,
  type ApaarStudentSource,
  type NspApplicationSource,
  type RteChildSource,
} from '../recompute.js';
import type { GroupCSeed, SeedResult } from '../seed-extra.js';

import { generate, sheetObjects } from './statutory-group-a.js';

const UNVERIFIED = 'format unverified against official spec';
const NEEDS_CA = 'needs CA verification';

const tuple = (cells: readonly string[]) => cells.join('\u0001');
const show = (t: string) => t.split('\u0001').join(',');
const num = (v: string) => (v === '' ? '' : String(Number(v)));
const sorted = (a: string[]) => [...a].sort();

function sheetText(rows: XlsxCell[][] | undefined, width: number): string[][] {
  return (rows ?? []).map((r) => {
    const cells = r.map((c) => c.value);
    while (cells.length < width) cells.push('');
    return cells;
  });
}

interface Kind {
  key: 'apaar_id_template' | 'rte_reimbursement_claim' | 'nsp_verification_list';
  id: 'apaar' | 'rte' | 'nsp';
  header: string[];
  money: boolean;
  accountant: 201 | 403;
  sourceUrl: RegExp;
}

const KINDS: Record<Kind['id'], Kind> = {
  apaar: {
    key: 'apaar_id_template',
    id: 'apaar',
    header: APAAR_HEADER,
    money: false,
    accountant: 403,
    sourceUrl: /^https:\/\/apaar\.education\.gov\.in\//,
  },
  rte: {
    key: 'rte_reimbursement_claim',
    id: 'rte',
    header: RTE_HEADER,
    money: true,
    accountant: 201,
    sourceUrl: /^https:\/\/sansad\.in\//,
  },
  nsp: {
    key: 'nsp_verification_list',
    id: 'nsp',
    header: NSP_HEADER,
    money: false,
    accountant: 403,
    sourceUrl: /^https:\/\/pib\.gov\.in\//,
  },
};

interface Compared {
  ok: boolean;
  detail: string;
}

/** Body rows (S.No dropped) against expected rows as multisets, plus header and S.No sequence. */
function compareRows(
  head: string[] | undefined,
  body: string[][],
  header: string[],
  want: string[][],
  normalise: (row: string[]) => string[] = (r) => r,
): Compared {
  const got = body.map((r) => tuple(normalise(r.slice(1))));
  const exp = want.map((r) => tuple(normalise(r)));
  const missing = exp.filter((t) => !got.includes(t));
  const extra = got.filter((t) => !exp.includes(t));
  const headOk = JSON.stringify(head) === JSON.stringify(header);
  const sNoOk = body.every((r, i) => r[0] === String(i + 1));
  const same = JSON.stringify(sorted(got)) === JSON.stringify(sorted(exp));
  return {
    ok: headOk && sNoOk && same,
    detail: `${got.length} rows (want ${exp.length}); header ${headOk ? 'ok' : JSON.stringify(head)}; S.No ${
      sNoOk ? 'ok' : 'wrong'
    }; missing ${missing.slice(0, 2).map(show).join(' | ')}; extra ${extra.slice(0, 2).map(show).join(' | ')}`,
  };
}

function gapTuples(rows: XlsxCell[][] | undefined): string[] {
  return sheetObjects(rows)
    .map((g) => tuple([g['Student ID'] ?? '', g['Field'] ?? '', g['Problem'] ?? '']))
    .sort();
}

function aboutOf(rows: XlsxCell[][] | undefined): Array<[string, string]> {
  return sheetText(rows, 2).map((r): [string, string] => [r[0] ?? '', r[1] ?? '']);
}

// ─── APAAR ──────────────────────────────────────────────────────────────────

async function apaarSource(h: T13, seed: GroupCSeed) {
  const students = await q<{
    student_id: string;
    first_name: string | null;
    last_name: string | null;
    dob: string | null;
    gender: string | null;
    admission_number: string | null;
    grade_name: string;
    class_name: string | null;
    custom_data: Record<string, unknown> | null;
  }>(
    h,
    `SELECT e.student_id::text, s.first_name, s.last_name, s.date_of_birth::text AS dob, s.gender,
            s.admission_number, g.name AS grade_name, c.name AS class_name, s.custom_data
       FROM enrollments e
       JOIN students s ON s.id = e.student_id AND s.tenant_id = e.tenant_id
       JOIN grades g ON g.id = e.grade_id AND g.tenant_id = e.tenant_id
       LEFT JOIN classes c ON c.id = e.class_id AND c.tenant_id = e.tenant_id
      WHERE e.tenant_id = $1 AND e.institution_id = $2 AND e.academic_period_id = $3
        AND e.status = 'ENROLLED' AND s.deleted_at IS NULL`,
    [CERT, seed.institutionId, seed.periodId],
  );
  const consents = await q<{ student_id: string; status: string }>(
    h,
    `SELECT student_id::text, status FROM parent_consents
      WHERE tenant_id = $1 AND valid_to IS NULL AND consent_type IN ('data_sharing', 'other')
        AND title ~* '\\mapaar\\M'`,
    [CERT],
  );
  const byStudent = new Map<string, string[]>();
  for (const c of consents)
    byStudent.set(c.student_id, [...(byStudent.get(c.student_id) ?? []), c.status]);
  const source: ApaarStudentSource[] = students.map((r) => ({
    studentId: r.student_id,
    firstName: r.first_name,
    lastName: r.last_name,
    dob: r.dob,
    gender: r.gender,
    admissionNumber: r.admission_number,
    gradeName: r.grade_name,
    className: r.class_name,
    customData: r.custom_data,
  }));
  return { source, consents: byStudent };
}

async function reconcileApaar(h: T13, seed: GroupCSeed): Promise<string | null> {
  const id = 'report:statutory:apaar';
  const filters = { institutionId: seed.institutionId, academicPeriodId: seed.periodId };
  const x = await generate(h, principalFor(CERT, 'principal'), KINDS.apaar.key, 'xlsx', filters);
  if (x.download?.status !== 200) {
    for (const c of ['rows', 'gaps', 'no-aadhaar', 'about-label']) {
      check(h, `${id}:${c}`, false, `generate ${x.status} ${x.text.slice(0, 200)}`);
    }
    return null;
  }
  const sheets = readXlsxSheets(x.download.buf);
  const { source, consents } = await apaarSource(h, seed);
  const want = expectedApaar(source, consents);
  const [head, ...body] = sheetText(sheets.get('Students'), APAAR_HEADER.length);
  const cmp = compareRows(head, body, APAAR_HEADER, want.rows);
  // The seeded children: GC-1..3 listed with their consent; GC-4 (WITHDRAWN) not listed.
  const byAdmission = new Map(body.map((r) => [r[1] ?? '', r]));
  const gc1 = byAdmission.get('AIT13-GC-1');
  const gc2 = byAdmission.get('AIT13-GC-2');
  const seeded =
    gc1?.[10] === 'Given' &&
    gc2?.[10] === 'Refused' &&
    gc2?.[9] === '12345' &&
    !byAdmission.has('AIT13-GC-4') &&
    body.some((r) => r[4] === 'GroupC Child 3' && r[10] === 'consent not recorded');
  check(
    h,
    `${id}:rows`,
    cmp.ok && seeded && want.rows.length > 0,
    `${cmp.detail}; seeded consents and withdrawn child ${seeded ? 'ok' : 'wrong'}`,
  );
  const gotGaps = gapTuples(sheets.get('Export gaps'));
  const wantGaps = want.gaps.map((g) => tuple(g)).sort();
  const named =
    wantGaps.includes(tuple([seed.students[1]!, 'APAAR ID', 'Invalid'])) &&
    wantGaps.includes(tuple([seed.students[1]!, 'Parent consent for APAAR', 'Not given'])) &&
    wantGaps.includes(tuple([seed.students[2]!, 'PEN', 'Missing']));
  check(
    h,
    `${id}:gaps`,
    JSON.stringify(gotGaps) === JSON.stringify(wantGaps) && named,
    `gaps ${gotGaps.length} (want ${wantGaps.length}); seeded defects listed ${named}`,
  );
  const cells = [...sheets.values()].flat(2).map((c) => c.value);
  const aadhaarCol = APAAR_HEADER.indexOf('Aadhaar number (enter on portal)');
  const blank = body.every((r) => (r[aadhaarCol] ?? '') === '');
  const leaked = cells.filter((v) => v.includes(seed.aadhaar) || /NID-/.test(v)).length;
  check(
    h,
    `${id}:no-aadhaar`,
    leaked === 0 && blank && head?.[aadhaarCol] === 'Aadhaar number (enter on portal)',
    `${cells.length} cells; cells with the seeded Aadhaar or a national id ${leaked}; Aadhaar column blank ${blank}`,
  );
  const about = Object.fromEntries(aboutOf(sheets.get('About')));
  check(
    h,
    `${id}:about-label`,
    about['Format status'] === UNVERIFIED && KINDS.apaar.sourceUrl.test(about['Source URL'] ?? ''),
    `Format status "${about['Format status'] ?? ''}"; Source URL ${about['Source URL'] ?? ''}`,
  );
  return x.artifactId;
}

// ─── RTE ────────────────────────────────────────────────────────────────────

function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (
    let d = new Date(`${from}T00:00:00Z`);
    d <= new Date(`${to}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 1)
  ) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

async function rteSource(h: T13, seed: GroupCSeed) {
  const enrolments = await q<{
    student_id: string;
    first_name: string | null;
    last_name: string | null;
    admission_number: string | null;
    grade_name: string;
    class_name: string | null;
    status: string;
    enrolled_at: string | null;
    exited_at: string | null;
    custom_data: Record<string, unknown> | null;
  }>(
    h,
    `SELECT e.student_id::text, s.first_name, s.last_name, s.admission_number, g.name AS grade_name,
            c.name AS class_name, e.status::text, e.enrolled_at::text,
            e.exited_at::date::text AS exited_at, s.custom_data
       FROM enrollments e
       JOIN students s ON s.id = e.student_id AND s.tenant_id = e.tenant_id
       JOIN grades g ON g.id = e.grade_id AND g.tenant_id = e.tenant_id
       LEFT JOIN classes c ON c.id = e.class_id AND c.tenant_id = e.tenant_id
      WHERE e.tenant_id = $1 AND e.institution_id = $2 AND e.academic_period_id = $3 AND s.deleted_at IS NULL`,
    [CERT, seed.institutionId, seed.periodId],
  );
  // One row per child: the ENROLLED enrolment, else the latest that ended in the period.
  const chosen = new Map<string, (typeof enrolments)[number]>();
  for (const e of enrolments) {
    if (!isRteChild(e.custom_data)) continue;
    const inPeriod =
      e.status === 'ENROLLED' ||
      (e.exited_at !== null && e.exited_at >= seed.periodStart && e.exited_at <= seed.periodEnd);
    if (!inPeriod) continue;
    const prev = chosen.get(e.student_id);
    const better =
      !prev ||
      (e.status === 'ENROLLED' && prev.status !== 'ENROLLED') ||
      (e.status === prev.status && (e.enrolled_at ?? '') > (prev.enrolled_at ?? ''));
    if (better) chosen.set(e.student_id, e);
  }
  const children: RteChildSource[] = [...chosen.values()].map((e) => ({
    studentId: e.student_id,
    firstName: e.first_name,
    lastName: e.last_name,
    admissionNumber: e.admission_number,
    gradeName: e.grade_name,
    className: e.class_name,
    status: e.status,
    enrolledAt: e.enrolled_at,
    exitedAt: e.exited_at,
    customData: e.custom_data,
  }));
  const marks = (
    await q<{ student_id: string; day: string; status: string }>(
      h,
      `SELECT student_id::text, date::text AS day, status FROM student_attendance
        WHERE tenant_id = $1 AND institution_id = $2 AND student_id = ANY($3::uuid[])
          AND date BETWEEN $4::date AND $5::date AND period_id IS NULL AND subject_id IS NULL
        ORDER BY updated_at, id`,
      [
        CERT,
        seed.institutionId,
        children.map((c) => c.studentId),
        seed.periodStart,
        seed.periodEnd,
      ],
    )
  ).map((m) => ({ studentId: m.student_id, day: m.day, status: m.status }));
  const events = await q<{ start: string; end: string }>(
    h,
    `SELECT start_date::text AS start, end_date::text AS "end" FROM academic_calendar_events
      WHERE tenant_id = $1 AND kind IN ('holiday', 'break')
        AND (institution_id IS NULL OR institution_id = $2)
        AND start_date <= $4::date AND end_date >= $3::date`,
    [CERT, seed.institutionId, seed.periodStart, seed.periodEnd],
  );
  const holidays = new Set<string>();
  for (const ev of events) {
    for (const d of eachDay(
      ev.start > seed.periodStart ? ev.start : seed.periodStart,
      ev.end < seed.periodEnd ? ev.end : seed.periodEnd,
    )) {
      holidays.add(d);
    }
  }
  const [inst] = await q<{ rate: string | null }>(
    h,
    `SELECT custom_data->>'rteReimbursementPerChildCents' AS rate FROM institutions WHERE tenant_id = $1 AND id = $2`,
    [CERT, seed.institutionId],
  );
  return { children, marks, holidays, rateCents: Number(inst?.rate ?? NaN) };
}

async function reconcileRte(h: T13, seed: GroupCSeed): Promise<string | null> {
  const ay = `${seed.periodStart.slice(0, 4)}-${seed.periodEnd.slice(2, 4)}`;
  const id = `report:statutory:rte:${ay}`;
  const filters = { institutionId: seed.institutionId, academicPeriodId: seed.periodId };
  const x = await generate(h, principalFor(CERT, 'principal'), KINDS.rte.key, 'xlsx', filters);
  if (x.download?.status !== 200) {
    for (const c of ['rows', 'gaps', 'total']) {
      check(h, `${id}:${c}`, false, `generate ${x.status} ${x.text.slice(0, 200)}`);
    }
  } else {
    const sheets = readXlsxSheets(x.download.buf);
    const src = await rteSource(h, seed);
    const want = expectedRteClaim(src.children, src.marks, src.holidays, src.rateCents);
    const [head, ...body] = sheetText(sheets.get('Claim'), RTE_HEADER.length);
    // Numeric columns (days present, days marked, %, claim) compared as numbers.
    const normalise = (r: string[]) => r.map((v, i) => (i >= 6 ? num(v) : v));
    const cmp = compareRows(head, body, RTE_HEADER, want.rows, normalise);
    const admissions = body.map((r) => r[1]);
    const seeded =
      ['AIT13-GC-1', 'AIT13-GC-2', 'AIT13-GC-4'].every((a) => admissions.includes(a)) &&
      !body.some((r) => r[2] === 'GroupC Child 3') &&
      src.rateCents === seed.rateCents;
    check(
      h,
      `${id}:rows`,
      cmp.ok && seeded,
      `${cmp.detail}; seeded RTE children (GC-1, GC-2, withdrawn GC-4; not GC-3) ${seeded ? 'ok' : 'wrong'}; rate ${src.rateCents}`,
    );
    const gotGaps = gapTuples(sheets.get('Export gaps'));
    const wantGaps = want.gaps.map((g) => tuple(g)).sort();
    const named = wantGaps.includes(tuple([seed.students[3]!, 'Enrolment', 'Left in the period']));
    check(
      h,
      `${id}:gaps`,
      JSON.stringify(gotGaps) === JSON.stringify(wantGaps) && named,
      `gaps ${gotGaps.length} (want ${wantGaps.length}): ${gotGaps.slice(0, 4).map(show).join(' | ')}`,
    );
    const about = aboutOf(sheets.get('About'));
    const totalLine = `Children admitted under RTE s.12(1)(c): ${want.rows.length}; total claim: Rs ${want.totalRupees}`;
    const aboutMap = Object.fromEntries(about);
    check(
      h,
      `${id}:total`,
      about.some(([k, v]) => k === 'Run' && v === totalLine) &&
        aboutMap['Format status'] === UNVERIFIED &&
        aboutMap['Verification'] === NEEDS_CA &&
        KINDS.rte.sourceUrl.test(aboutMap['Source URL'] ?? ''),
      `want "${totalLine}"; About: status "${aboutMap['Format status'] ?? ''}", verification "${aboutMap['Verification'] ?? ''}"`,
    );
  }
  // Refused before a run row when the school has no per-child rate.
  const refusedId = 'report:statutory:rte:rate-not-configured-refused';
  if (!seed.unconfiguredInstitutionId) {
    skip(h, refusedId, 'no cert school without an RTE rate');
  } else {
    const count = async () =>
      Number(
        (
          await q<{ n: string }>(
            h,
            `SELECT count(*)::text AS n FROM report_runs WHERE tenant_id = $1 AND report_key = 'rte_reimbursement_claim'`,
            [CERT],
          )
        )[0]?.n ?? 0,
      );
    const before = await count();
    const r = await raw(h, principalFor(CERT, 'principal'), '/api/v1/reports/statutory/generate', {
      method: 'POST',
      body: {
        reportKey: KINDS.rte.key,
        format: 'xlsx',
        filters: { institutionId: seed.unconfiguredInstitutionId, academicPeriodId: seed.periodId },
      },
    });
    const after = await count();
    check(
      h,
      refusedId,
      r.status === 400 &&
        r.text.includes('RTE per-child reimbursement rate not configured') &&
        before === after,
      `status ${r.status}; message ${r.text.slice(0, 160)}; run rows ${before} -> ${after}`,
    );
  }
  return x.artifactId;
}

// ─── NSP ────────────────────────────────────────────────────────────────────

async function nspSource(h: T13, seed: GroupCSeed): Promise<NspApplicationSource[]> {
  const rows = await q<{
    application_id: string;
    status: string;
    submitted_on: string | null;
    nsp: string | null;
    student_id: string | null;
    first_name: string | null;
    last_name: string | null;
    admission_number: string | null;
    custom_data: Record<string, unknown> | null;
    school: string;
    code: string;
    inst_custom: Record<string, unknown> | null;
    period: string | null;
    institution_id: string;
  }>(
    h,
    `SELECT a.id::text AS application_id, a.institution_id::text AS institution_id, a.status, a.submitted_at::date::text AS submitted_on,
            a.financial_info->>'nspApplicationId' AS nsp, s.id::text AS student_id, s.first_name, s.last_name,
            s.admission_number, s.custom_data, i.name AS school, i.code, i.custom_data AS inst_custom,
            p.academic_period_id::text AS period
       FROM scholarship_applications a
       JOIN scholarship_programs p ON p.id = a.program_id AND p.tenant_id = a.tenant_id
       JOIN institutions i ON i.id = a.institution_id AND i.tenant_id = a.tenant_id
       LEFT JOIN students s ON s.id = a.applicant_id AND s.tenant_id = a.tenant_id AND s.deleted_at IS NULL
      WHERE a.tenant_id = $1 AND a.program_id = $2`,
    [CERT, seed.programId],
  );
  const enrolments = await q<{
    student_id: string;
    institution_id: string;
    period: string;
    enrolled_at: string;
    grade_name: string;
    class_name: string | null;
  }>(
    h,
    `SELECT e.student_id::text, e.institution_id::text, e.academic_period_id::text AS period,
            e.enrolled_at::text, g.name AS grade_name, c.name AS class_name
       FROM enrollments e JOIN grades g ON g.id = e.grade_id AND g.tenant_id = e.tenant_id
       LEFT JOIN classes c ON c.id = e.class_id AND c.tenant_id = e.tenant_id
      WHERE e.tenant_id = $1 AND e.status = 'ENROLLED' AND e.student_id = ANY($2::uuid[])`,
    [CERT, rows.map((r) => r.student_id).filter((v): v is string => Boolean(v))],
  );
  return rows.map((r) => {
    // The ENROLLED enrolment at the application's school, the program's period first, then the latest.
    const own = enrolments
      .filter((e) => e.student_id === r.student_id)
      .sort(
        (a, b) =>
          Number(b.period === r.period) - Number(a.period === r.period) ||
          b.enrolled_at.localeCompare(a.enrolled_at),
      );
    const en = own.find((e) => e.institution_id === r.institution_id) ?? null;
    const udise =
      (['udise', 'udiseCode'] as const)
        .map((k) => r.inst_custom?.[k])
        .find((v): v is string => typeof v === 'string' && v.trim() !== '') ?? r.code;
    return {
      applicationId: r.application_id,
      status: r.status,
      submittedOn: r.submitted_on,
      applicationNspId: r.nsp,
      studentId: r.student_id,
      firstName: r.first_name,
      lastName: r.last_name,
      admissionNumber: r.admission_number,
      customData: r.custom_data,
      gradeName: en?.grade_name ?? null,
      className: en?.class_name ?? null,
      schoolName: r.school,
      udiseCode: udise.trim(),
    };
  });
}

async function reconcileNsp(h: T13, seed: GroupCSeed): Promise<string | null> {
  const id = 'report:statutory:nsp:aitest-pre-matric';
  const filters = { programId: seed.programId };
  const x = await generate(h, principalFor(CERT, 'principal'), KINDS.nsp.key, 'xlsx', filters);
  if (x.download?.status !== 200) {
    for (const c of ['rows', 'gaps', 'no-income']) {
      check(h, `${id}:${c}`, false, `generate ${x.status} ${x.text.slice(0, 200)}`);
    }
    return null;
  }
  const sheets = readXlsxSheets(x.download.buf);
  const want = expectedNsp(await nspSource(h, seed));
  const [head, ...body] = sheetText(sheets.get('Applications'), NSP_HEADER.length);
  const cmp = compareRows(head, body, NSP_HEADER, want.rows);
  const nspIds = body.map((r) => r[1]);
  const seeded =
    body.length === 3 &&
    nspIds.includes('DL-AIT13-GC-1') &&
    nspIds.includes('NSP-AIT13-GC-3') &&
    !nspIds.includes('DL-AIT13-GC-4');
  check(
    h,
    `${id}:rows`,
    cmp.ok && seeded,
    `${cmp.detail}; seeded (3 listed, rejected GC-4 not, GC-3 id from its custom field) ${seeded ? 'ok' : 'wrong'}`,
  );
  const gotGaps = gapTuples(sheets.get('Export gaps'));
  const wantGaps = want.gaps.map((g) => tuple(g)).sort();
  check(
    h,
    `${id}:gaps`,
    JSON.stringify(gotGaps) === JSON.stringify(wantGaps) &&
      wantGaps.includes(tuple([seed.students[1]!, 'NSP application ID', 'Missing'])),
    `gaps ${gotGaps.length} (want ${wantGaps.length}): ${gotGaps.map(show).join(' | ')}`,
  );
  const cells = [...sheets.values()].flat(2).map((c) => c.value);
  const leaked = cells.filter((v) => v.includes(String(seed.familyIncome))).length;
  check(
    h,
    `${id}:no-income`,
    leaked === 0,
    `${cells.length} cells; cells with the seeded family income ${leaked}`,
  );
  return x.artifactId;
}

// ─── Access, labels, tenant isolation, audit ────────────────────────────────

async function reconcileAccess(
  h: T13,
  k: Kind,
  filters: Record<string, string>,
  dataRows: number | null,
  artifactId: string | null,
): Promise<void> {
  const base = `report:statutory:${k.id}`;
  const statuses: string[] = [];
  let ok = true;
  for (const [role, expected] of [
    ['teacher', 403],
    ['guardian', 403],
    ['accountant', k.accountant],
    ['principal', 201],
  ] as const) {
    const r = await raw(h, principalFor(CERT, role), '/api/v1/reports/statutory/generate', {
      method: 'POST',
      body: { reportKey: k.key, format: 'csv', filters },
    });
    statuses.push(`${role} ${r.status}`);
    if (r.status !== expected) ok = false;
  }
  check(h, `${base}:roles`, ok, statuses.join(', '));
  const g = await generate(h, principalFor(CERT, 'principal'), k.key, 'csv', filters);
  const csv = g.download?.status === 200 ? parseCsv(g.download.text) : null;
  const rows = csv?.rows ?? [];
  const firstLabel = rows.findIndex((r) => (r[0] ?? '').startsWith('# '));
  const labels = firstLabel < 0 ? [] : rows.slice(firstLabel).map((r) => (r[0] ?? '').slice(2));
  const wantLabels = [UNVERIFIED, ...(k.money ? [NEEDS_CA] : [])];
  check(
    h,
    `${base}:csv:labels`,
    csv !== null &&
      JSON.stringify(csv.header) === JSON.stringify(k.header) &&
      (dataRows === null || firstLabel === dataRows) &&
      JSON.stringify(labels) === JSON.stringify(wantLabels),
    `CSV header ${csv ? 'read' : 'missing'}; ${rows.length} rows, label rows from ${firstLabel} (want ${dataRows ?? '?'}): ${JSON.stringify(labels)}`,
  );
  if (!g.downloadPath) {
    check(h, `${base}:tenant-only`, false, `generate ${g.status} ${g.text.slice(0, 160)}`);
  } else {
    const [path, qs] = g.downloadPath.split('?');
    const other = await raw(h, staff(h, 'principal'), path!, {
      query: Object.fromEntries(new URLSearchParams(qs ?? '')),
    });
    check(
      h,
      `${base}:tenant-only`,
      other.status === 403 && g.download?.status === 200,
      `owner download ${g.download?.status ?? 'none'}; tenant-S principal ${other.status}`,
    );
  }
  const artifact = artifactId ?? g.artifactId;
  if (!artifact) {
    check(h, `${base}:audit-row`, false, 'no artifact to look up');
    return;
  }
  const audit = await q<{ metadata: Record<string, unknown> | null; body: string }>(
    h,
    `SELECT metadata, (coalesce(before_values::text, '') || coalesce(after_values::text, '') || coalesce(metadata::text, '')) AS body
       FROM audit_log_entries WHERE tenant_id = $1 AND entity_type = 'report_artifact' AND entity_id = $2`,
    [CERT, artifact],
  );
  const keyed = audit.filter((r) => r.metadata?.['reportKey'] === k.key).length;
  const leaked = audit.filter((r) =>
    /GroupC|Child \d|Mother GC|PEN-AIT13|987654321098|123457|NID-/.test(r.body),
  ).length;
  check(
    h,
    `${base}:audit-row`,
    keyed > 0 && leaked === 0,
    `${audit.length} audit rows for the artifact, ${keyed} with reportKey ${k.key}, ${leaked} holding a name, PEN, Aadhaar, income or national id`,
  );
}

export async function reconcileStatutoryGroupC(h: T13, seed: SeedResult): Promise<void> {
  const gc = seed.groupC;
  if (!gc) {
    skip(h, 'report:statutory:apaar:rows', 'Group C seed did not run');
    return;
  }
  const school = { institutionId: gc.institutionId, academicPeriodId: gc.periodId };
  const apaar = await reconcileApaar(h, gc);
  const apaarRows = (
    await q<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM enrollments e JOIN students s ON s.id = e.student_id AND s.tenant_id = e.tenant_id
        WHERE e.tenant_id = $1 AND e.institution_id = $2 AND e.academic_period_id = $3
          AND e.status = 'ENROLLED' AND s.deleted_at IS NULL`,
      [CERT, gc.institutionId, gc.periodId],
    )
  )[0]?.n;
  await reconcileAccess(h, KINDS.apaar, school, apaarRows ? Number(apaarRows) : null, apaar);
  const rte = await reconcileRte(h, gc);
  await reconcileAccess(h, KINDS.rte, school, null, rte);
  const nsp = await reconcileNsp(h, gc);
  await reconcileAccess(h, KINDS.nsp, { programId: gc.programId }, 3, nsp);
}

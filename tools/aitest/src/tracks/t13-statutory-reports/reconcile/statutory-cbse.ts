/**
 * Statutory PR-CBSE: CBSE Class IX/XI registration and Class X/XII List of
 * Candidates (LOC) exports on the cert tenant (CBSE-NOI-02), reconciled cell by
 * cell against SQL source rows with decision v and the gaps rules recomputed
 * in recompute.ts (no import of @proctira/backend-report or the gradebook).
 *
 * Cases (all must pass; none is pending, decision q):
 * - report:statutory:cbse-registration:{IX,XI}:{rows,gaps}
 * - report:statutory:cbse-loc:{X,XII}:{rows,gaps}
 * - report:statutory:<id>:{no-national-id,about-label,csv:labels,roles,tenant-only,audit-row}
 */
import type { Principal } from '../../../foundation/index.js';
import { CERT, check, principalFor, q, raw, skip, staff, type T13 } from '../harness.js';
import { parseCsv, readXlsxSheets, type XlsxCell } from '../parse.js';
import {
  cbseHeader,
  expectedCbseCandidates,
  type CbseLevel,
  type CbseStudentSource,
} from '../recompute.js';
import type { CbseSeed, SeedResult } from '../seed-extra.js';

import { generate, sheetObjects } from './statutory-group-a.js';

const UNVERIFIED = 'format unverified against official spec';

const tuple = (cells: readonly string[]) => cells.join('\u0001');
const show = (t: string) => t.split('\u0001').join(',');

function sheetText(rows: XlsxCell[][] | undefined, width: number): string[][] {
  return (rows ?? []).map((r) => {
    const cells = r.map((c) => c.value);
    while (cells.length < width) cells.push('');
    return cells;
  });
}

interface CbseKind {
  key: 'cbse_registration_ix_xi' | 'cbse_loc_x_xii';
  id: 'cbse-registration' | 'cbse-loc';
  kind: 'registration' | 'loc';
  levels: CbseLevel[];
  sourceHost: RegExp;
}

const KINDS: CbseKind[] = [
  {
    key: 'cbse_registration_ix_xi',
    id: 'cbse-registration',
    kind: 'registration',
    levels: ['IX', 'XI'],
    sourceHost: /^https:\/\/www\.cbse\.gov\.in\/.+Registration.+\.pdf$/,
  },
  {
    key: 'cbse_loc_x_xii',
    id: 'cbse-loc',
    kind: 'loc',
    levels: ['X', 'XII'],
    sourceHost: /^https:\/\/www\.cbse\.gov\.in\/.+LOC.+\.pdf$/,
  },
];

async function sourceStudents(h: T13, seed: CbseSeed): Promise<CbseStudentSource[]> {
  const rows = await q<{
    student_id: string;
    first_name: string | null;
    last_name: string | null;
    dob: string | null;
    gender: string | null;
    admission_number: string | null;
    class_name: string | null;
    grade_code: string;
    grade_name: string;
    custom_data: Record<string, unknown> | null;
  }>(
    h,
    `SELECT e.student_id::text, s.first_name, s.last_name, s.date_of_birth::text AS dob, s.gender,
            s.admission_number, c.name AS class_name, g.code AS grade_code, g.name AS grade_name, s.custom_data
       FROM enrollments e
       JOIN students s ON s.id = e.student_id AND s.tenant_id = e.tenant_id
       JOIN grades g ON g.id = e.grade_id AND g.tenant_id = e.tenant_id
       LEFT JOIN classes c ON c.id = e.class_id AND c.tenant_id = e.tenant_id
      WHERE e.tenant_id = $1 AND e.institution_id = $2 AND e.academic_period_id = $3
        AND e.status = 'ENROLLED' AND s.deleted_at IS NULL AND g.deleted_at IS NULL`,
    [CERT, seed.institutionId, seed.periodId],
  );
  return rows.map((r) => ({
    studentId: r.student_id,
    firstName: r.first_name,
    lastName: r.last_name,
    dob: r.dob,
    gender: r.gender,
    admissionNumber: r.admission_number,
    className: r.class_name,
    gradeCode: r.grade_code,
    gradeName: r.grade_name,
    customData: r.custom_data,
  }));
}

/** One level: Candidates every cell, Export gaps rows, no national id, About label. */
async function reconcileLevel(
  h: T13,
  seed: CbseSeed,
  k: CbseKind,
  level: CbseLevel,
  source: CbseStudentSource[],
  principal: Principal,
): Promise<string | null> {
  const id = `report:statutory:${k.id}:${level}`;
  const filters = {
    institutionId: seed.institutionId,
    academicPeriodId: seed.periodId,
    classLevel: level,
  };
  const x = await generate(h, principal, k.key, 'xlsx', filters);
  if (x.download?.status !== 200) {
    check(h, `${id}:rows`, false, `generate ${x.status} ${x.text.slice(0, 200)}`);
    check(h, `${id}:gaps`, false, 'no workbook');
    return null;
  }
  const sheets = readXlsxSheets(x.download.buf);
  const header = cbseHeader(k.kind);
  const [head, ...body] = sheetText(sheets.get('Candidates'), header.length);
  const want = expectedCbseCandidates(source, k.kind, level);
  const got = body.map((r) => tuple(r.slice(1)));
  const exp = want.rows.map((r) => tuple(r));
  const missing = exp.filter((t) => !got.includes(t));
  const extra = got.filter((t) => !exp.includes(t));
  const sNoOk = body.every((r, i) => r[0] === String(i + 1));
  const seeded = seed.students[level].length;
  check(
    h,
    `${id}:rows`,
    JSON.stringify(head) === JSON.stringify(header) &&
      got.length === exp.length &&
      missing.length === 0 &&
      extra.length === 0 &&
      sNoOk &&
      exp.length === seeded,
    `${got.length} rows (want ${exp.length}, seeded ${seeded} in grade ${level}; ${source.length} ENROLLED at the school); header ${
      JSON.stringify(head) === JSON.stringify(header) ? 'ok' : JSON.stringify(head)
    }; S.No ${sNoOk ? 'ok' : 'wrong'}; missing ${missing.slice(0, 2).map(show).join(' | ')}; extra ${extra
      .slice(0, 2)
      .map(show)
      .join(' | ')}`,
  );
  const gapRows = sheetObjects(sheets.get('Export gaps'));
  const gotGaps = gapRows
    .filter((g) => g['Student ID'])
    .map((g) => tuple([g['Student ID'] ?? '', g['Field'] ?? '', g['Problem'] ?? '']))
    .sort();
  const wantGaps = want.gaps.map((g) => tuple(g)).sort();
  const schoolGaps = gapRows.filter((g) => !g['Student ID']).map((g) => g['Field']);
  const named =
    level === 'IX'
      ? wantGaps.some((g) => g.startsWith(`${seed.missingCategory}\u0001Category`))
      : level === 'XI'
        ? wantGaps.some((g) => g.startsWith(`${seed.invalidSubject}\u0001Subject codes`)) &&
          gapRows.some((g) => (g['Detail'] ?? '').includes('12A'))
        : true;
  check(
    h,
    `${id}:gaps`,
    JSON.stringify(gotGaps) === JSON.stringify(wantGaps) && schoolGaps.length === 0 && named,
    `gaps ${gotGaps.length} (want ${wantGaps.length}): ${gotGaps.slice(0, 4).map(show).join(' | ')}; school-level ${JSON.stringify(schoolGaps)}; seeded defect listed ${named}`,
  );
  // No seeded (or any cert-tenant) national id in any cell of any sheet.
  const cells = [...sheets.values()].flat(2).map((c) => c.value);
  const leaked = seed.nationalIds.filter((n) => cells.some((v) => v.includes(n)));
  const anyNid = cells.filter((v) => /NID-/.test(v)).length;
  check(
    h,
    `${id}:no-national-id`,
    leaked.length === 0 && anyNid === 0,
    `${cells.length} cells; seeded national ids found ${leaked.length}; cells with NID- ${anyNid}`,
  );
  const about = Object.fromEntries(
    sheetText(sheets.get('About'), 2).map((r): [string, string] => [r[0] ?? '', r[1] ?? '']),
  );
  check(
    h,
    `${id}:about-label`,
    about['Format status'] === UNVERIFIED && k.sourceHost.test(about['Source URL'] ?? ''),
    `Format status "${about['Format status'] ?? ''}"; Source URL ${about['Source URL'] ?? ''}`,
  );
  return x.artifactId;
}

/** Roles, CSV label rows, cross-tenant download, keyed audit row without names (cert tenant). */
async function reconcileCbseAccess(
  h: T13,
  seed: CbseSeed,
  k: CbseKind,
  artifactId: string | null,
): Promise<void> {
  const base = `report:statutory:${k.id}`;
  const filters = {
    institutionId: seed.institutionId,
    academicPeriodId: seed.periodId,
    classLevel: k.levels[0]!,
  };
  const statuses: string[] = [];
  let ok = true;
  for (const [role, expected] of [
    ['teacher', 403],
    ['guardian', 403],
    ['accountant', 403],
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
  check(
    h,
    `${base}:csv:labels`,
    csv !== null &&
      JSON.stringify(csv.header) === JSON.stringify(cbseHeader(k.kind)) &&
      firstLabel === seed.students[k.levels[0]!].length &&
      JSON.stringify(labels) === JSON.stringify([UNVERIFIED]),
    `CSV header ${csv ? 'read' : 'missing'}; ${rows.length} rows, label rows from ${firstLabel}: ${JSON.stringify(labels)}`,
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
  const leaked = audit.filter(
    (r) => /Candidate (IX|X|XI|XII)-\d|Mother |Father /.test(r.body) || /NID-/.test(r.body),
  ).length;
  check(
    h,
    `${base}:audit-row`,
    keyed > 0 && leaked === 0,
    `${audit.length} audit rows for the artifact, ${keyed} with reportKey ${k.key}, ${leaked} holding a candidate name or national id`,
  );
}

export async function reconcileStatutoryCbse(h: T13, seed: SeedResult): Promise<void> {
  const cb = seed.cbse;
  if (!cb) {
    skip(h, 'report:statutory:cbse-registration:IX:rows', 'CBSE seed did not run');
    return;
  }
  const source = await sourceStudents(h, cb);
  const principal = principalFor(CERT, 'principal');
  for (const k of KINDS) {
    let artifact: string | null = null;
    for (const level of k.levels) {
      const a = await reconcileLevel(h, cb, k, level, source, principal);
      artifact ??= a;
    }
    await reconcileCbseAccess(h, cb, k, artifact);
  }
}

/**
 * Board packs (gradebook board exports) per board in the cert tenant, plus the
 * gradebook report card and transcript for one candidate.
 *
 * Expected rows come from SQL: ENROLLED, not-deleted students of the
 * institution; per (student, subject) the eligible grade (locked or published,
 * PRC-H064) with the published row first, then the most recent entry; the pack
 * spec (columns, required subjects, pass mark, bands) from GET
 * /gradebook/board-packs. Checks: header = spec, cohort = every board-ready
 * candidate, every cell, exam-results JSON rows, HTML rows, pack JSON counts,
 * checksum header, and no other tenant's ids.
 */
import { createHash } from 'node:crypto';

import { api, brief, CERT, check, principalFor, q, raw, skip, type T13 } from '../harness.js';
import { htmlLabelled, htmlListItems, htmlTableRows, parseCsv } from '../parse.js';
import {
  boardGradeCell,
  boardReady,
  boardResult,
  expectedMarksheetRow,
  marksheetHeader,
  type BoardCandidateSource,
  type PackSpec,
} from '../recompute.js';
import type { SeedResult } from '../seed-extra.js';

async function candidates(h: T13, institutionId: string): Promise<BoardCandidateSource[]> {
  const students = await q<{
    id: string;
    first_name: string;
    last_name: string;
    national_id: string | null;
  }>(
    h,
    `SELECT s.id::text, s.first_name, s.last_name, s.national_id FROM enrollments e
       JOIN students s ON s.id = e.student_id AND s.tenant_id = e.tenant_id
      WHERE e.tenant_id = $1 AND e.institution_id = $2 AND e.status = 'ENROLLED' AND s.deleted_at IS NULL`,
    [CERT, institutionId],
  );
  const grades = await q<{
    student_id: string;
    code: string;
    marks: string | null;
    letter: string | null;
  }>(
    h,
    `SELECT DISTINCT ON (g.student_id, g.assessment_code) g.student_id::text, g.assessment_code AS code,
            g.numeric_score::text AS marks, g.letter_grade AS letter
       FROM grade_entries g
       JOIN enrollments e ON e.student_id = g.student_id AND e.tenant_id = g.tenant_id
                         AND e.institution_id = $2 AND e.status = 'ENROLLED'
      WHERE g.tenant_id = $1
        AND (g.published_at IS NOT NULL OR g.locked_at IS NOT NULL
             OR lower(coalesce(g.metadata->>'workflowStatus', '')) IN ('locked', 'published'))
      ORDER BY g.student_id, g.assessment_code, (g.published_at IS NOT NULL) DESC, g.published_at DESC NULLS LAST,
               g.entered_at DESC`,
    [CERT, institutionId],
  );
  const by = new Map<string, BoardCandidateSource['grades']>();
  for (const g of grades) {
    const m = by.get(g.student_id) ?? {};
    m[(g.code ?? 'UNK').toUpperCase()] = {
      marks: g.marks == null ? null : Number(g.marks),
      grade: g.letter,
    };
    by.set(g.student_id, m);
  }
  return students.map((s) => ({
    studentId: s.id,
    name: `${s.first_name} ${s.last_name}`.trim(),
    nationalId: s.national_id,
    grades: by.get(s.id) ?? {},
  }));
}

/** Cases checked on a generated board export; each is recorded as skipped when generation fails. */
export const BOARD_EXPORT_CHECKS = [
  'header-matches-pack',
  'cohort-complete',
  'cells',
  'exam-results-json',
  'html-rows',
  'pack-json',
  'tenant-only',
] as const;

function skipExportChecks(h: T13, id: string, reason: string): void {
  for (const c of BOARD_EXPORT_CHECKS) skip(h, `${id}:${c}`, reason);
}

export async function reconcileBoards(h: T13, seed: SeedResult): Promise<void> {
  // The gradebook stores requested_by as a uuid, so the principal's sub is a uuid (as Keycloak subs are).
  const officer = principalFor(CERT, 'admin', '00000000-0000-4000-8000-0000000a1301');
  const packsRes = await api(h, officer).get('/api/v1/gradebook/board-packs');
  const packs = (packsRes.json as { data?: PackSpec[] } | undefined)?.data ?? [];
  check(
    h,
    'report:board:packs-listed',
    packsRes.status === 200 && packs.length === 3,
    `${packsRes.status}; ${packs.map((p) => p.code).join(', ')}`,
  );
  const evidence: Record<string, unknown> = {};
  const [otherTenantIds] = await q<{ n: string }>(
    h,
    `SELECT count(*)::text AS n FROM students WHERE tenant_id <> $1`,
    [CERT],
  );
  for (const b of seed.board.boards) {
    const pack = packs.find((p) => p.code === b.code);
    const variants =
      b.code === 'CBSE'
        ? [
            { label: 'default', body: {} },
            { label: 'limit500', body: { limit: 500 } },
          ]
        : [{ label: 'default', body: {} }];
    if (!pack) {
      check(h, `report:board:${b.code}:pack-registered`, false, `no pack for ${b.code}`);
      const reason = `no ${b.code} board pack registered (report:board:${b.code}:pack-registered)`;
      for (const v of variants) {
        skip(h, `report:board:${b.code}:${v.label}:generated`, reason);
        skipExportChecks(h, `report:board:${b.code}:${v.label}`, reason);
      }
      continue;
    }
    const all = await candidates(h, b.institutionId);
    const ready = all.filter((c) => boardReady(pack, c));
    const codes = await q<{ code_type: string; code_value: string }>(
      h,
      `SELECT code_type, code_value FROM board_codes WHERE tenant_id = $1 AND (institution_id = $2 OR institution_id IS NULL)
        ORDER BY institution_id NULLS LAST`,
      [CERT, b.institutionId],
    );
    const affiliation =
      codes.find((c) => c.code_type === 'AFFILIATION')?.code_value ??
      `${b.code}-AFF-${b.institutionCode}`;
    const centre =
      codes.find((c) => c.code_type === 'CENTRE')?.code_value ??
      `${b.code}-CTR-${b.institutionCode}`;
    for (const v of variants) {
      const id = `report:board:${b.code}:${v.label}`;
      // Synchronous generation of a 500-candidate pack can exceed the client's 30 s default: raw() waits 120 s.
      const t0 = Date.now();
      const job = await raw(h, officer, '/api/v1/gradebook/board-exports', {
        method: 'POST',
        body: { boardCode: b.code, institutionId: b.institutionId, ...v.body },
      });
      const ms = Date.now() - t0;
      let j: { id?: string; status?: string } | undefined;
      try {
        j = JSON.parse(job.text) as { id?: string; status?: string };
      } catch {
        j = undefined;
      }
      if (job.status !== 201 || !j?.id || j.status !== 'SUCCEEDED') {
        check(
          h,
          `${id}:generated`,
          false,
          `${brief(job)} after ${ms} ms`,
          /read timeout/i.test(job.text) ? 'board-export-500-timeout' : 'unexpected',
        );
        skipExportChecks(h, id, `export not generated (${id}:generated failed)`);
        continue;
      }
      check(
        h,
        `${id}:generated`,
        true,
        `201 ${String(j.status)} in ${ms} ms`,
        v.label === 'limit500' ? 'board-export-500-timeout' : 'unexpected',
      );
      const dl = (format: string) =>
        raw(h, officer, `/api/v1/gradebook/board-exports/${String(j.id)}/download`, {
          query: { format },
        });
      const [csvR, jsonR, htmlR, packR] = await Promise.all([
        dl('csv'),
        dl('json'),
        dl('html'),
        dl('pack'),
      ]);
      const csv = parseCsv(csvR.text);
      const header = marksheetHeader(pack);
      check(
        h,
        `${id}:header-matches-pack`,
        csv.header.join(',') === header.join(','),
        `header ${csv.header.join(',')}`,
      );
      const byKey = new Map(csv.rows.map((r) => [r[0]!, r]));
      const wantKeys = new Set(ready.map((c) => c.nationalId ?? c.studentId));
      const missing = [...wantKeys].filter((k) => !byKey.has(k));
      const extra = [...byKey.keys()].filter((k) => !wantKeys.has(k));
      check(
        h,
        `${id}:cohort-complete`,
        missing.length === 0 && extra.length === 0,
        `${csv.rows.length} pack rows vs ${ready.length} board-ready of ${all.length} enrolled; ${missing.length} ready candidates missing (${missing.slice(0, 3).join(', ')}); ${extra.length} not board-ready included`,
        v.label === 'default' && missing.length > 0 && extra.length === 0
          ? 'board-cohort-cap'
          : 'unexpected',
      );
      const cellBad: string[] = [];
      for (const c of ready) {
        const row = byKey.get(c.nationalId ?? c.studentId);
        if (!row) continue;
        const want = expectedMarksheetRow(pack, c, affiliation, centre);
        want.forEach((w, i) => {
          if (row[i] !== w)
            cellBad.push(`${String(row[0])}.${String(header[i])}: want ${w} got ${String(row[i])}`);
        });
      }
      check(
        h,
        `${id}:cells`,
        cellBad.length === 0,
        `${byKey.size} rows; ${cellBad.slice(0, 5).join('; ') || 'every cell equals source'}`,
      );
      const results =
        (
          JSON.parse(jsonR.text || '{}') as {
            results?: Array<Record<string, unknown>>;
            candidateCount?: number;
          }
        ).results ?? [];
      const keyOf = (f: string) => pack.examResultFields.find((x) => x.source === f)!.exportKey;
      const exported = ready.filter((c) => byKey.has(c.nationalId ?? c.studentId));
      const wantResults = exported.flatMap((c) =>
        [...pack.requiredSubjects, ...pack.optionalSubjects]
          .filter((s) => c.grades[s])
          .map(
            (s) =>
              `${c.nationalId ?? c.studentId}|${s}|${c.grades[s]!.marks ?? 'null'}|${boardGradeCell(pack, c.grades[s])}|${centre}`,
          ),
      );
      const gotResults = results.map(
        (r) =>
          `${String(r[keyOf('nationalId')])}|${String(r[keyOf('subjectCode')])}|${String(r[keyOf('marksObtained')] ?? 'null')}|${String(r[keyOf('grade')])}|${String(r[keyOf('centreCode')])}`,
      );
      const sortJ = (a: string[]) => JSON.stringify([...a].sort());
      check(
        h,
        `${id}:exam-results-json`,
        sortJ(wantResults) === sortJ(gotResults),
        `${gotResults.length} result rows vs ${wantResults.length} source subject rows`,
      );
      const html = htmlTableRows(htmlR.text);
      const htmlBad = html.filter((r) => {
        const c = exported.find((x) => (x.nationalId ?? x.studentId) === r[0]);
        if (!c) return true;
        const marks = pack.requiredSubjects
          .map((s) => `${s}:${c.grades[s]?.marks ?? '—'}`)
          .join(' · ');
        return r[1] !== c.name || r[2] !== marks || r[3] !== boardResult(pack, c);
      });
      check(
        h,
        `${id}:html-rows`,
        html.length === exported.length && htmlBad.length === 0,
        `${html.length} html rows, ${htmlBad.length} differ`,
      );
      const packJson = JSON.parse(packR.text || '{}') as {
        candidateCount?: number;
        tenantId?: string;
        boardCode?: string;
      };
      const sha = createHash('sha256').update(packR.buf).digest('hex');
      check(
        h,
        `${id}:pack-json`,
        packJson.candidateCount === csv.rows.length &&
          packJson.tenantId === CERT &&
          packJson.boardCode === b.code &&
          packR.headers['x-checksum-sha256'] === sha,
        `candidateCount ${String(packJson.candidateCount)} vs ${csv.rows.length} rows; tenant ${String(packJson.tenantId === CERT ? 'ok' : packJson.tenantId)}; checksum header ${packR.headers['x-checksum-sha256'] === sha ? 'matches' : 'differs'}`,
      );
      const [foreign] = await q<{ n: string }>(
        h,
        `SELECT count(*)::text AS n FROM students WHERE tenant_id <> $1 AND (national_id = ANY($2) OR id::text = ANY($2))`,
        [CERT, [...byKey.keys()]],
      );
      check(
        h,
        `${id}:tenant-only`,
        Number(foreign?.n) === 0,
        `${String(foreign?.n)} pack rows match another tenant's students (${String(otherTenantIds?.n)} checked)`,
      );
      evidence[`${b.code}:${v.label}`] = {
        rows: csv.rows.length,
        ready: ready.length,
        enrolled: all.length,
        generateMs: ms,
      };
    }
  }
  h.evidence['board'] = evidence;
  await reconcileReportCardAndTranscript(h, seed, officer);
}

async function reconcileReportCardAndTranscript(
  h: T13,
  seed: SeedResult,
  officer: ReturnType<typeof principalFor>,
): Promise<void> {
  const cbse = seed.board.boards.find((b) => b.code === 'CBSE');
  const studentId = cbse?.students[3];
  if (!cbse || !studentId) {
    skip(h, 'report:report-card:published-entries', 'no CBSE candidate seeded');
    return;
  }
  const [board] = await q<{ id: string }>(
    h,
    `SELECT board_id::text AS id FROM institutions WHERE id = $1`,
    [cbse.institutionId],
  );
  const rc = await api(h, officer).post('/api/v1/gradebook/report-cards', {
    studentId,
    boardId: board?.id,
    institutionId: cbse.institutionId,
  });
  const rcId = (rc.json as { id?: string } | undefined)?.id;
  if (rc.status !== 201 || !rcId) {
    check(h, 'report:report-card:generated', false, brief(rc));
  } else {
    const d = await raw(h, officer, `/api/v1/gradebook/report-cards/${rcId}/download`);
    const items = htmlListItems(d.text).sort();
    const src = await q<{ code: string | null; marks: string | null; letter: string | null }>(
      h,
      `SELECT assessment_code AS code, numeric_score::text AS marks, letter_grade AS letter FROM grade_entries
        WHERE tenant_id = $1 AND student_id = $2
          AND (published_at IS NOT NULL OR lower(coalesce(metadata->>'workflowStatus', '')) = 'published')`,
      [CERT, studentId],
    );
    const fmt = (v: string) => String(Number(v));
    const want = src
      .map((g) => `${g.code ?? 'course'}: ${g.marks != null ? fmt(g.marks) : (g.letter ?? '—')}`)
      .sort();
    check(
      h,
      'report:report-card:published-entries',
      d.status === 200 && JSON.stringify(items) === JSON.stringify(want),
      `${d.status}; card lists ${items.join(', ')}; source published ${want.join(', ')}`,
    );
    const lab = htmlLabelled(d.text);
    check(
      h,
      'report:report-card:student',
      lab['Student'] === studentId,
      `Student: ${String(lab['Student'])}`,
    );
  }
  // Transcript: GPA snapshot -> issued payload.
  const gpa = await api(h, officer).post('/api/v1/gradebook/gpa/compute', {
    studentId,
    academicPeriodId: null,
    boardId: board?.id ?? null,
  });
  const tr = await api(h, officer).post('/api/v1/gradebook/transcripts/issue', {
    studentId,
    institutionId: cbse.institutionId,
  });
  const trId = (tr.json as { id?: string } | undefined)?.id;
  if (tr.status !== 201 || !trId) {
    check(h, 'report:transcript:issued', false, `gpa ${brief(gpa)}; issue ${brief(tr)}`);
    return;
  }
  const d = await raw(h, officer, `/api/v1/gradebook/transcripts/${trId}/download`, {
    query: { format: 'json' },
  });
  const body = JSON.parse(d.text || '{}') as Record<string, unknown>;
  const [snap] = await q<{ id: string; w: string | null; u: string | null; c: string | null }>(
    h,
    `SELECT id::text, weighted_gpa::text AS w, unweighted_gpa::text AS u, credits_earned::text AS c FROM gpa_snapshots
      WHERE tenant_id = $1 AND student_id = $2 ORDER BY computed_at DESC LIMIT 1`,
    [CERT, studentId],
  );
  const n = (v: unknown) => (v == null ? null : Number(v));
  check(
    h,
    'report:transcript:gpa-equals-snapshot',
    d.status === 200 &&
      body['studentId'] === studentId &&
      Boolean(snap) &&
      n(body['weightedGpa']) === n(snap!.w) &&
      n(body['unweightedGpa']) === n(snap!.u) &&
      n(body['creditsEarned']) === n(snap!.c),
    `${d.status}; transcript gpa ${String(body['weightedGpa'])}/${String(body['unweightedGpa'])} credits ${String(body['creditsEarned'])}; latest snapshot ${snap ? `${String(snap.w)}/${String(snap.u)} credits ${String(snap.c)}` : 'none'}`,
  );
}

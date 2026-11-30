/**
 * Year rollover (academic-calendar rollover route) checked against SQL:
 * the dry-run plan, promotion to grade order + 1, graduation of the terminal
 * grade, section placement, idempotent reruns, and the timetable copy. Used
 * for the opening rollover (seeded year -> simulated year, case prefix
 * `rollover:in`) and the closing one (simulated year -> next, `rollover:out`).
 */
import { randomUUID } from 'node:crypto';

import { brief, S, type World } from '../world.js';

export interface RolloverPlanSql {
  considered: number;
  graduating: number;
  toPromote: number;
  sourceClasses: number;
  targetClasses: number;
}

export async function expectedPlan(
  w: World,
  source: string,
  target: string,
): Promise<RolloverPlanSql> {
  const [r] = await w.q<{
    considered: string;
    graduating: string;
    already: string;
    source_classes: string;
    target_classes: string;
  }>(
    `WITH top AS (SELECT max("order") AS o FROM grades WHERE tenant_id = $1 AND deleted_at IS NULL)
     SELECT
       (SELECT count(*) FROM enrollments e WHERE e.tenant_id = $1 AND e.academic_period_id = $2
           AND e.institution_id = $4 AND e.status = 'ENROLLED')::text AS considered,
       (SELECT count(*) FROM enrollments e JOIN grades g ON g.id = e.grade_id, top
         WHERE e.tenant_id = $1 AND e.academic_period_id = $2 AND e.institution_id = $4
           AND e.status = 'ENROLLED' AND g."order" = top.o
           AND NOT EXISTS (SELECT 1 FROM enrollments t WHERE t.tenant_id = $1
                 AND t.academic_period_id = $3 AND t.student_id = e.student_id))::text AS graduating,
       (SELECT count(*) FROM enrollments e WHERE e.tenant_id = $1 AND e.academic_period_id = $2
           AND e.institution_id = $4 AND e.status = 'ENROLLED'
           AND EXISTS (SELECT 1 FROM enrollments t WHERE t.tenant_id = $1
                 AND t.academic_period_id = $3 AND t.student_id = e.student_id))::text AS already,
       (SELECT count(*) FROM classes WHERE tenant_id = $1 AND academic_period_id = $2
           AND institution_id = $4 AND deleted_at IS NULL)::text AS source_classes,
       (SELECT count(*) FROM classes WHERE tenant_id = $1 AND academic_period_id = $3
           AND institution_id = $4 AND deleted_at IS NULL)::text AS target_classes`,
    [S, source, target, w.institutionId],
  );
  const considered = Number(r?.considered ?? 0);
  const graduating = Number(r?.graduating ?? 0);
  const already = Number(r?.already ?? 0);
  return {
    considered,
    graduating,
    toPromote: considered - graduating - already,
    sourceClasses: Number(r?.source_classes ?? 0),
    targetClasses: Number(r?.target_classes ?? 0),
  };
}

interface Summary {
  dryRun?: boolean;
  classes?: { toCreate: number; existing: number; created: number };
  enrollments?: {
    considered: number;
    toPromote: number;
    promoted: number;
    graduating: number;
    alreadyInTarget: number;
  };
  feeStructures?: { cloned: number; source: number };
  timetable?: { sectionsCloned: number; meetingsCloned: number };
}

async function counts(w: World, period: string) {
  const [r] = await w.q<{ classes: string; enrollments: string }>(
    `SELECT (SELECT count(*) FROM classes WHERE tenant_id = $1 AND academic_period_id = $2)::text AS classes,
            (SELECT count(*) FROM enrollments WHERE tenant_id = $1 AND academic_period_id = $2)::text AS enrollments`,
    [S, period],
  );
  return `${r?.classes ?? '?'} classes, ${r?.enrollments ?? '?'} enrolments`;
}

/**
 * Target sections the position mapping needs but the target grade lacks
 * (the school's remedy for AIT-T03-004: add the sections, then rerun).
 */
async function missingSections(w: World, source: string, target: string) {
  const classes = await w.q<{
    period: string;
    grade_id: string;
    order: number;
    code: string;
    name: string;
    enrolled: number;
  }>(
    `SELECT c.academic_period_id::text AS period, c.grade_id::text AS grade_id, g."order" AS order,
            g.code, c.name,
            (SELECT count(*) FROM enrollments e WHERE e.class_id = c.id AND e.status = 'ENROLLED')::int AS enrolled
       FROM classes c JOIN grades g ON g.id = c.grade_id
      WHERE c.tenant_id = $1 AND c.institution_id = $4 AND c.deleted_at IS NULL
        AND c.academic_period_id IN ($2, $3)`,
    [S, source, target, w.institutionId],
  );
  const grades = await w.q<{ id: string; order: number; code: string }>(
    `SELECT id::text AS id, "order" AS order, code FROM grades WHERE tenant_id = $1 AND deleted_at IS NULL`,
    [S],
  );
  // calendar-service.ts sorts sections by name (numeric collation) and maps by position.
  const byName = (a: { name: string }, b: { name: string }) =>
    a.name.localeCompare(b.name, undefined, { numeric: true });
  const out: Array<{ grade_id: string; grade_code: string; needed: number; have: number }> = [];
  for (const next of grades) {
    const src = classes
      .filter((c) => c.period === source && c.order + 1 === next.order)
      .sort(byName);
    const lastUsed = src.reduce((m, c, i) => (c.enrolled > 0 ? i : m), -1);
    const have = classes.filter((c) => c.period === target && c.grade_id === next.id).length;
    if (lastUsed + 1 > have) {
      out.push({ grade_id: next.id, grade_code: next.code, needed: lastUsed + 1, have });
    }
  }
  return out;
}

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

export async function rollover(
  w: World,
  o: { prefix: 'rollover:in' | 'rollover:out'; source: string; target: string; withFees: boolean },
): Promise<void> {
  const { rec } = w;
  const { prefix, source, target } = o;
  const url = `/api/v1/academic-periods/${source}/rollover`;
  const base = { targetPeriodId: target, institutionId: w.institutionId, promoteEnrollments: true };
  const want = await expectedPlan(w, source, target);
  const before = await counts(w, target);

  // ── Dry run ──
  const dry = await w.as('admin').post(url, { ...base, dryRun: true });
  const ds = (dry.json ?? {}) as Summary;
  const dryOk =
    dry.status === 200 &&
    ds.enrollments?.considered === want.considered &&
    ds.enrollments?.graduating === want.graduating &&
    ds.enrollments?.toPromote === want.toPromote &&
    ds.classes?.toCreate === Math.max(0, want.sourceClasses - want.targetClasses);
  const afterDry = await counts(w, target);
  rec.record(`${prefix}:dry-run-plan`, dryOk && afterDry === before, {
    detail: `dry run -> ${brief(dry)}; SQL expects considered ${want.considered}, graduating ${want.graduating}, toPromote ${want.toPromote}, classes toCreate ${want.sourceClasses - want.targetClasses}; target before ${before}, after ${afterDry}`,
  });

  // ── Execute on the data as the school has it ──
  const key1 = `aitest-t06-${String(prefix.split(':')[1])}-${randomUUID().slice(0, 8)}`;
  const exec = await w.as('admin').post(url, {
    ...base,
    dryRun: false,
    ...(o.withFees ? { copyFeeStructures: true } : {}),
    idempotencyKey: key1,
  });
  const es = (exec.json ?? {}) as Summary;
  rec.record(
    `${prefix}:execute-promotes-all`,
    exec.status === 200 && es.enrollments?.promoted === want.toPromote,
    {
      detail: `execute -> ${brief(exec)}; expected promoted ${want.toPromote}; target now ${await counts(w, target)}`,
    },
  );
  let summary = es;
  let usedKey = key1;
  if (exec.status !== 200) {
    // The school's remedy: add the target sections the promotion needs, then run again.
    const gaps = await missingSections(w, source, target);
    const added: string[] = [];
    for (const g of gaps) {
      const existing = (
        await w.q<{ name: string }>(
          `SELECT name FROM classes WHERE tenant_id = $1 AND academic_period_id = $2 AND grade_id = $3 AND deleted_at IS NULL`,
          [S, target, g.grade_id],
        )
      ).map((r) => r.name);
      let need = g.needed - g.have;
      // New sections sort after the existing ones, so earlier positions keep their section.
      const from =
        Math.max(-1, ...existing.map((n) => LETTERS.indexOf(n.charAt(0).toUpperCase()))) + 1;
      for (const letter of LETTERS.slice(from)) {
        if (need <= 0) break;
        await w.must(
          w.as('admin').post('/api/v1/classes', {
            institutionId: w.institutionId,
            gradeId: g.grade_id,
            academicPeriodId: target,
            name: letter,
            capacity: 45,
          }),
          `add section ${g.grade_code} ${letter}`,
        );
        added.push(`${g.grade_code}-${letter}`);
        need -= 1;
      }
    }
    rec.record(`${prefix}:remedy-sections-added`, true, {
      detail: `added target sections ${added.join(', ') || 'none'} after the failed run`,
    });
    usedKey = `${key1}-r`;
    const again = await w.as('admin').post(url, {
      ...base,
      dryRun: false,
      ...(o.withFees ? { copyFeeStructures: true } : {}),
      idempotencyKey: usedKey,
    });
    summary = (again.json ?? {}) as Summary;
    const promotedTotal = await w.q<{ n: string }>(
      `SELECT count(*)::text AS n FROM enrollments WHERE tenant_id = $1 AND academic_period_id = $2
          AND institution_id = $3 AND status = 'ENROLLED'`,
      [S, target, w.institutionId],
    );
    rec.record(
      `${prefix}:execute-after-remedy`,
      again.status === 200 && Number(promotedTotal[0]?.n ?? -1) === want.toPromote,
      {
        detail: `rerun -> ${brief(again)}; ENROLLED in target ${String(promotedTotal[0]?.n)}, expected ${want.toPromote}`,
      },
    );
  }
  if (o.withFees) {
    const [fs] = await w.q<{ src: string; tgt: string }>(
      `SELECT (SELECT count(*) FROM fee_structures WHERE tenant_id = $1 AND academic_period_id = $2 AND status = 'active')::text AS src,
              (SELECT count(*) FROM fee_structures WHERE tenant_id = $1 AND academic_period_id = $3)::text AS tgt`,
      [S, source, target],
    );
    rec.record(
      `${prefix}:fee-structures-cloned`,
      Number(fs?.tgt ?? 0) >= Number(fs?.src ?? 0) && Number(fs?.src ?? 0) > 0,
      {
        detail: `summary.feeStructures ${JSON.stringify(summary.feeStructures)}; SQL source active ${String(fs?.src)}, target ${String(fs?.tgt)}`,
      },
    );
    // A copied structure belongs to the new year: it starts on the year's first day and a
    // class-level fee points at the new year's section of that class.
    const copies = await w.q<{
      code: string;
      valid_from: string;
      start_date: string;
      class_period: string | null;
      has_class: boolean;
    }>(
      `SELECT fs.code, to_char(fs.valid_from, 'YYYY-MM-DD') AS valid_from,
              to_char(p.start_date, 'YYYY-MM-DD') AS start_date,
              c.academic_period_id::text AS class_period, fs.class_id IS NOT NULL AS has_class
         FROM fee_structures fs JOIN academic_periods p ON p.id = fs.academic_period_id
         LEFT JOIN classes c ON c.id = fs.class_id
        WHERE fs.tenant_id = $1 AND fs.academic_period_id = $2`,
      [S, target],
    );
    const wrong = copies.filter(
      (c) => c.valid_from !== c.start_date || (c.has_class && c.class_period !== target),
    );
    rec.record(`${prefix}:fee-structures-in-target-year`, copies.length > 0 && wrong.length === 0, {
      detail: `${copies.length} copied structures; ${
        wrong
          .map(
            (c) =>
              `${c.code}: validFrom ${c.valid_from} (year starts ${c.start_date})${c.has_class && c.class_period !== target ? ', class of another year' : ''}`,
          )
          .join('; ') || 'all start on the year start, classes of the new year'
      }`,
    });
  }

  // ── Promotion checks (SQL) ──
  const wrongGrade = await w.q<{ n: string }>(
    `SELECT count(*)::text AS n FROM enrollments t
       JOIN enrollments s ON s.tenant_id = t.tenant_id AND s.student_id = t.student_id
        AND s.academic_period_id = $2
       JOIN grades gs ON gs.id = s.grade_id JOIN grades gt ON gt.id = t.grade_id
      WHERE t.tenant_id = $1 AND t.academic_period_id = $3 AND t.institution_id = $4
        AND gt."order" <> gs."order" + 1`,
    [S, source, target, w.institutionId],
  );
  rec.record(`${prefix}:grade-plus-one`, wrongGrade[0]?.n === '0', {
    detail: `${String(wrongGrade[0]?.n)} target enrolments not at source grade order + 1`,
  });
  const noClass = await w.q<{ n: string }>(
    `SELECT count(*)::text AS n FROM enrollments WHERE tenant_id = $1 AND academic_period_id = $2
        AND institution_id = $3 AND status = 'ENROLLED' AND class_id IS NULL`,
    [S, target, w.institutionId],
  );
  const wrongPeriodClass = await w.q<{ n: string }>(
    `SELECT count(*)::text AS n FROM enrollments e JOIN classes c ON c.id = e.class_id
      WHERE e.tenant_id = $1 AND e.academic_period_id = $2
        AND (c.academic_period_id <> e.academic_period_id OR c.grade_id <> e.grade_id)`,
    [S, target],
  );
  rec.record(
    `${prefix}:placed-in-target-class`,
    noClass[0]?.n === '0' && wrongPeriodClass[0]?.n === '0',
    {
      detail: `${String(noClass[0]?.n)} without class, ${String(wrongPeriodClass[0]?.n)} in a class of another period or grade`,
    },
  );
  const nameMoved = await w.q<{ n: string; total: string }>(
    `SELECT count(*) FILTER (WHERE cs.name <> ct.name)::text AS n, count(*)::text AS total
       FROM enrollments t
       JOIN enrollments s ON s.tenant_id = t.tenant_id AND s.student_id = t.student_id AND s.academic_period_id = $2
       JOIN classes cs ON cs.id = s.class_id JOIN classes ct ON ct.id = t.class_id
      WHERE t.tenant_id = $1 AND t.academic_period_id = $3 AND t.institution_id = $4
        AND EXISTS (SELECT 1 FROM classes x WHERE x.tenant_id = $1 AND x.academic_period_id = $3
                     AND x.grade_id = t.grade_id AND x.name = cs.name AND x.deleted_at IS NULL)`,
    [S, source, target, w.institutionId],
  );
  rec.record(`${prefix}:section-name-kept`, nameMoved[0]?.n === '0', {
    detail: `${String(nameMoved[0]?.n)} of ${String(nameMoved[0]?.total)} promoted students moved to a differently named section although the next grade has their section name`,
  });
  const grad = await w.q<{
    total: string;
    graduated: string;
    exited_ok: string;
    also_target: string;
  }>(
    `WITH top AS (SELECT max("order") AS o FROM grades WHERE tenant_id = $1 AND deleted_at IS NULL)
     SELECT count(*)::text AS total,
            count(*) FILTER (WHERE e.status = 'GRADUATED')::text AS graduated,
            count(*) FILTER (WHERE e.exited_at = p.end_date)::text AS exited_ok,
            count(*) FILTER (WHERE EXISTS (SELECT 1 FROM enrollments t WHERE t.tenant_id = $1
                 AND t.academic_period_id = $3 AND t.student_id = e.student_id))::text AS also_target
       FROM enrollments e JOIN grades g ON g.id = e.grade_id
       JOIN academic_periods p ON p.id = e.academic_period_id, top
      WHERE e.tenant_id = $1 AND e.academic_period_id = $2 AND e.institution_id = $4
        AND g."order" = top.o AND e.status IN ('ENROLLED', 'GRADUATED')`,
    [S, source, target, w.institutionId],
  );
  const g = grad[0];
  rec.record(
    `${prefix}:graduated-terminal`,
    Boolean(g) && g!.total === g!.graduated && g!.total === g!.exited_ok && g!.also_target === '0',
    {
      detail: `terminal grade: ${String(g?.total)} enrolments, ${String(g?.graduated)} GRADUATED, ${String(g?.exited_ok)} with exited_at = source end date, ${String(g?.also_target)} also in the target year`,
    },
  );

  // ── Reruns ──
  const replay = await w.as('admin').post(url, {
    ...base,
    dryRun: false,
    idempotencyKey: usedKey,
  });
  const rs = (replay.json ?? {}) as Summary;
  const fresh = await w.as('admin').post(url, {
    ...base,
    dryRun: false,
    idempotencyKey: `${usedKey}-again`,
  });
  const fs2 = (fresh.json ?? {}) as Summary;
  const finalCounts = await counts(w, target);
  rec.record(
    `${prefix}:rerun-idempotent`,
    replay.status === 200 &&
      rs.enrollments?.promoted === summary.enrollments?.promoted &&
      fresh.status === 200 &&
      fs2.enrollments?.promoted === 0 &&
      fs2.classes?.created === 0,
    {
      detail: `same key -> ${replay.status} promoted ${String(rs.enrollments?.promoted)}; new key -> ${brief(fresh)}; target ${finalCounts}`,
    },
  );
}

/** Students who left at the end of the year get a transfer certificate. */
export async function leaversTc(w: World, source: string, academicYear: string): Promise<void> {
  const leavers = (
    await w.q<{ id: string }>(
      `SELECT student_id::text AS id FROM enrollments WHERE tenant_id = $1 AND academic_period_id = $2
          AND status = 'GRADUATED' ORDER BY 1 LIMIT 3`,
      [S, source],
    )
  ).map((r) => r.id);
  const out: string[] = [];
  let ok = leavers.length > 0;
  for (const id of leavers) {
    const r = await w
      .as('admin')
      .post(`/api/v1/students/${id}/certificates`, { type: 'transfer', academicYear });
    out.push(`${id.slice(0, 8)} -> ${r.status}`);
    if (r.status !== 201) {
      ok = false;
      out.push(brief(r));
    }
  }
  w.rec.record(`tc:leavers-${academicYear}`, ok, {
    detail: `${leavers.length} graduated students: ${out.join('; ')}`,
  });
}

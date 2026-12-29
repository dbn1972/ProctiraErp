/**
 * PR-B7 payroll returns (GET /staff/payroll-returns/<kind>) reconciled against the posted
 * payroll runs (staff_payroll_runs.lines_json, latest unreversed posted run per month),
 * staff_statutory_profiles, staff_contracts and payroll_statutory_settings, row by row.
 * Runs after reconcilePayroll, which posts the seeded month. Needs CA verification;
 * every layout is "format unverified against official spec".
 *
 * Writes on the throwaway stack only: UANs and an ESI IP number on seeded profiles (after
 * the refusal cases), the other months of the month's TDS quarter are posted, the
 * old-regime staff member's profile regime is switched to new and back (review R-B1: the
 * returns must keep the regime recorded on the posted runs), one older contract for the
 * gratuity eligibility case, and settings versions with bonus on (one below the s.12
 * Rs 7,000 ceiling floor, refused, then a valid one).
 */
import { brief, check, CERT, principalFor, q, raw, S, type T13 } from '../harness.js';
import { pdfLiteralStrings, readXlsx, type XlsxCell } from '../parse.js';
import {
  daysInMonth,
  ecrName,
  expectedBonus,
  expectedEcrLine,
  expectedGratuity,
  formatInr,
  loadStatutoryRules,
  taxYearOf,
} from '../recompute.js';
import { T13_PT_ZZ, type SeedResult } from '../seed-extra.js';

const LABEL = 'format unverified against official spec';
const CA = 'needs CA verification';
const BASE = '/api/v1/staff/payroll-returns';

interface Line {
  staffId: string;
  name: string;
  payableDays: number;
  statutory?: Record<string, number> & { notes?: string[] };
}

interface Posted {
  id: string;
  month: string;
  lines: Line[];
}

interface Profile {
  staff_id: string;
  uan: string | null;
  esi_ip_number: string | null;
  pan: string | null;
  pf_enrolled: boolean;
  tax_regime: string;
}

async function posted(h: T13, tenant: string, months: string[]): Promise<Posted[]> {
  return q<Posted>(
    h,
    `SELECT DISTINCT ON (p.month) p.id::text AS id, p.month, p.lines_json AS lines FROM staff_payroll_runs p
      WHERE p.tenant_id = $1 AND p.month = ANY($2::text[]) AND p.status = 'posted'
        AND p.csv_artifact IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM staff_payroll_runs r WHERE r.reverses_run_id = p.id AND r.status = 'reversal')
      ORDER BY p.month, p.created_at DESC`,
    [tenant, months],
  );
}

async function profiles(h: T13): Promise<Map<string, Profile>> {
  const rows = await q<Profile>(
    h,
    `SELECT staff_id::text, uan, esi_ip_number, pan, pf_enrolled, tax_regime
       FROM staff_statutory_profiles WHERE tenant_id = $1`,
    [S],
  );
  return new Map(rows.map((r) => [r.staff_id, r]));
}

const byStaff = (a: Line, b: Line) => a.staffId.localeCompare(b.staffId);
/** The regime recorded on a posted block (PR-B7 R-B1); absent on blocks posted before it. */
function postedRegime(l: Line): 'new' | 'old' | undefined {
  const r = (l.statutory as { taxRegime?: unknown } | undefined)?.taxRegime;
  return r === 'old' || r === 'new' ? r : undefined;
}
const cellValues = (rows: XlsxCell[][]) => rows.map((r) => r.map((c) => c.value));
const rupees = (paise: number) => String(Math.round(paise / 100));
const lastDay = (m: string) => `${m}-${String(daysInMonth(m)).padStart(2, '0')}`;

function quarterOf(month: string): { taxYear: string; quarter: string; months: string[] } {
  const { taxYear, index } = taxYearOf(month);
  const qi = Math.floor(index / 3);
  const start = Number(taxYear.slice(0, 4));
  const months = [0, 1, 2].map((i) =>
    new Date(Date.UTC(start, 3 + qi * 3 + i, 1)).toISOString().slice(0, 7),
  );
  return { taxYear, quarter: `Q${qi + 1}`, months };
}

function taxYearMonths(taxYear: string): string[] {
  const start = Number(taxYear.slice(0, 4));
  return Array.from({ length: 12 }, (_, i) =>
    new Date(Date.UTC(start, 3 + i, 1)).toISOString().slice(0, 7),
  );
}

function headersOk(r: { headers: Record<string, string> }, suffix: string): boolean {
  return (
    r.headers['x-proctira-format-status'] === LABEL &&
    r.headers['x-proctira-verification'] === CA &&
    (r.headers['content-disposition'] ?? '').includes(`_format-unverified.${suffix}`)
  );
}

export async function reconcilePayrollReturns(h: T13, seed: SeedResult): Promise<void> {
  const st = seed.payrollStatutory;
  if (!st || st.staff.length === 0 || !seed.payroll) {
    check(
      h,
      'report:statutory:payroll-returns:seeded',
      false,
      'payroll statutory seed did not run',
    );
    return;
  }
  const month = st.month;
  const admin = h.ctx.tokens.principal('admin', 'S');
  const accountant = h.ctx.tokens.principal('accountant', 'S');
  const rules = loadStatutoryRules(h.ctx.state.repoRoot);
  const idOf = (k: string) => st.staff.find((x) => x.key === k)?.staffId ?? '';
  const secrets = new Set<string>(Object.values(st.identifiers));
  const evidence: Record<string, unknown> = { month };
  const downloaded = new Set<string>();

  // ── EPF ECR ──────────────────────────────────────────────────────────────
  const [run] = await posted(h, S, [month]);
  if (!run) {
    check(h, `report:statutory:epf-ecr:${month}:lines`, false, `no posted run for ${month}`);
    return;
  }
  let prof = await profiles(h);
  const pfLines = run.lines
    .filter(
      (l) =>
        l.statutory &&
        (prof.get(l.staffId)?.pf_enrolled || Number(l.statutory['epfWagesCents']) > 0),
    )
    .sort(byStaff);
  const noUan = pfLines
    .filter((l) => !prof.get(l.staffId)?.uan)
    .map((l) => l.staffId)
    .sort();
  const ecrUrl = `${BASE}/epf-ecr`;
  const refused = await raw(h, accountant, ecrUrl, { query: { month } });
  const refusedIds = (
    (JSON.parse(refused.text || '{}') as { errors?: Array<{ message: string }> }).errors ?? []
  )
    .map((e) => e.message)
    .sort();
  check(
    h,
    `report:statutory:epf-ecr:${month}:missing-uan-refused`,
    noUan.length > 0 &&
      refused.status === 422 &&
      JSON.stringify(refusedIds) === JSON.stringify(noUan) &&
      !refused.text.includes('Statutory T13'),
    `${noUan.length} PF members without UAN; ${refused.status}; ids match ${JSON.stringify(refusedIds) === JSON.stringify(noUan)}`,
  );
  for (const [i, staffId] of noUan.entries()) {
    const uan = `10090000${String(1000 + i).padStart(4, '0')}`;
    secrets.add(uan);
    const r = await h.ctx
      .api()
      .as(admin)
      .put(`/api/v1/staff/${staffId}/statutory-profile`, { uan });
    if (r.status !== 200) check(h, `report:statutory:epf-ecr:${month}:uan-added`, false, brief(r));
  }
  prof = await profiles(h);
  const ecr = await raw(h, accountant, ecrUrl, { query: { month } });
  downloaded.add('epf-ecr');
  const wantEcr = pfLines.map((l) =>
    expectedEcrLine(prof.get(l.staffId)!.uan!, l.name, l.statutory!),
  );
  const gotEcr = ecr.text.split('\n').filter((x, i, a) => !(i === a.length - 1 && x === ''));
  const ecrDiff =
    wantEcr.filter((w, i) => gotEcr[i] !== w).length + Math.abs(wantEcr.length - gotEcr.length);
  check(
    h,
    `report:statutory:epf-ecr:${month}:lines`,
    ecr.status === 200 && wantEcr.length > 0 && ecrDiff === 0,
    `${ecr.status}; ${gotEcr.length} lines vs ${wantEcr.length} PF members; ${ecrDiff} differ; first want ${wantEcr[0] ?? ''} got ${gotEcr[0] ?? ''}`,
  );
  check(
    h,
    `report:statutory:epf-ecr:${month}:separator`,
    ecr.status === 200 &&
      ecr.text.endsWith('\n') &&
      gotEcr.every((l) => l.split('#~#').length === 11 && /^\d{12}#~#/.test(l)) &&
      headersOk(ecr, 'txt'),
    `11 fields per line, no header, LF ends; headers ${ecr.headers['x-proctira-format-status'] ?? ''} / ${ecr.headers['x-proctira-verification'] ?? ''}`,
  );
  evidence['ecrLines'] = gotEcr.length;

  // ── ESI contribution ─────────────────────────────────────────────────────
  const esiLines = run.lines
    .filter((l) => l.statutory && Number(l.statutory['esiWagesCents']) > 0)
    .sort(byStaff);
  const noIp = esiLines.filter((l) => !prof.get(l.staffId)?.esi_ip_number).map((l) => l.staffId);
  const esiUrl = `${BASE}/esi-contribution`;
  if (noIp.length > 0) {
    const r = await raw(h, accountant, esiUrl, { query: { month } });
    check(
      h,
      `report:statutory:esi:${month}:missing-ip-refused`,
      r.status === 422 && noIp.every((id) => r.text.includes(id)),
      `${noIp.length} insured without IP number; ${brief(r)}`,
    );
    for (const [i, staffId] of noIp.entries()) {
      const ip = `31090000${String(10 + i).padStart(2, '0')}`;
      secrets.add(ip);
      await h.ctx
        .api()
        .as(admin)
        .put(`/api/v1/staff/${staffId}/statutory-profile`, { esiIpNumber: ip });
    }
    prof = await profiles(h);
  }
  const esi = await raw(h, accountant, esiUrl, { query: { month } });
  downloaded.add('esi-contribution');
  const esiCells = esi.status === 200 ? readXlsx(esi.buf) : [];
  const wantEsi = esiLines.map((l) => [
    prof.get(l.staffId)!.esi_ip_number!,
    l.name.replace(/\s+/g, ' ').trim(),
    String(l.payableDays),
    String(Math.round(Number(l.statutory!['esiWagesCents'])) / 100),
  ]);
  const gotEsi = cellValues(esiCells.slice(1)).map((r) => r.slice(0, 4));
  const wagesNumeric = esiCells.slice(1).every((r) => r[3]?.type === 'number');
  check(
    h,
    `report:statutory:esi:${month}:rows`,
    esi.status === 200 &&
      wantEsi.length > 0 &&
      JSON.stringify(gotEsi) === JSON.stringify(wantEsi) &&
      esiCells[0]?.[0]?.value === 'IP Number' &&
      wagesNumeric &&
      headersOk(esi, 'xlsx'),
    `${esi.status}; ${gotEsi.length} rows vs ${wantEsi.length}; want ${JSON.stringify(wantEsi[0] ?? [])} got ${JSON.stringify(gotEsi[0] ?? [])}; wages numeric ${wagesNumeric}`,
  );

  // ── TDS quarterly (Form 138 / 24Q) ───────────────────────────────────────
  const qtr = quarterOf(month);
  const tdsQuery = { taxYear: qtr.taxYear, quarter: qtr.quarter };
  const already = await posted(h, S, qtr.months);
  if (already.length < 3) {
    const r = await raw(h, accountant, `${BASE}/tds-quarterly`, { query: tdsQuery });
    check(
      h,
      `report:statutory:tds-quarterly:${qtr.taxYear}:${qtr.quarter}:not-posted-409`,
      r.status === 409,
      brief(r),
    );
    for (const m of qtr.months.filter((x) => !already.some((p) => p.month === x))) {
      const p = await h.ctx
        .api()
        .as(admin)
        .get('/api/v1/staff/payroll/export', { query: { month: m } });
      if (p.status !== 200) check(h, `report:statutory:tds-quarterly:post:${m}`, false, brief(p));
    }
  }
  const quarter = await posted(h, S, qtr.months);
  // R-B1: switch the old-regime member's profile to the new regime after posting (as for
  // next year's choice). The returns for this year must keep the posted (old) regime.
  const tdsStaff = idOf('tds-old-regime');
  const switchRegime = async (taxRegime: 'new' | 'old') => {
    const r = await h.ctx
      .api()
      .as(admin)
      .put(`/api/v1/staff/${tdsStaff}/statutory-profile`, { taxRegime });
    if (r.status !== 200)
      check(h, `report:statutory:tds-quarterly:switch-regime:${taxRegime}`, false, brief(r));
  };
  await switchRegime('new');
  prof = await profiles(h);
  const tdsFile = await raw(h, accountant, `${BASE}/tds-quarterly`, { query: tdsQuery });
  downloaded.add('tds-quarterly');
  const wantTds = quarter
    .sort((a, b) => a.month.localeCompare(b.month))
    .flatMap((p) =>
      p.lines
        .filter((l) => l.statutory)
        .sort(byStaff)
        .map((l) => [
          prof.get(l.staffId)?.pan ?? '',
          l.name.replace(/\s+/g, ' ').trim(),
          p.month,
          rupees(Number(l.statutory!['taxableGrossCents'])),
          rupees(Number(l.statutory!['tdsCents'])),
          lastDay(p.month),
          postedRegime(l) ?? prof.get(l.staffId)?.tax_regime ?? 'new',
        ]),
    );
  const gotTds = tdsFile.status === 200 ? cellValues(readXlsx(tdsFile.buf).slice(1)) : [];
  const sumTds = (rows: string[][]) => rows.reduce((a, r) => a + Number(r[4] ?? 0), 0);
  const postedTds = quarter
    .flatMap((p) => p.lines)
    .reduce((a, l) => a + Number(l.statutory?.['tdsCents'] ?? 0), 0);
  check(
    h,
    `report:statutory:tds-quarterly:${qtr.taxYear}:${qtr.quarter}:deductees`,
    tdsFile.status === 200 &&
      quarter.length === 3 &&
      JSON.stringify(gotTds) === JSON.stringify(wantTds) &&
      sumTds(gotTds) > 0 &&
      Math.abs(sumTds(gotTds) * 100 - postedTds) < 100 * gotTds.length &&
      headersOk(tdsFile, 'xlsx'),
    `${tdsFile.status}; ${gotTds.length} rows vs ${wantTds.length}; file TDS Rs ${sumTds(gotTds)} vs posted ${postedTds / 100}`,
  );
  const mineQ = quarter.flatMap((p) =>
    p.lines.filter((l) => l.staffId === tdsStaff && l.statutory),
  );
  const tdsName = mineQ[0]?.name.replace(/\s+/g, ' ').trim() ?? '';
  const fileRegimes = gotTds.filter((r) => r[1] === tdsName).map((r) => r[6]);
  check(
    h,
    `report:statutory:tds-quarterly:${qtr.taxYear}:${qtr.quarter}:regime-from-posted-run`,
    tdsFile.status === 200 &&
      prof.get(tdsStaff)?.tax_regime === 'new' &&
      mineQ.length === 3 &&
      mineQ.every((l) => postedRegime(l) === 'old') &&
      fileRegimes.length === 3 &&
      fileRegimes.every((r) => r === 'old'),
    `profile now ${prof.get(tdsStaff)?.tax_regime ?? ''}; posted blocks ${mineQ.map((l) => postedRegime(l) ?? 'none').join(',')}; file ${fileRegimes.join(',')}`,
  );
  evidence['tdsQuarter'] = { ...qtr, rows: gotTds.length, tdsRupees: sumTds(gotTds) };

  // ── Form 130 / 16 Part B ─────────────────────────────────────────────────
  const year = await posted(h, S, taxYearMonths(qtr.taxYear));
  const mine = year.flatMap((p) => p.lines.filter((l) => l.staffId === tdsStaff && l.statutory));
  const gross = mine.reduce((a, l) => a + Number(l.statutory!['taxableGrossCents']), 0);
  const tdsSum = mine.reduce((a, l) => a + Number(l.statutory!['tdsCents']), 0);
  const f130 = await raw(h, accountant, `${BASE}/form-130-part-b`, {
    query: { taxYear: qtr.taxYear, staffId: tdsStaff },
  });
  downloaded.add('form-130-part-b');
  const text = f130.status === 200 ? pdfLiteralStrings(f130.buf).join('\n') : '';
  check(
    h,
    `report:statutory:form130:${tdsStaff}:pdf:text`,
    f130.status === 200 &&
      mine.length > 0 &&
      tdsSum > 0 &&
      text.includes(`Rs ${formatInr(gross)}`) &&
      text.includes(`Rs ${formatInr(tdsSum)}`) &&
      text.includes('Part A must be downloaded from TRACES') &&
      text.includes(CA) &&
      text.includes(LABEL),
    `${f130.status}; ${mine.length} posted months; gross Rs ${formatInr(gross)} ${text.includes(`Rs ${formatInr(gross)}`)}; TDS Rs ${formatInr(tdsSum)} ${text.includes(`Rs ${formatInr(tdsSum)}`)}`,
  );
  // R-B1: the profile says new; every posted month of the year says old.
  check(
    h,
    `report:statutory:form130:${tdsStaff}:regime-from-posted-run`,
    f130.status === 200 &&
      prof.get(tdsStaff)?.tax_regime === 'new' &&
      mine.length > 0 &&
      mine.every((l) => postedRegime(l) === 'old') &&
      text.includes('old regime') &&
      !text.includes('new regime') &&
      !text.includes('tax regime not recorded'),
    `profile ${prof.get(tdsStaff)?.tax_regime ?? ''}; ${mine.length} posted months recorded ${[...new Set(mine.map((l) => postedRegime(l) ?? 'none'))].join(',')}; PDF old ${text.includes('old regime')} new ${text.includes('new regime')}`,
  );
  await switchRegime('old');
  prof = await profiles(h);

  // ── Gratuity provision ───────────────────────────────────────────────────
  const asOf = seed.today;
  const y = Number(month.slice(0, 4));
  const old = await h.ctx
    .api()
    .as(admin)
    .post('/api/v1/staff/contracts', {
      staffId: idOf('eps-age-58'),
      contractType: 'permanent',
      startDate: '2016-06-01',
      endDate: `${y - 1}-12-31`,
      salaryBand: 'OLD',
      monthlyGrossCents: 2_000_000,
      basicDaCents: 1_500_000,
      status: 'expired',
    });
  if (old.status >= 300) check(h, 'report:statutory:gratuity:seed-old-contract', false, brief(old));
  const staffRows = await q<{
    id: string;
    name: string;
    off: string | null;
    off_date: string | null;
  }>(
    h,
    `SELECT s.id::text, trim(s.first_name || ' ' || s.last_name) AS name,
            s.custom_data->'__offboard'->>'status' AS off, s.custom_data->'__offboard'->>'effectiveDate' AS off_date
       FROM staff s WHERE s.tenant_id = $1 AND s.deleted_at IS NULL ORDER BY s.id`,
    [S],
  );
  const contracts = await q<{
    staff_id: string;
    start: string;
    end: string | null;
    status: string;
    type: string;
    basic: string | null;
  }>(
    h,
    `SELECT staff_id::text, start_date::text AS start, end_date::text AS "end", status, contract_type AS type,
            basic_da_cents::text AS basic FROM staff_contracts WHERE tenant_id = $1`,
    [S],
  );
  const wantGr: string[][] = [];
  let eligible = 0;
  for (const s of staffRows) {
    if (s.off === 'offboarded' && s.off_date && s.off_date < asOf) continue;
    const mineC = contracts.filter(
      (c) => c.staff_id === s.id && c.status !== 'draft' && c.start <= asOf,
    );
    if (mineC.length === 0) continue;
    const start = mineC.map((c) => c.start).sort()[0]!;
    const inForce = mineC
      .filter((c) => c.status !== 'terminated' && (!c.end || c.end >= asOf))
      .sort((a, b) => b.start.localeCompare(a.start))[0];
    const cur = inForce ?? [...mineC].sort((a, b) => b.start.localeCompare(a.start))[0]!;
    const wages = cur.basic === null ? null : Number(cur.basic);
    const g = expectedGratuity(rules, { asOf, start, contractType: cur.type, wagesCents: wages });
    if (g.eligible) eligible += 1;
    const n = (c: number | null) => (c === null ? '' : rupees(c));
    wantGr.push([
      s.name,
      start,
      cur.type,
      String(g.yearsCounted),
      g.eligible ? 'Y' : 'N',
      n(wages),
      n(g.accruedCents),
      n(g.payableCents),
    ]);
  }
  const gr = await raw(h, accountant, `${BASE}/gratuity-provision`, { query: { asOf } });
  downloaded.add('gratuity-provision');
  const grRows = gr.status === 200 ? cellValues(readXlsx(gr.buf).slice(1)) : [];
  const grNote = grRows.at(-1)?.[0] ?? '';
  const gotGr = grRows.slice(0, -1).map((r) => [r[0], r[1], r[2], r[4], r[5], r[6], r[7], r[8]]);
  check(
    h,
    `report:statutory:gratuity:${asOf}:rows`,
    gr.status === 200 &&
      wantGr.length > 0 &&
      eligible > 0 &&
      JSON.stringify(gotGr) === JSON.stringify(wantGr) &&
      grNote.startsWith(`${LABEL}; ${CA}`) &&
      headersOk(gr, 'xlsx'),
    `${gr.status}; ${gotGr.length} rows vs ${wantGr.length}; ${eligible} eligible; want ${JSON.stringify(wantGr.find((r) => r[4] === 'Y') ?? [])} got ${JSON.stringify(gotGr.find((r) => r[4] === 'Y') ?? [])}`,
  );

  // ── Bonus register ───────────────────────────────────────────────────────
  const fy = qtr.taxYear;
  const off = await raw(h, accountant, `${BASE}/bonus-register`, { query: { financialYear: fy } });
  check(
    h,
    'report:statutory:bonus:not-configured-refused',
    off.status === 422 && off.text.includes('Bonus not configured'),
    brief(off),
  );
  const fyEnd = `${Number(fy.slice(0, 4)) + 1}-03-31`;
  const next = new Date(Date.UTC(y, Number(month.slice(5, 7)), 1)).toISOString().slice(0, 10);
  const cfg = { ratePercent: 8.33, calculationCeilingCents: 700_000 };
  // R-B2: a ceiling below the s.12 floor of Rs 7,000 is refused, not used.
  const low = await h.ctx
    .api()
    .as(admin)
    .post('/api/v1/staff/payroll/statutory-settings', {
      effectiveFrom: next <= fyEnd ? next : `${month}-01`,
      settings: {
        esi: { applicable: true },
        pt: { byState: { ZZ: { slabs: T13_PT_ZZ } } },
        bonus: { applicable: true, ratePercent: 8.33, calculationCeilingCents: 500_000 },
      },
      note: 'aitest t13 bonus ceiling below the s.12 floor',
    });
  const lowR = await raw(h, accountant, `${BASE}/bonus-register`, {
    query: { financialYear: fy },
  });
  check(
    h,
    'report:statutory:bonus:ceiling-below-floor-refused',
    low.status === 201 &&
      lowR.status === 422 &&
      lowR.text.includes('the calculation ceiling must be at least Rs 7,000'),
    `settings ${low.status}; register ${brief(lowR)}`,
  );
  const set = await h.ctx
    .api()
    .as(admin)
    .post('/api/v1/staff/payroll/statutory-settings', {
      effectiveFrom: next <= fyEnd ? next : `${month}-01`,
      settings: {
        esi: { applicable: true },
        pt: { byState: { ZZ: { slabs: T13_PT_ZZ } } },
        bonus: { applicable: true, ...cfg },
      },
      note: 'aitest t13 bonus on',
    });
  if (set.status !== 201) check(h, 'report:statutory:bonus:settings', false, brief(set));
  const fyRuns = await posted(h, S, taxYearMonths(fy));
  const perStaff = new Map<
    string,
    {
      name: string;
      months: Array<{ month: string; payableDays: number; basicDaCents: number | null }>;
    }
  >();
  for (const p of fyRuns.sort((a, b) => a.month.localeCompare(b.month))) {
    const from = `${p.month}-01`;
    const to = lastDay(p.month);
    for (const l of p.lines) {
      // `contracts` was read after the older contract was added above.
      const c = contracts
        .filter(
          (x) =>
            x.staff_id === l.staffId &&
            x.status !== 'terminated' &&
            x.start <= to &&
            (!x.end || x.end >= from),
        )
        .sort((a, b) => b.start.localeCompare(a.start))[0];
      const e = perStaff.get(l.staffId) ?? { name: l.name, months: [] };
      e.name = l.name;
      e.months.push({
        month: p.month,
        payableDays: l.payableDays,
        basicDaCents: c?.basic ? Number(c.basic) : null,
      });
      perStaff.set(l.staffId, e);
    }
  }
  const wantBonus = [...perStaff]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, e]) => {
      const b = expectedBonus(rules, fyEnd, cfg, e.months);
      return [
        e.name.replace(/\s+/g, ' ').trim(),
        String(e.months.length),
        String(b.daysWorked),
        String(b.monthsCounted),
        rupees(b.salaryCents),
        String(cfg.ratePercent),
        rupees(b.bonusCents),
        b.eligible ? 'Y' : 'N',
      ];
    });
  const bonus = await raw(h, accountant, `${BASE}/bonus-register`, {
    query: { financialYear: fy },
  });
  downloaded.add('bonus-register');
  const bRows = bonus.status === 200 ? cellValues(readXlsx(bonus.buf).slice(1)) : [];
  const gotBonus = bRows.slice(0, -1).map((r) => r.slice(0, 8));
  check(
    h,
    'report:statutory:bonus:configured:rows',
    bonus.status === 200 &&
      wantBonus.length > 0 &&
      wantBonus.some((r) => r[7] === 'Y' && Number(r[6]) > 0) &&
      JSON.stringify(gotBonus) === JSON.stringify(wantBonus) &&
      (bRows.at(-1)?.[0] ?? '') === `${LABEL}; ${CA}`,
    `${bonus.status}; ${gotBonus.length} rows vs ${wantBonus.length}; ${fyRuns.length} posted months; want ${JSON.stringify(wantBonus.find((r) => r[7] === 'Y') ?? [])} got ${JSON.stringify(gotBonus.find((r) => r[7] === 'Y') ?? [])}`,
  );

  // ── Roles, tenant isolation, audit ───────────────────────────────────────
  const statuses: string[] = [];
  for (const role of ['registrar', 'teacher']) {
    const r = await raw(h, h.ctx.tokens.principal(role, 'S'), ecrUrl, { query: { month } });
    if (r.status !== 403) statuses.push(`${role} ${r.status}`);
  }
  const reg = await raw(h, accountant, '/api/v1/staff/payroll/export', { query: { month } });
  if (reg.status !== 403) statuses.push(`accountant payroll export ${reg.status}`);
  const bursar = await raw(h, h.ctx.tokens.principal('bursar', 'S'), `${ecrUrl}/summary`, {
    query: { month },
  });
  if (bursar.status !== 200) statuses.push(`bursar summary ${bursar.status}`);
  check(
    h,
    'report:statutory:payroll-returns:roles',
    ecr.status === 200 && statuses.length === 0,
    statuses.join('; ') ||
      'accountant 200, bursar 200, registrar 403, teacher 403, accountant payroll export 403',
  );
  const cert = principalFor(CERT, 'accountant');
  const certEcr = await raw(h, cert, ecrUrl, { query: { month } });
  const certGr = await raw(h, cert, `${BASE}/gratuity-provision/summary`, { query: { asOf } });
  const leaked = [...secrets].filter((v) => certEcr.text.includes(v) || certGr.text.includes(v));
  const sIds = st.staff.map((x) => x.staffId).filter((id) => certGr.text.includes(id));
  const [certPosted] = await posted(h, CERT, [month]);
  check(
    h,
    'report:statutory:payroll-returns:tenant-only',
    (certPosted ? certEcr.status !== 500 : certEcr.status === 409) &&
      certGr.status === 200 &&
      leaked.length === 0 &&
      sIds.length === 0,
    `CERT ECR ${certEcr.status}, gratuity summary ${certGr.status}; ${leaked.length} S identifiers and ${sIds.length} S staff ids in CERT responses`,
  );
  const audits = await q<{ kind: string; body: string }>(
    h,
    `SELECT metadata->>'kind' AS kind, concat_ws(' ', before_values::text, after_values::text, metadata::text) AS body
       FROM audit_log_entries WHERE tenant_id = $1 AND entity_type = 'staff_payroll_return'
        AND metadata->>'action' = 'payroll.return.generate'`,
    [S],
  );
  const kinds = new Set(audits.map((a) => a.kind));
  const missingKinds = [...downloaded].filter((k) => !kinds.has(k));
  const auditLeaks = audits.filter((a) => [...secrets].some((v) => a.body.includes(v)));
  check(
    h,
    'report:statutory:payroll-returns:audit-row',
    missingKinds.length === 0 && auditLeaks.length === 0 && audits.length >= downloaded.size,
    `${audits.length} payroll.return.generate rows; missing kinds ${missingKinds.join(',') || 'none'}; ${auditLeaks.length} contain an identifier`,
  );
  evidence['downloaded'] = [...downloaded];
  evidence['auditRows'] = audits.length;
  evidence['ecrNameRule'] = ecrName('A#~#B');
  h.evidence['payrollReturns'] = evidence;
}

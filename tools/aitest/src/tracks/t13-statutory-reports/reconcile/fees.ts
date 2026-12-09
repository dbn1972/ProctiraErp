/**
 * Fees reports for tenant S: dues (JSON and CSV), the ledger trial balance
 * and the receipts register, each recomputed from parent_fee_invoices,
 * parent_fee_payments, fee structures/instalments, fee_ledger_entries and
 * parent_fee_receipts.
 */
import { brief, check, q, raw, S, staff, TZ, type T13 } from '../harness.js';
import { csvObjects, parseCsv } from '../parse.js';
import {
  addDays,
  describeDiff,
  diffOk,
  diffRows,
  expectedDues,
  type DuesExpectation,
  type Row,
  type SourceInvoice,
} from '../recompute.js';
import type { SeedResult } from '../seed-extra.js';

async function sourceInvoices(h: T13, dueDateRule: 'local' | 'utc'): Promise<SourceInvoice[]> {
  const rows = await q<{
    id: string;
    invoice_number: string | null;
    student_id: string;
    class_id: string | null;
    status: string;
    amount: string;
    due: string | null;
    paid: string;
    valid_from: string | null;
    structure_id: string | null;
  }>(
    h,
    `SELECT i.id::text, i.invoice_number, i.student_id::text, i.class_id::text, i.status, i.amount_cents::text AS amount,
            CASE WHEN i.due_at IS NULL THEN NULL
                 WHEN $3 = 'utc' THEN (i.due_at AT TIME ZONE 'UTC')::date::text
                 ELSE (i.due_at AT TIME ZONE $2)::date::text END AS due,
            COALESCE((SELECT SUM(p.amount_cents) FROM parent_fee_payments p
                       WHERE p.tenant_id = i.tenant_id AND p.invoice_id = i.id AND p.status = 'succeeded'), 0)::text AS paid,
            fs.valid_from::text, i.structure_id::text
       FROM parent_fee_invoices i LEFT JOIN fee_structures fs ON fs.id = i.structure_id AND fs.tenant_id = i.tenant_id
      WHERE i.tenant_id = $1`,
    [S, TZ, dueDateRule],
  );
  const inst = await q<{ structure_id: string; due_offset_days: number; amount: string }>(
    h,
    `SELECT structure_id::text, due_offset_days, amount_cents::text AS amount FROM fee_structure_instalments WHERE tenant_id = $1`,
    [S],
  );
  return rows.map((r) => {
    const schedule =
      r.structure_id && r.valid_from
        ? inst
            .filter((x) => x.structure_id === r.structure_id)
            .map((x) => ({
              dueDate: addDays(r.valid_from!, x.due_offset_days),
              amountCents: Number(x.amount),
            }))
        : undefined;
    return {
      id: r.id,
      invoiceNumber: r.invoice_number,
      studentId: r.student_id,
      classId: r.class_id,
      status: r.status,
      amountCents: Number(r.amount),
      dueDate: r.due,
      paidCents: Number(r.paid),
      ...(schedule && schedule.length ? { schedule } : {}),
    };
  });
}

function compareDues(want: DuesExpectation, got: DuesExpectation) {
  const byClass = diffRows(
    want.byClass as Row[],
    got.byClass as Row[],
    (r) => String(r['classId']),
    ['openCount', 'overdueCount', 'openCents', 'overdueCents'],
  );
  const byStatus = diffRows(
    want.byStatus as Row[],
    got.byStatus as Row[],
    (r) => String(r['status']),
    ['count', 'amountCents'],
  );
  const overdue = diffRows(
    want.overdue as Row[],
    got.overdue as Row[],
    (r) => String(r['invoiceId']),
    ['invoiceNumber', 'studentId', 'classId', 'amountCents', 'overdueCents', 'overdueDays'],
  );
  return { byClass, byStatus, overdue };
}

export async function reconcileFees(h: T13, seed: SeedResult): Promise<void> {
  const bursar = staff(h, 'bursar');
  const today = seed.today;
  // Dues JSON as of now, and as of an explicit local date.
  for (const variant of [
    { label: 'now', query: {} as Record<string, string>, day: today },
    { label: 'asOf+1', query: { asOf: addDays(today, 1) }, day: addDays(today, 1) },
  ]) {
    const id = `report:fees-dues:${variant.label}`;
    const r = await h.ctx
      .api()
      .as(bursar)
      .get('/api/v1/fees/reports/dues', { query: variant.query });
    if (r.status !== 200) {
      check(h, `${id}:generated`, false, brief(r));
      continue;
    }
    const got = r.json as DuesExpectation;
    const want = expectedDues(await sourceInvoices(h, 'local'), variant.day);
    const d = compareDues(want, got);
    check(h, `${id}:by-status`, diffOk(d.byStatus), describeDiff(d.byStatus));
    const utc = compareDues(expectedDues(await sourceInvoices(h, 'utc'), variant.day), got);
    const utcExplains = diffOk(utc.byClass) && diffOk(utc.overdue);
    check(
      h,
      `${id}:by-class`,
      diffOk(d.byClass),
      describeDiff(d.byClass),
      !diffOk(d.byClass) && utcExplains ? 'dues-utc-due-date' : 'unexpected',
    );
    check(
      h,
      `${id}:overdue-list`,
      diffOk(d.overdue),
      `${got.overdue.length} overdue rows vs ${want.overdue.length}; ${describeDiff(d.overdue)}`,
      !diffOk(d.overdue) && utcExplains ? 'dues-utc-due-date' : 'unexpected',
    );
    const seededIds = new Set(seed.fees.invoices.map((i) => i.id));
    const sIds = new Set((await sourceInvoices(h, 'local')).map((i) => i.id));
    const foreign = got.overdue.filter((o) => !sIds.has(o.invoiceId));
    check(
      h,
      `${id}:tenant-only`,
      foreign.length === 0,
      `${foreign.length} overdue rows are not tenant S invoices`,
    );
    if (variant.label === 'now') {
      h.evidence['feesDues'] = {
        byClass: got.byClass.length,
        byStatus: got.byStatus,
        overdue: got.overdue.length,
        seeded: [...seededIds].length,
      };
      // CSV form equals the JSON byClass rows.
      const c = await raw(h, bursar, '/api/v1/fees/reports/dues', { query: { format: 'csv' } });
      const csv = c.status === 200 ? csvObjects(parseCsv(c.text)) : [];
      const cd = diffRows(got.byClass as Row[], csv, (x) => String(x['classId']), [
        'openCount',
        'overdueCount',
        'openCents',
        'overdueCents',
      ]);
      check(
        h,
        'report:fees-dues:csv-equals-json',
        c.status === 200 && diffOk(cd),
        `${c.status}; ${describeDiff(cd)}`,
      );
      // Totals line: Σ byClass equals Σ outstanding.
      const sumOpen = got.byClass.reduce((s, x) => s + x.openCents, 0);
      const wantOpen = want.byClass.reduce((s, x) => s + x.openCents, 0);
      check(
        h,
        'report:fees-dues:total-outstanding',
        sumOpen === wantOpen,
        `Σ openCents ${sumOpen} vs source ${wantOpen}`,
      );
    }
  }

  // Trial balance.
  const tb = await h.ctx.api().as(bursar).get('/api/v1/fees/ledger/trial-balance');
  const rows = await q<{ account: string; debit: string; credit: string }>(
    h,
    `SELECT account, COALESCE(SUM(amount_cents) FILTER (WHERE side = 'debit'), 0)::text AS debit,
            COALESCE(SUM(amount_cents) FILTER (WHERE side = 'credit'), 0)::text AS credit
       FROM fee_ledger_entries WHERE tenant_id = $1 GROUP BY account`,
    [S],
  );
  const got = tb.json as
    | {
        debitCents: number;
        creditCents: number;
        accounts: Record<string, number>;
        balanced: boolean;
      }
    | undefined;
  const debit = rows.reduce((s, r) => s + Number(r.debit), 0);
  const credit = rows.reduce((s, r) => s + Number(r.credit), 0);
  const acctBad = rows
    .filter((r) => (got?.accounts?.[r.account] ?? 0) !== Number(r.debit) - Number(r.credit))
    .map(
      (r) =>
        `${r.account}: want ${Number(r.debit) - Number(r.credit)} got ${String(got?.accounts?.[r.account])}`,
    );
  check(
    h,
    'report:fees-trial-balance:totals',
    tb.status === 200 &&
      got?.debitCents === debit &&
      got?.creditCents === credit &&
      acctBad.length === 0,
    `${tb.status}; debit ${String(got?.debitCents)}/${debit} credit ${String(got?.creditCents)}/${credit}; ${acctBad.join('; ') || 'accounts equal'}`,
  );
  check(
    h,
    'report:fees-trial-balance:balanced',
    debit === credit && got?.balanced === true,
    `debit ${debit} credit ${credit}`,
  );
  const [cash] = await q<{ cash: string; paid: string }>(
    h,
    `SELECT COALESCE((SELECT SUM(CASE side WHEN 'debit' THEN amount_cents ELSE -amount_cents END) FROM fee_ledger_entries
                       WHERE tenant_id = $1 AND account = 'cash'), 0)::text AS cash,
            (COALESCE((SELECT SUM(amount_cents) FROM parent_fee_payments WHERE tenant_id = $1 AND status = 'succeeded'), 0)
             - COALESCE((SELECT SUM(amount_cents) FROM fee_refunds WHERE tenant_id = $1 AND status = 'posted'), 0))::text AS paid`,
    [S],
  );
  check(
    h,
    'report:fees-trial-balance:cash-equals-net-collections',
    Number(cash?.cash) === Number(cash?.paid),
    `cash account ${String(cash?.cash)} vs Σ succeeded payments − refunds ${String(cash?.paid)}`,
  );

  // Receipts register (cursor pages).
  const receipts: Array<Record<string, unknown>> = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const r = await h.ctx
      .api()
      .as(bursar)
      .get('/api/v1/fees/receipts', { query: { limit: '100', ...(cursor ? { cursor } : {}) } });
    if (r.status !== 200) {
      check(h, 'report:fees-receipts:listed', false, brief(r));
      break;
    }
    const body = r.json as { data: Array<Record<string, unknown>>; nextCursor: string | null };
    receipts.push(...body.data);
    cursor = body.nextCursor;
    pages += 1;
  } while (cursor && pages < 50);
  const src = await q<Record<string, unknown>>(
    h,
    `SELECT r.id::text AS id, r.invoice_id::text AS "invoiceId", r.payment_id::text AS "paymentId",
            r.receipt_number AS "receiptNumber", r.amount_cents::int AS "amountCents", p.amount_cents::int AS paid, p.status
       FROM parent_fee_receipts r LEFT JOIN parent_fee_payments p ON p.id = r.payment_id AND p.tenant_id = r.tenant_id
      WHERE r.tenant_id = $1`,
    [S],
  );
  const rd = diffRows(src, receipts, (r) => String(r['id']), [
    'invoiceId',
    'paymentId',
    'receiptNumber',
    'amountCents',
  ]);
  check(
    h,
    'report:fees-receipts:rows',
    diffOk(rd),
    `${receipts.length} receipts vs ${src.length}; ${describeDiff(rd)}`,
  );
  const badAmount = src.filter(
    (r) => r['amountCents'] !== r['paid'] || r['status'] !== 'succeeded',
  );
  check(
    h,
    'report:fees-receipts:amount-equals-payment',
    badAmount.length === 0,
    `${badAmount.length} receipts differ from their payment`,
  );
  const [unreceipted] = await q<{ n: string }>(
    h,
    `SELECT count(*)::text AS n FROM parent_fee_payments p WHERE p.tenant_id = $1 AND p.status = 'succeeded'
        AND NOT EXISTS (SELECT 1 FROM parent_fee_receipts r WHERE r.tenant_id = p.tenant_id AND r.payment_id = p.id)`,
    [S],
  );
  check(
    h,
    'report:fees-receipts:one-per-payment',
    Number(unreceipted?.n) === 0,
    `${String(unreceipted?.n)} succeeded payments without a receipt`,
  );
  const numbers = receipts.map((r) => String(r['receiptNumber']));
  check(
    h,
    'report:fees-receipts:numbers-unique',
    new Set(numbers).size === numbers.length,
    `${numbers.length} receipt numbers`,
  );
  h.evidence['feesReceipts'] = { receipts: receipts.length };
}

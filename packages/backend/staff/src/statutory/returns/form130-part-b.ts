/**
 * PR-B7 Form 130 Part B (Form 16 Part B for tax year 2025-26 and earlier): one PDF page per
 * staff member with the salary and tax figures from posted runs and the tax declaration.
 * Part A must be downloaded from TRACES. Needs CA verification; format unverified.
 */
import { PdfDocument, PdfFlow } from '@proctira/pdf-lite';

import { NEEDS_CA_LABEL } from '../rule-registry.js';

import type { AnnualSalary } from './annual-salary.js';
import { UNVERIFIED_FORMAT_LABEL } from './format-source.js';

export interface Form130Entry {
  staffId: string;
  name: string;
  pan: string;
  annual: AnnualSalary;
}

export interface Form130Context {
  taxYear: string;
  certificateForm: string;
  act: string;
  salarySection: string;
  deductorName: string | null;
  tan: string | null;
}

/** Indian digit grouping, whole rupees: 1234567 paise -> "12,346". */
export function formatRupees(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const s = String(Math.abs(Math.round(cents / 100)));
  if (s.length <= 3) return `${sign}${s}`;
  const head = s.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${sign}${head},${s.slice(-3)}`;
}

export function form130Title(ctx: Form130Context): string {
  return `${ctx.certificateForm} Part B (data) - tax year ${ctx.taxYear}`;
}

export function buildForm130PartB(entries: readonly Form130Entry[], ctx: Form130Context): Buffer {
  const title = form130Title(ctx);
  const doc = new PdfDocument({ title, author: 'ProctiraERP Payroll' });
  const flow = new PdfFlow(doc, {
    header: title,
    footer: `Part A must be downloaded from TRACES · ${NEEDS_CA_LABEL} · ${UNVERIFIED_FORMAT_LABEL} · page {page} of {pages}`,
  });
  entries.forEach((e, i) => {
    if (i > 0) flow.newPage();
    const a = e.annual;
    const r = (c: number) => `Rs ${formatRupees(c)}`;
    flow.heading(title, 14);
    flow.paragraph(
      `${ctx.act}, section ${ctx.salarySection}. Statement of figures for Part B; not the prescribed form.`,
    );
    flow.keyValue('Employer (deductor)', ctx.deductorName ?? 'not set in statutory settings');
    flow.keyValue('TAN', ctx.tan ?? 'not set in statutory settings');
    flow.keyValue('Employee', e.name);
    flow.keyValue('PAN', e.pan || 'PAN not on file');
    flow.keyValue('Tax regime', a.regime === 'new' ? 'new regime' : 'old regime');
    flow.keyValue('Months posted', `${a.monthsPosted} of 12`);
    flow.spacer();
    flow.keyValue('1. Gross salary, this employer', r(a.grossSalaryCents));
    flow.keyValue('2. Income from previous employers', r(a.previousEmployerIncomeCents));
    flow.keyValue('3. Standard deduction', r(a.deductions.standardDeductionCents));
    flow.keyValue('4. Professional tax', r(a.deductions.professionalTaxCents));
    flow.keyValue('5. 80C (incl. employee EPF)', r(a.deductions.sec80cCents));
    flow.keyValue('6. 80D', r(a.deductions.sec80dCents));
    flow.keyValue('7. HRA exemption', r(a.deductions.hraExemptCents));
    flow.keyValue('8. Other deductions', r(a.deductions.otherCents));
    flow.keyValue('9. Total taxable income', r(a.taxableIncomeCents));
    if (a.tax) {
      flow.keyValue('10. Tax on total income', r(a.tax.slabTaxCents));
      flow.keyValue('11. Rebate u/s 87A', r(a.tax.rebateCents));
      flow.keyValue('12. Health and education cess', r(a.tax.cessCents));
      flow.keyValue('13. Tax payable', r(a.taxPayableCents ?? 0));
    } else {
      flow.keyValue('10-13. Tax', 'manual computation required (surcharge not computed)');
    }
    flow.keyValue('14. TDS by this employer', r(a.tdsDeductedCents));
    flow.keyValue('15. TDS by previous employers', r(a.previousEmployerTdsCents));
    if (a.balanceCents !== null) {
      flow.keyValue(
        a.balanceCents >= 0 ? '16. Balance to deduct' : '16. Deducted in excess',
        r(Math.abs(a.balanceCents)),
      );
    }
    flow.spacer();
    for (const f of a.flags) flow.paragraph(`Note: ${f}`, { size: 8 });
    flow.paragraph(
      `Part A must be downloaded from TRACES. ${NEEDS_CA_LABEL}; ${UNVERIFIED_FORMAT_LABEL}.`,
      { size: 8 },
    );
  });
  return flow.finish();
}

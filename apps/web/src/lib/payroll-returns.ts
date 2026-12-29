/**
 * PR-B7: the payroll returns the web offers (shared by the page, the server action and the
 * download proxy). Each kind lists the query parameters it takes and their formats; the
 * gateway validates again. Every return: format unverified against official spec, needs CA
 * verification.
 */
export const PAYROLL_RETURN_KINDS = [
  'epf-ecr',
  'esi-contribution',
  'tds-quarterly',
  'form-130-part-b',
  'gratuity-provision',
  'bonus-register',
] as const;

export type PayrollReturnKind = (typeof PAYROLL_RETURN_KINDS)[number];

export const UNVERIFIED_FORMAT_LABEL = 'format unverified against official spec';
export const NEEDS_CA_LABEL = 'needs CA verification';

const PARAM_PATTERNS: Record<string, RegExp> = {
  month: /^\d{4}-(0[1-9]|1[0-2])$/,
  taxYear: /^\d{4}-\d{2}$/,
  financialYear: /^\d{4}-\d{2}$/,
  quarter: /^Q[1-4]$/,
  part: /^(deductees|salary-details)$/,
  asOf: /^\d{4}-\d{2}-\d{2}$/,
  staffId: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
};

export const PAYROLL_RETURN_PARAMS: Record<PayrollReturnKind, readonly string[]> = {
  'epf-ecr': ['month'],
  'esi-contribution': ['month'],
  'tds-quarterly': ['taxYear', 'quarter', 'part'],
  'form-130-part-b': ['taxYear', 'staffId'],
  'gratuity-provision': ['asOf'],
  'bonus-register': ['financialYear'],
};

const REQUIRED: Record<PayrollReturnKind, readonly string[]> = {
  'epf-ecr': ['month'],
  'esi-contribution': ['month'],
  'tds-quarterly': ['taxYear', 'quarter'],
  'form-130-part-b': ['taxYear'],
  'gratuity-provision': ['asOf'],
  'bonus-register': ['financialYear'],
};

export const PAYROLL_RETURN_TITLES: Record<PayrollReturnKind, string> = {
  'epf-ecr': 'EPF ECR (monthly member file)',
  'esi-contribution': 'ESI monthly contribution',
  'tds-quarterly': 'TDS quarterly data (Form 138 / 24Q)',
  'form-130-part-b': 'Form 130 / Form 16 Part B',
  'gratuity-provision': 'Gratuity provision register',
  'bonus-register': 'Bonus register',
};

export function isPayrollReturnKind(value: string): value is PayrollReturnKind {
  return (PAYROLL_RETURN_KINDS as readonly string[]).includes(value);
}

/**
 * The query string for `kind` from `input`: only the kind's parameters, each matching its
 * format; empty values are dropped. Returns null when a required one is missing or invalid.
 */
export function payrollReturnQuery(
  kind: PayrollReturnKind,
  input: Readonly<Record<string, string | null | undefined>>,
): string | null {
  const out = new URLSearchParams();
  for (const name of PAYROLL_RETURN_PARAMS[kind]) {
    const value = (input[name] ?? '').trim();
    if (!value) {
      if (REQUIRED[kind].includes(name)) return null;
      continue;
    }
    if (!PARAM_PATTERNS[name]!.test(value)) return null;
    out.set(name, value);
  }
  return out.toString();
}

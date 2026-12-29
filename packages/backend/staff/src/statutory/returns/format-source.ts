/**
 * PR-B7: where each payroll return's layout comes from, and the labels every return carries.
 *
 * The label strings are the program's single wording (the same as the report package's
 * statutory format source in PR-A). Never write "compliant", "official" or "ready to file".
 */
export const UNVERIFIED_FORMAT_LABEL = 'format unverified against official spec';
export { NEEDS_CA_LABEL } from '../rule-registry.js';

export interface FormatSource {
  /** What the layout was checked against. */
  title: string;
  url: string;
  /** Version or date of the specification as cited. */
  version: string;
  retrievedOn: string;
  /** Only 'verified' after a field-by-field check against the official document. */
  status: 'verified' | 'unverified' | 'no-official-format';
  note: string;
}

export interface ReturnFormat {
  kind: PayrollReturnKind;
  /** Form name shown to the user; the TDS forms depend on the tax year (see formNameFor). */
  formName: string;
  source: FormatSource;
  /** Column headers (XLSX) or field names in order (ECR text). */
  fields: readonly string[];
}

export type PayrollReturnKind =
  | 'epf-ecr'
  | 'esi-contribution'
  | 'tds-quarterly'
  | 'form-130-part-b'
  | 'gratuity-provision'
  | 'bonus-register';

export const PAYROLL_RETURN_KINDS: readonly PayrollReturnKind[] = [
  'epf-ecr',
  'esi-contribution',
  'tds-quarterly',
  'form-130-part-b',
  'gratuity-provision',
  'bonus-register',
];

/** The label shown for a source status. */
export function formatStatusLabel(source: FormatSource): string {
  return source.status === 'verified'
    ? 'format checked against the cited spec'
    : UNVERIFIED_FORMAT_LABEL;
}

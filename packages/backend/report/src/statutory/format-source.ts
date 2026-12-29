/**
 * Where a statutory output's layout comes from, and the two labels every
 * statutory output carries (program decision e, plan 0.3).
 *
 * `verified` is reserved for a layout checked field by field against an
 * official file specification. No Group A report reaches it: UDISE+ is entered
 * on the UDISE+ portal (the DCF is a data capture form, not an upload file), and
 * the attendance register, tuition certificate and PM POSHAN counts have no
 * prescribed national file layout.
 */
export type FormatStatus = 'verified' | 'unverified' | 'no-official-format';

export interface FormatSource {
  /** Title of the document the layout follows (or the reason there is none). */
  title: string;
  /** Public URL of the document; null when no official format exists. */
  url: string | null;
  /** Version or date as printed on the document. */
  version: string;
  /** ISO date the document was retrieved for this program. */
  retrievedOn: string;
  status: FormatStatus;
  /** What was and was not checked against the document. */
  note: string;
}

/** One label string everywhere (plan 0.3). */
export const UNVERIFIED_FORMAT_LABEL = 'format unverified against official spec';

/** Money outputs (80C certificate, payroll, returns) also carry this label. */
export const NEEDS_CA_LABEL = 'needs CA verification';

/** Label shown for a format source, never a compliance claim. */
export function formatStatusLabel(source: FormatSource): string {
  if (source.status === 'verified') return 'format checked against the cited official document';
  if (source.status === 'no-official-format') return 'no official format prescribed';
  return UNVERIFIED_FORMAT_LABEL;
}

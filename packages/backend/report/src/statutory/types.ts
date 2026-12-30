import type { PgQueryable } from '@proctira/database';

import type { CatalogueEntry, CatalogueReportFormat } from '../catalogue.js';
import type { ReportTable } from '../generators.js';

import type { FormatSource } from './format-source.js';

/**
 * Statutory report keys: Group A (PR-A), the CBSE candidate exports (PR-CBSE)
 * and the Group C files (PR-C8: APAAR, RTE claim, NSP verification).
 */
export const STATUTORY_REPORT_KEYS = [
  'attendance_register_monthly',
  'tuition_fee_certificate',
  'udise_plus_dcf',
  'pm_poshan_meal_counts',
  'cbse_registration_ix_xi',
  'cbse_loc_x_xii',
  'apaar_id_template',
  'rte_reimbursement_claim',
  'nsp_verification_list',
] as const;

export type StatutoryReportKey = (typeof STATUTORY_REPORT_KEYS)[number];

export interface StatutorySheet {
  /** Worksheet name (unique, at most 31 characters). */
  name: string;
  table: ReportTable;
}

/** One printed page of a per-person PDF (the tuition certificate). */
export interface StatutoryPdfPage {
  heading: string;
  /** Label/value rows drawn under the heading. */
  facts: Array<[string, string]>;
  paragraphs: string[];
}

export interface StatutoryOutput {
  /** Data sheets. CSV writes the first sheet only, then the label rows. */
  sheets: StatutorySheet[];
  /** Lines printed before the data in the PDF and on the XLSX About sheet. */
  preamble: string[];
  /** Lines printed after the data in the PDF and on the XLSX About sheet. */
  footnotes: string[];
  /** The export-gaps table (UDISE+): every format field the system does not hold. */
  gaps: ReportTable | null;
  /** When set, the PDF prints these pages (one per person) instead of the sheets. */
  pdfPages?: StatutoryPdfPage[];
}

/**
 * PR-A review S-1: the schools (institution ids) a school-bound caller may read,
 * by the PRC-H004 rule (`isSchoolBoundPrincipal`), or null when the caller may
 * read every school of the tenant (board/tenant admin, or no institution list).
 * An empty list allows no school (fail closed).
 */
export type StatutorySchoolScope = readonly string[] | null;

export interface StatutoryContext {
  /** Tenant IANA time zone (date windows such as the financial year). */
  timeZone: string;
  /** Schools the caller may read; every provider query stays inside them. */
  schools: StatutorySchoolScope;
}

export type StatutoryFilterSpec = CatalogueEntry['filters'][number];

export interface StatutoryDefinition {
  key: StatutoryReportKey;
  name: string;
  /** Authority or scheme the report serves (not a claim of acceptance). */
  authority: string;
  description: string;
  formats: readonly CatalogueReportFormat[];
  filters: readonly StatutoryFilterSpec[];
  /**
   * Non-admin roles entitled to the report. Report managers (the admin set in
   * report-access.ts, including principal) are always entitled; portal roles never.
   */
  roles: ReadonlySet<string>;
  /** Money output: carries the `needs CA verification` label. */
  money: boolean;
  /** PR-CBSE: custom_data keys the school must define for the report (shown on screen). */
  customFields?: { student: readonly string[]; institution: readonly string[] };
  formatSource: FormatSource;
  /** Synchronous filter validation; throws ValidationError. Runs before any read. */
  validate(filters: Record<string, unknown>): void;
  /**
   * Tenant-scoped checks that must pass before a run row is written (the entity
   * exists in the tenant and, for a school-bound caller, belongs to one of
   * `schools`; required configuration is present). Throws ValidationError /
   * NotFoundError (404 for another school, so its ownership is not disclosed).
   */
  precheck(
    client: PgQueryable,
    tenantId: string,
    filters: Record<string, unknown>,
    schools: StatutorySchoolScope,
  ): Promise<void>;
  load(
    client: PgQueryable,
    tenantId: string,
    filters: Record<string, unknown>,
    ctx: StatutoryContext,
  ): Promise<StatutoryOutput>;
}

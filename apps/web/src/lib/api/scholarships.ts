/**
 * Scholarship service client.
 *
 * Validates: Requirement 11.1 — scholarship programs, applications,
 * approvals, and disbursements.
 */
import { majorUnitsToCents } from '@proctira/common';
import { GatewayError, gatewayFetch } from './gateway';
import { fetchList, type ListResult } from './list-result';

/** PRC-M113/M114: server-side filters + paging for scholarship lists. */
export interface ScholarshipListParams {
  page?: number;
  pageSize?: number;
  status?: string;
  search?: string;
  programId?: string;
  paymentStatus?: string;
}

/** PRC-M114: UI application status tab -> backend status list (server-side filter). */
export const APPLICATION_STATUS_QUERY: Record<ScholarshipApplication['status'], string> = {
  PENDING: 'draft,withdrawn',
  UNDER_REVIEW: 'submitted,under_review',
  APPROVED: 'approved',
  REJECTED: 'rejected',
};

function listQuery(params: ScholarshipListParams): string {
  const q = new URLSearchParams();
  q.set('page', String(Math.max(1, Math.floor(params.page ?? 1))));
  q.set('pageSize', String(Math.min(100, Math.max(1, Math.floor(params.pageSize ?? 20)))));
  for (const key of ['status', 'search', 'programId', 'paymentStatus'] as const) {
    const value = params[key];
    if (value) q.set(key, value);
  }
  return `?${q.toString()}`;
}

function mapList<T>(
  result: ListResult<Record<string, unknown>>,
  map: (raw: Record<string, unknown>) => T,
): ListResult<T> {
  return result.ok ? { ...result, items: result.items.map(map) } : result;
}

/** PRC-M113: 404 -> null (not found); any other failure is an error, not "missing". */
function throwUnlessNotFound(
  result: { status: number; error?: { code?: string; message?: string } | null },
  what: string,
): null {
  if (result.status === 404) return null;
  throw new GatewayError({
    status: result.status,
    code: result.error?.code ?? 'GATEWAY_ERROR',
    message: result.error?.message ?? `Failed to load ${what} (${result.status})`,
  });
}

export interface ScholarshipProgram {
  id: string;
  name: string;
  code: string;
  /**
   * PRC-M482: true when `code` was read from a legacy "Code:" line in the
   * description (no value in the code column yet); the next save writes it to
   * the column.
   */
  codeFromLegacyDescription?: boolean;
  totalSlots: number;
  /** PRC-L268 (D1): award per recipient in integer minor units (paise for INR). */
  awardAmountCents: number;
  /** Display-only major units, derived from awardAmountCents. */
  awardAmount: number;
  currency: string;
  applicationStartDate: string;
  applicationEndDate: string;
  status: 'DRAFT' | 'OPEN' | 'CLOSED' | 'ARCHIVED';
  description?: string | null;
}

export interface ScholarshipApplication {
  id: string;
  applicantName: string;
  applicantId: string;
  programId: string;
  programName: string;
  submittedAt: string;
  status: 'PENDING' | 'UNDER_REVIEW' | 'APPROVED' | 'REJECTED';
  totalScore?: number | null;
  /** ISO timestamp of the approve / reject decision (G-911). */
  reviewedAt: string | null;
  reviewerId: string | null;
  reviewNotes: string | null;
  /** PRC-L436 (DR49): declared annual family income as a band; never the raw figure. */
  familyIncomeBand: string | null;
}

/**
 * PRC-L436 (DR49): approvers see applicant financial data only as bands. Default annual
 * family-income bands in INR (upper bound exclusive); the raw figure is dropped on mapping.
 */
export const FAMILY_INCOME_BANDS: ReadonlyArray<{ below: number; label: string }> = [
  { below: 100_000, label: 'Below ₹1 lakh' },
  { below: 250_000, label: '₹1 lakh – ₹2.5 lakh' },
  { below: 500_000, label: '₹2.5 lakh – ₹5 lakh' },
  { below: 800_000, label: '₹5 lakh – ₹8 lakh' },
  { below: Number.POSITIVE_INFINITY, label: '₹8 lakh and above' },
];

export function familyIncomeBand(income: unknown): string | null {
  if (typeof income !== 'number' || !Number.isFinite(income) || income < 0) return null;
  return FAMILY_INCOME_BANDS.find((band) => income < band.below)?.label ?? null;
}

export interface ApplicationDecisionInput {
  comment?: string;
  /** Approve only — queue the first instalment today (gateway default: true). */
  scheduleFirstDisbursement?: boolean;
}

export interface ScholarshipDisbursement {
  id: string;
  applicationId: string;
  applicantName: string;
  programName: string;
  /** PRC-L268 (D1): integer minor units from the gateway's amountCents. */
  amountCents: number;
  /** Display-only major units, derived from amountCents. */
  amount: number;
  currency: string;
  paymentDate: string;
  /** PRC-L435: when the transfer was paid (ISO date or timestamp), null until paid. */
  paidDate: string | null;
  /** PRC-L435: bank/UTR or cheque reference recorded with the payment. */
  transactionReference: string | null;
  paymentMethod: 'BANK_TRANSFER' | 'CHEQUE' | 'CASH';
  status: 'SCHEDULED' | 'PROCESSING' | 'PROCESSED' | 'FAILED' | 'CANCELLED';
}

export interface CreateScholarshipProgramInput {
  name: string;
  code?: string;
  description?: string;
  applicationStartDate: string;
  applicationEndDate: string;
  totalSlots: number;
  awardAmount: number;
  currency?: string;
  eligibilityNotes?: string;
}

export interface UpdateScholarshipProgramInput {
  name?: string;
  /** PRC-M482: programme code column (letters, digits, hyphens; stored upper-case). */
  code?: string;
  description?: string;
  applicationStartDate?: string;
  applicationEndDate?: string;
  totalSlots?: number;
  amountPerRecipient?: number;
  currency?: string;
  status?: 'draft' | 'open' | 'closed' | 'archived';
}

export interface UpdateDisbursementInput {
  paymentStatus: 'scheduled' | 'processing' | 'paid' | 'failed' | 'cancelled';
  paidDate?: string;
  transactionReference?: string;
  notes?: string;
}

function slugCode(name: string, fallback?: string): string {
  if (fallback && fallback.trim()) return fallback.trim().toUpperCase();
  return (
    name
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 24) || 'PROGRAM'
  );
}

/**
 * PRC-L268 (D1): money read from the gateway as integer minor units. The integer
 * `*Cents` field wins; a major-unit value is converted exactly (at most 2 decimals).
 * A missing or malformed amount throws instead of silently becoming 0.
 */
export function gatewayMoneyCents(cents: unknown, major: unknown, what: string): number {
  if (typeof cents === 'number' && Number.isSafeInteger(cents) && cents >= 0) return cents;
  if (typeof cents === 'string' && /^\d+$/.test(cents) && Number.isSafeInteger(Number(cents))) {
    return Number(cents);
  }
  if (typeof major === 'number' || (typeof major === 'string' && major.trim() !== '')) {
    try {
      return majorUnitsToCents(major);
    } catch {
      // fall through to the malformed error below
    }
  }
  throw new Error(`Gateway returned a missing or malformed ${what} amount`);
}

/** PRC-L268 (D1): integer minor units sent to the gateway; rejects sub-cent input. */
function toRequestCents(major: number): number {
  return majorUnitsToCents(major);
}

/** PRC-M482: legacy rows kept the code as a "Code: X" line inside the description. */
const LEGACY_CODE_LINE = /^[ \t]*Code:[ \t]*([A-Za-z0-9-]+)[ \t]*(?:\r?\n|$)/m;

/**
 * PRC-M482: splits a legacy "Code: X" line out of a description, so the code
 * is shown once and an edit of the description cannot drop or duplicate it.
 */
export function splitLegacyProgramCode(description: string | null): {
  code: string | null;
  description: string | null;
} {
  if (!description) return { code: null, description };
  const match = LEGACY_CODE_LINE.exec(description);
  if (!match) return { code: null, description };
  const rest = (
    description.slice(0, match.index) + description.slice(match.index + match[0].length)
  ).trim();
  return { code: match[1]!.toUpperCase(), description: rest || null };
}

export function mapProgram(raw: Record<string, unknown>): ScholarshipProgram {
  const name = String(raw.name ?? '');
  const legacy = splitLegacyProgramCode((raw.description as string | null | undefined) ?? null);
  const columnCode = typeof raw.code === 'string' && raw.code.trim() ? raw.code.trim() : null;
  // The code column wins; a legacy line is still stripped from the description.
  const description = legacy.description;
  const codeFromDescription = columnCode ? undefined : (legacy.code ?? undefined);
  const awardAmountCents = gatewayMoneyCents(
    raw.awardAmountCents ?? raw.amountPerRecipientCents,
    raw.awardAmount ?? raw.amountPerRecipient,
    'scholarship award',
  );
  return {
    id: String(raw.id ?? ''),
    name,
    code: slugCode(name, columnCode ?? codeFromDescription ?? ''),
    ...(codeFromDescription ? { codeFromLegacyDescription: true } : {}),
    totalSlots: Number(raw.totalSlots ?? 0),
    awardAmountCents,
    awardAmount: awardAmountCents / 100,
    currency: String(raw.currency ?? 'INR'),
    applicationStartDate: String(raw.applicationStartDate ?? '').slice(0, 10),
    applicationEndDate: String(raw.applicationEndDate ?? '').slice(0, 10),
    status: String(raw.status ?? 'DRAFT').toUpperCase() as ScholarshipProgram['status'],
    description,
  };
}

function mapApplication(raw: Record<string, unknown>): ScholarshipApplication {
  const statusRaw = String(raw.status ?? 'PENDING')
    .toUpperCase()
    .replace(/-/g, '_');
  let status: ScholarshipApplication['status'] = 'PENDING';
  if (statusRaw === 'UNDER_REVIEW' || statusRaw === 'SUBMITTED') status = 'UNDER_REVIEW';
  else if (statusRaw === 'APPROVED') status = 'APPROVED';
  else if (statusRaw === 'REJECTED') status = 'REJECTED';

  return {
    id: String(raw.id ?? ''),
    applicantName: String(raw.applicantName ?? raw.studentName ?? 'Applicant'),
    applicantId: String(raw.applicantId ?? raw.studentId ?? ''),
    programId: String(raw.programId ?? ''),
    programName: String(raw.programName ?? '—'),
    submittedAt: String(raw.submittedAt ?? raw.createdAt ?? '').slice(0, 10),
    status,
    totalScore:
      raw.totalScore === null || raw.totalScore === undefined ? null : Number(raw.totalScore),
    reviewedAt: raw.reviewedAt ? String(raw.reviewedAt) : null,
    reviewerId: raw.reviewerId ? String(raw.reviewerId) : null,
    reviewNotes: raw.reviewNotes ? String(raw.reviewNotes) : null,
    familyIncomeBand: familyIncomeBand(
      (raw.financialInfo as { familyIncome?: unknown } | null | undefined)?.familyIncome,
    ),
  };
}

/** PRC-M111: every backend payment status keeps its own meaning. */
const DISBURSEMENT_STATUS: Record<string, ScholarshipDisbursement['status']> = {
  scheduled: 'SCHEDULED',
  processing: 'PROCESSING',
  paid: 'PROCESSED',
  processed: 'PROCESSED',
  failed: 'FAILED',
  cancelled: 'CANCELLED',
  canceled: 'CANCELLED',
};

export function mapDisbursement(raw: Record<string, unknown>): ScholarshipDisbursement {
  const paymentStatus = String(raw.status ?? raw.paymentStatus ?? 'scheduled').toLowerCase();
  const status: ScholarshipDisbursement['status'] =
    DISBURSEMENT_STATUS[paymentStatus] ?? 'SCHEDULED';
  const amountCents = gatewayMoneyCents(raw.amountCents, raw.amount, 'disbursement');

  return {
    id: String(raw.id ?? ''),
    applicationId: String(raw.applicationId ?? ''),
    applicantName: String(raw.applicantName ?? raw.recipientName ?? '—'),
    programName: String(raw.programName ?? '—'),
    amountCents,
    amount: amountCents / 100,
    currency: String(raw.currency ?? 'INR'),
    paymentDate: String(raw.paymentDate ?? raw.scheduledDate ?? '').slice(0, 10),
    paidDate: typeof raw.paidDate === 'string' && raw.paidDate ? raw.paidDate : null,
    transactionReference:
      typeof raw.transactionReference === 'string' && raw.transactionReference.trim()
        ? raw.transactionReference.trim()
        : null,
    paymentMethod: String(raw.paymentMethod ?? 'BANK_TRANSFER')
      .toUpperCase()
      .replace('BANK_TRANSFER', 'BANK_TRANSFER') as ScholarshipDisbursement['paymentMethod'],
    status,
  };
}

export async function listScholarshipPrograms(
  params: ScholarshipListParams = {},
): Promise<ListResult<ScholarshipProgram>> {
  const result = await fetchList<Record<string, unknown>>(
    `/scholarships/programs${listQuery({ pageSize: 100, ...params })}`,
    { next: { revalidate: 0 } },
  );
  return mapList(result, mapProgram);
}

export async function getScholarshipProgram(id: string): Promise<ScholarshipProgram | null> {
  const result = await gatewayFetch<Record<string, unknown>>(
    `/scholarships/programs/${encodeURIComponent(id)}`,
    {
      throwOnError: false,
      next: { revalidate: 0 },
    },
  );
  if (result.ok && result.data) return mapProgram(result.data);
  return throwUnlessNotFound(result, 'scholarship program');
}

export async function createScholarshipProgram(
  input: CreateScholarshipProgramInput,
): Promise<ScholarshipProgram> {
  // PRC-M482: the code goes to its own column, not into the description.
  const description = [input.description, input.eligibilityNotes].filter(Boolean).join('\n');
  const code = input.code?.trim().toUpperCase() || undefined;

  const awardCents = toRequestCents(input.awardAmount);
  const result = await gatewayFetch<Record<string, unknown>>('/scholarships/programs', {
    method: 'POST',
    json: {
      name: input.name,
      code,
      description: description || undefined,
      applicationStartDate: input.applicationStartDate,
      applicationEndDate: input.applicationEndDate,
      totalSlots: input.totalSlots,
      // PRC-L268: integer minor units are authoritative; major units are derived.
      amountPerRecipientCents: awardCents,
      amountPerRecipient: awardCents / 100,
      currency: input.currency ?? 'INR',
      eligibility: {},
    },
  });
  if (!result.data) {
    throw new GatewayError({
      status: result.status,
      code: result.error?.code ?? 'CREATE_FAILED',
      message: result.error?.message ?? 'Failed to create scholarship program',
    });
  }
  return mapProgram(result.data);
}

/** PRC-M482: the format the code column accepts (db/sql/332), upper-case. */
const PROGRAM_CODE_COLUMN = /^[A-Z0-9][A-Z0-9-]{0,31}$/;

export interface UpdateScholarshipProgramOptions {
  /**
   * PRC-M482: a code read from a legacy "Code:" description line. It moves to
   * the code column when the column accepts it; otherwise (bad format, or 409/400
   * from the gateway, e.g. another programme already has it) the update is sent
   * without `code` and the line is put back into the description.
   */
  legacyCode?: string;
}

export async function updateScholarshipProgram(
  id: string,
  input: UpdateScholarshipProgramInput,
  options: UpdateScholarshipProgramOptions = {},
): Promise<ScholarshipProgram> {
  const legacyCode = options.legacyCode?.trim().toUpperCase();
  if (!legacyCode) return putScholarshipProgram(id, input);
  const rest: UpdateScholarshipProgramInput = { ...input };
  delete rest.code;
  if (PROGRAM_CODE_COLUMN.test(legacyCode)) {
    try {
      return await putScholarshipProgram(id, { ...rest, code: legacyCode });
    } catch (error) {
      if (!(error instanceof GatewayError) || (error.status !== 409 && error.status !== 400)) {
        throw error;
      }
    }
  }
  // An omitted description keeps the stored one, which still holds the line.
  return putScholarshipProgram(id, {
    ...rest,
    ...(rest.description ? { description: `Code: ${legacyCode}\n${rest.description}` } : {}),
  });
}

async function putScholarshipProgram(
  id: string,
  input: UpdateScholarshipProgramInput,
): Promise<ScholarshipProgram> {
  // PRC-L268: integer minor units are authoritative; major units are derived.
  const cents =
    input.amountPerRecipient === undefined ? undefined : toRequestCents(input.amountPerRecipient);
  const body =
    cents === undefined
      ? input
      : { ...input, amountPerRecipientCents: cents, amountPerRecipient: cents / 100 };
  const result = await gatewayFetch<Record<string, unknown>>(
    `/scholarships/programs/${encodeURIComponent(id)}`,
    {
      method: 'PUT',
      json: body,
    },
  );
  if (!result.data) {
    throw new GatewayError({
      status: result.status,
      code: result.error?.code ?? 'UPDATE_FAILED',
      message: result.error?.message ?? 'Failed to update scholarship program',
    });
  }
  return mapProgram(result.data);
}

export async function listScholarshipApplications(
  params: ScholarshipListParams = {},
): Promise<ListResult<ScholarshipApplication>> {
  const result = await fetchList<Record<string, unknown>>(
    `/scholarships/applications${listQuery(params)}`,
    { next: { revalidate: 0 } },
  );
  return mapList(result, mapApplication);
}

export async function getScholarshipApplication(
  id: string,
): Promise<ScholarshipApplication | null> {
  const result = await gatewayFetch<Record<string, unknown>>(
    `/scholarships/applications/${encodeURIComponent(id)}`,
    {
      throwOnError: false,
      next: { revalidate: 0 },
    },
  );
  if (result.ok && result.data) return mapApplication(result.data);
  return throwUnlessNotFound(result, 'scholarship application');
}

async function decideApplication(
  id: string,
  decision: 'approve' | 'reject',
  input: ApplicationDecisionInput,
): Promise<ScholarshipApplication> {
  const result = await gatewayFetch<Record<string, unknown>>(
    `/scholarships/applications/${encodeURIComponent(id)}/${encodeURIComponent(decision)}`,
    { method: 'POST', json: input, throwOnError: false },
  );
  if (!result.ok || !result.data) {
    throw new GatewayError({
      status: result.status,
      code: result.error?.code ?? 'DECISION_FAILED',
      message: result.error?.message ?? `Failed to ${decision} application`,
    });
  }
  return mapApplication(result.data);
}

/** `POST /scholarships/applications/:id/approve` — reviewer comes from the session JWT. */
export function approveScholarshipApplication(id: string, input: ApplicationDecisionInput = {}) {
  return decideApplication(id, 'approve', input);
}

/** `POST /scholarships/applications/:id/reject` */
export function rejectScholarshipApplication(id: string, input: ApplicationDecisionInput = {}) {
  return decideApplication(id, 'reject', input);
}

export async function listScholarshipDisbursements(
  params: ScholarshipListParams = {},
): Promise<ListResult<ScholarshipDisbursement>> {
  const result = await fetchList<Record<string, unknown>>(
    `/scholarships/disbursements${listQuery(params)}`,
    { next: { revalidate: 0 } },
  );
  return mapList(result, mapDisbursement);
}

export async function updateDisbursement(
  id: string,
  input: UpdateDisbursementInput,
): Promise<ScholarshipDisbursement> {
  const result = await gatewayFetch<Record<string, unknown>>(
    `/scholarships/disbursements/${encodeURIComponent(id)}`,
    {
      method: 'PUT',
      json: input,
    },
  );
  if (!result.data) {
    throw new GatewayError({
      status: result.status,
      code: result.error?.code ?? 'UPDATE_FAILED',
      message: result.error?.message ?? 'Failed to update disbursement',
    });
  }
  return mapDisbursement(result.data);
}

/** PRC-M111: money totals grouped per currency (never summed across currencies). */
export function totalsByCurrency(
  rows: ReadonlyArray<{ amountCents: number; currency: string }>,
): Array<{ currency: string; totalCents: number; total: number }> {
  // PRC-L268: sum integer minor units, never floats.
  const totals = new Map<string, number>();
  for (const row of rows) {
    const currency = row.currency || 'INR';
    totals.set(currency, (totals.get(currency) ?? 0) + row.amountCents);
  }
  return [...totals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, totalCents]) => ({ currency, totalCents, total: totalCents / 100 }));
}

'use server';
/**
 * Statutory PR-A — server action for generating a statutory report. Inputs are
 * shape-checked here; the report package validates every filter again and
 * decides whether the caller's role may run the report.
 */
import { z } from 'zod';
import { generateStatutoryReport } from '@/lib/api/statutory-reports';

export interface StatutoryActionState {
  status: 'idle' | 'success' | 'error';
  message?: string;
  artifactId?: string;
  sha256?: string;
  fieldErrors?: Record<string, string>;
}

const REPORT_KEYS = [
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILTER_RULES: Record<string, { pattern: RegExp; message: string }> = {
  classId: { pattern: UUID, message: 'Choose a class' },
  institutionId: { pattern: UUID, message: 'Choose a school' },
  academicPeriodId: { pattern: UUID, message: 'Choose an academic period' },
  studentId: { pattern: UUID, message: 'Enter a student ID (UUID)' },
  month: { pattern: /^\d{4}-(0[1-9]|1[0-2])$/, message: 'Enter the month as YYYY-MM' },
  financialYear: { pattern: /^\d{4}-\d{2}$/, message: 'Enter the financial year as YYYY-YY' },
  classLevel: { pattern: /^(IX|X|XI|XII)$/, message: 'Choose a class level' },
  programId: { pattern: UUID, message: 'Choose a scholarship program' },
};

const schema = z.object({
  reportKey: z.enum(REPORT_KEYS),
  format: z.enum(['PDF', 'XLSX', 'CSV']),
  filters: z.record(z.string(), z.string().max(100)),
});

export async function generateStatutoryReportAction(input: {
  reportKey: string;
  format: string;
  filters: Record<string, string>;
}): Promise<StatutoryActionState> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    return { status: 'error', message: 'Choose a report and a format.' };
  }
  const filters: Record<string, string> = {};
  const fieldErrors: Record<string, string> = {};
  for (const [key, raw] of Object.entries(parsed.data.filters)) {
    const value = raw.trim();
    if (!value) continue;
    const rule = FILTER_RULES[key];
    if (!rule) continue;
    if (!rule.pattern.test(value)) fieldErrors[key] = rule.message;
    else filters[key] = value;
  }
  if (Object.keys(fieldErrors).length > 0) {
    return { status: 'error', message: 'Check the highlighted fields.', fieldErrors };
  }
  const result = await generateStatutoryReport({
    reportKey: parsed.data.reportKey,
    format: parsed.data.format,
    filters,
  });
  if (!result.run) {
    return { status: 'error', message: result.error ?? 'Failed to generate the report.' };
  }
  return {
    status: 'success',
    message: 'Report ready.',
    artifactId: result.run.artifactId ?? undefined,
    sha256: result.run.sha256 ?? undefined,
  };
}

/**
 * @vitest-environment node
 *
 * Statutory PR-A — the generate server action: shape and filter checks before
 * any gateway call, unknown filter keys dropped, and the run mapped on success.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const generateStatutoryReport = vi.fn();
vi.mock('@/lib/api/statutory-reports', () => ({
  generateStatutoryReport: (...a: unknown[]) => generateStatutoryReport(...a),
}));

import { generateStatutoryReportAction } from './actions';

const CLASS = '00000000-0000-4000-8000-0000000000c1';

beforeEach(() => generateStatutoryReport.mockReset());

describe('generateStatutoryReportAction', () => {
  it('rejects an unknown report key or format without calling the gateway', async () => {
    expect(
      (
        await generateStatutoryReportAction({
          reportKey: 'students_roster',
          format: 'CSV',
          filters: {},
        })
      ).status,
    ).toBe('error');
    expect(
      (
        await generateStatutoryReportAction({
          reportKey: 'udise_plus_dcf',
          format: 'DOCX',
          filters: {},
        })
      ).status,
    ).toBe('error');
    expect(generateStatutoryReport).not.toHaveBeenCalled();
  });

  it('returns field errors for malformed filters', async () => {
    const res = await generateStatutoryReportAction({
      reportKey: 'attendance_register_monthly',
      format: 'PDF',
      filters: { classId: 'nope', month: '2026-13' },
    });
    expect(res.status).toBe('error');
    expect(res.fieldErrors).toEqual({
      classId: 'Choose a class',
      month: 'Enter the month as YYYY-MM',
    });
    expect(generateStatutoryReport).not.toHaveBeenCalled();
  });

  it('sends only known, non-empty filters and maps the run', async () => {
    generateStatutoryReport.mockResolvedValue({
      run: { artifactId: 'a1', sha256: 'abc' },
      status: 201,
    });
    const res = await generateStatutoryReportAction({
      reportKey: 'attendance_register_monthly',
      format: 'PDF',
      filters: { classId: CLASS, month: '2026-11', studentId: '', evil: 'x' },
    });
    expect(generateStatutoryReport).toHaveBeenCalledWith({
      reportKey: 'attendance_register_monthly',
      format: 'PDF',
      filters: { classId: CLASS, month: '2026-11' },
    });
    expect(res).toMatchObject({ status: 'success', artifactId: 'a1', sha256: 'abc' });
  });

  it('PR-CBSE: sends the CBSE class level and refuses an unknown one', async () => {
    const bad = await generateStatutoryReportAction({
      reportKey: 'cbse_registration_ix_xi',
      format: 'XLSX',
      filters: { institutionId: CLASS, academicPeriodId: CLASS, classLevel: 'VIII' },
    });
    expect(bad.fieldErrors).toEqual({ classLevel: 'Choose a class level' });
    expect(generateStatutoryReport).not.toHaveBeenCalled();
    generateStatutoryReport.mockResolvedValue({
      run: { artifactId: 'a2', sha256: 'def' },
      status: 201,
    });
    const ok = await generateStatutoryReportAction({
      reportKey: 'cbse_loc_x_xii',
      format: 'CSV',
      filters: { institutionId: CLASS, academicPeriodId: CLASS, classLevel: 'XII' },
    });
    expect(generateStatutoryReport).toHaveBeenCalledWith({
      reportKey: 'cbse_loc_x_xii',
      format: 'CSV',
      filters: { institutionId: CLASS, academicPeriodId: CLASS, classLevel: 'XII' },
    });
    expect(ok.status).toBe('success');
  });
  it('PR-C8: accepts the Group C keys and checks the program id', async () => {
    const bad = await generateStatutoryReportAction({
      reportKey: 'nsp_verification_list',
      format: 'XLSX',
      filters: { programId: 'not-a-uuid' },
    });
    expect(bad.fieldErrors).toEqual({ programId: 'Choose a scholarship program' });
    expect(generateStatutoryReport).not.toHaveBeenCalled();
    generateStatutoryReport.mockResolvedValue({
      run: { artifactId: 'a3', sha256: 'ghi' },
      status: 201,
    });
    for (const [reportKey, filters] of [
      ['nsp_verification_list', { programId: CLASS }],
      ['apaar_id_template', { institutionId: CLASS, academicPeriodId: CLASS }],
      ['rte_reimbursement_claim', { institutionId: CLASS, academicPeriodId: CLASS }],
    ] as const) {
      const ok = await generateStatutoryReportAction({ reportKey, format: 'CSV', filters });
      expect(ok.status).toBe('success');
      expect(generateStatutoryReport).toHaveBeenLastCalledWith({
        reportKey,
        format: 'CSV',
        filters,
      });
    }
  });

  it('passes the gateway refusal message through', async () => {
    generateStatutoryReport.mockResolvedValue({
      run: null,
      status: 400,
      error: 'PM POSHAN eligible classes not configured for this institution',
    });
    const res = await generateStatutoryReportAction({
      reportKey: 'pm_poshan_meal_counts',
      format: 'XLSX',
      filters: { institutionId: CLASS, month: '2026-11' },
    });
    expect(res).toMatchObject({
      status: 'error',
      message: 'PM POSHAN eligible classes not configured for this institution',
    });
  });
});

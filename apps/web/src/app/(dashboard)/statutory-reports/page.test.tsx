/**
 * Statutory PR-A — render tests for /statutory-reports: access checked before
 * any read, one form per entitled report with its format label and the CA
 * label on money reports, school picker loading classes and periods, and an
 * honest banner when the catalogue cannot be loaded.
 */
import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hasAccess = vi.fn(async () => true);
vi.mock('@/lib/auth/domain-route-access', () => ({
  hasDashboardDomainRouteAccess: (...a: unknown[]) => hasAccess(...(a as [])),
}));
const listStatutoryReports = vi.fn();
vi.mock('@/lib/api/statutory-reports', () => ({
  listStatutoryReports: (...a: unknown[]) => listStatutoryReports(...a),
}));
const listInstitutions = vi.fn();
const listInstitutionClasses = vi.fn();
const listAcademicPeriods = vi.fn();
vi.mock('@/lib/api/institutions', () => ({
  listInstitutions: (...a: unknown[]) => listInstitutions(...a),
  listInstitutionClasses: (...a: unknown[]) => listInstitutionClasses(...a),
  listAcademicPeriods: (...a: unknown[]) => listAcademicPeriods(...a),
}));
const listScholarshipPrograms = vi.fn();
vi.mock('@/lib/api/scholarships', () => ({
  listScholarshipPrograms: (...a: unknown[]) => listScholarshipPrograms(...a),
}));
vi.mock('./actions', () => ({ generateStatutoryReportAction: vi.fn() }));

import StatutoryReportsPage from './page';

const INST = '00000000-0000-4000-8000-0000000000e1';

function report(key: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    reportKey: key,
    name,
    authority: 'MoE',
    description: `${name} description`,
    format: ['XLSX'],
    filters: [
      { key: 'institutionId', label: 'School', type: 'select', required: true },
      { key: 'classId', label: 'Class', type: 'select', required: true },
      { key: 'month', label: 'Month (YYYY-MM)', type: 'text', required: true },
    ],
    formatStatus: 'unverified',
    formatLabel: 'format unverified against official spec',
    verificationLabel: null,
    formatSource: {
      title: 'UDISE+ DCF 2025-26',
      url: null,
      version: 'AY 2025-26',
      retrievedOn: '2026-12-28',
      status: 'unverified',
      note: '',
    },
    ...extra,
  };
}

beforeEach(() => {
  hasAccess.mockReset();
  hasAccess.mockResolvedValue(true);
  listStatutoryReports.mockReset();
  listInstitutions.mockReset();
  listInstitutionClasses.mockReset();
  listAcademicPeriods.mockReset();
  listScholarshipPrograms.mockReset();
  listScholarshipPrograms.mockResolvedValue({
    ok: true,
    items: [{ id: 'prog-1', name: 'Pre-Matric 2026-27' }],
  });
  listInstitutions.mockResolvedValue([
    { id: INST, name: 'Sunrise', code: '0704', status: 'active', areaId: null },
  ]);
  listInstitutionClasses.mockResolvedValue([
    { id: 'c1', name: '8-A', gradeId: 'g', academicPeriodId: 'p' },
  ]);
  listAcademicPeriods.mockResolvedValue([
    { id: 'p1', name: 'AY 2026-27', startDate: '', endDate: '', isActive: true },
  ]);
});

describe('StatutoryReportsPage', () => {
  it('denies before any read when the route check fails', async () => {
    hasAccess.mockResolvedValue(false);
    render(await StatutoryReportsPage({}));
    expect(listStatutoryReports).not.toHaveBeenCalled();
    expect(listInstitutions).not.toHaveBeenCalled();
  });

  it('shows one form per entitled report with its labels', async () => {
    listStatutoryReports.mockResolvedValue({
      ok: true,
      reports: [
        report('udise_plus_dcf', 'UDISE+ DCF workbook'),
        report('tuition_fee_certificate', 'Tuition fee certificate', {
          formatLabel: 'no official format prescribed',
          verificationLabel: 'needs CA verification',
        }),
      ],
    });
    render(await StatutoryReportsPage({}));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Statutory reports');
    const udise = screen.getByTestId('statutory-report-udise_plus_dcf');
    expect(within(udise).getByText('format unverified against official spec')).toBeInTheDocument();
    expect(within(udise).queryByText('needs CA verification')).toBeNull();
    const tuition = screen.getByTestId('statutory-report-tuition_fee_certificate');
    expect(within(tuition).getByText('needs CA verification')).toBeInTheDocument();
    expect(within(udise).getByLabelText(/Month/)).toBeInTheDocument();
    expect(within(udise).getAllByRole('button', { name: 'Generate' })).toHaveLength(1);
    expect(listInstitutionClasses).not.toHaveBeenCalled();
    expect(listScholarshipPrograms).not.toHaveBeenCalled();
  });

  it('PR-C8: shows the APAAR, RTE and NSP cards with program choices and labels', async () => {
    listStatutoryReports.mockResolvedValue({
      ok: true,
      reports: [
        report('apaar_id_template', 'APAAR ID data template', {
          format: ['XLSX', 'CSV'],
          filters: [
            { key: 'institutionId', label: 'School', type: 'select', required: true },
            { key: 'academicPeriodId', label: 'Academic period', type: 'select', required: true },
          ],
          customFields: {
            student: ['pen', 'apaarId', 'motherName', 'fatherName'],
            institution: [],
          },
        }),
        report('rte_reimbursement_claim', 'RTE 12(1)(c) reimbursement claim sheet', {
          verificationLabel: 'needs CA verification',
          filters: [
            { key: 'institutionId', label: 'School', type: 'select', required: true },
            { key: 'academicPeriodId', label: 'Academic year', type: 'select', required: true },
          ],
          customFields: { student: ['rteQuota'], institution: ['rteReimbursementPerChildCents'] },
        }),
        report('nsp_verification_list', 'NSP scholarship verification list', {
          filters: [
            { key: 'programId', label: 'Scholarship program', type: 'select', required: true },
          ],
        }),
      ],
    });
    render(await StatutoryReportsPage({}));
    expect(listScholarshipPrograms).toHaveBeenCalledTimes(1);
    const nsp = screen.getByTestId('statutory-report-nsp_verification_list');
    expect(within(nsp).getByRole('option', { name: 'Pre-Matric 2026-27' })).toBeInTheDocument();
    expect(within(nsp).getByText('format unverified against official spec')).toBeInTheDocument();
    const apaar = screen.getByTestId('statutory-report-apaar_id_template');
    const note = within(apaar).getByTestId('statutory-custom-fields');
    expect(note).toHaveTextContent('pen, apaarId, motherName, fatherName');
    expect(note).not.toHaveTextContent('School:');
    const rte = screen.getByTestId('statutory-report-rte_reimbursement_claim');
    expect(within(rte).getByText('needs CA verification')).toBeInTheDocument();
    expect(within(rte).getByTestId('statutory-custom-fields')).toHaveTextContent(
      'rteReimbursementPerChildCents',
    );
  });

  it('PR-C8: a failed program list leaves the program as a typed ID', async () => {
    listScholarshipPrograms.mockResolvedValue({ ok: false, kind: 'denied', status: 403 });
    listStatutoryReports.mockResolvedValue({
      ok: true,
      reports: [
        report('nsp_verification_list', 'NSP scholarship verification list', {
          filters: [
            { key: 'programId', label: 'Scholarship program', type: 'select', required: true },
          ],
        }),
      ],
    });
    render(await StatutoryReportsPage({}));
    const nsp = screen.getByTestId('statutory-report-nsp_verification_list');
    expect(within(nsp).getByLabelText(/Scholarship program/).tagName).toBe('INPUT');
  });

  it('loads classes and periods for the chosen school', async () => {
    listStatutoryReports.mockResolvedValue({
      ok: true,
      reports: [report('attendance_register_monthly', 'Register')],
    });
    render(await StatutoryReportsPage({ searchParams: Promise.resolve({ institutionId: INST }) }));
    expect(listInstitutionClasses).toHaveBeenCalledWith(INST);
    const panel = screen.getByTestId('statutory-report-attendance_register_monthly');
    expect(within(panel).getByRole('option', { name: '8-A' })).toBeInTheDocument();
  });

  it('PR-CBSE: shows the class-level choices and the custom fields to define', async () => {
    listStatutoryReports.mockResolvedValue({
      ok: true,
      reports: [
        report('cbse_registration_ix_xi', 'CBSE Class IX/XI registration data', {
          format: ['XLSX', 'CSV'],
          filters: [
            { key: 'institutionId', label: 'School', type: 'select', required: true },
            { key: 'academicPeriodId', label: 'Academic period', type: 'select', required: true },
            {
              key: 'classLevel',
              label: 'Class level',
              type: 'select',
              required: true,
              options: [
                { value: 'IX', label: 'Class IX' },
                { value: 'XI', label: 'Class XI' },
              ],
            },
          ],
          customFields: {
            student: ['motherName', 'fatherName', 'category', 'cbseSubjectCodes'],
            institution: ['cbseAffiliationNo', 'cbseSchoolNo'],
          },
        }),
      ],
    });
    render(await StatutoryReportsPage({ searchParams: Promise.resolve({ institutionId: INST }) }));
    const panel = screen.getByTestId('statutory-report-cbse_registration_ix_xi');
    const level = within(panel).getByLabelText(/Class level/);
    expect(
      within(level)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Select…', 'Class IX', 'Class XI']);
    expect(within(panel).getByRole('option', { name: 'AY 2026-27' })).toBeInTheDocument();
    const note = within(panel).getByTestId('statutory-custom-fields');
    expect(note).toHaveTextContent('motherName, fatherName, category, cbseSubjectCodes');
    expect(note).toHaveTextContent('cbseAffiliationNo, cbseSchoolNo');
    expect(within(panel).getByText('format unverified against official spec')).toBeInTheDocument();
    expect(within(panel).queryByText('needs CA verification')).toBeNull();
  });
  it('ignores a malformed school id and says when the catalogue is unavailable', async () => {
    listStatutoryReports.mockResolvedValue({ ok: false, reports: [] });
    render(
      await StatutoryReportsPage({ searchParams: Promise.resolve({ institutionId: "x' OR 1=1" }) }),
    );
    expect(listInstitutionClasses).not.toHaveBeenCalled();
    expect(screen.getByText(/could not be loaded/)).toBeInTheDocument();
  });
});

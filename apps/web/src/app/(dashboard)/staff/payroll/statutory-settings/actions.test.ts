/**
 * PR-B6: statutory settings / profile / declaration server actions and the form model.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/api/staff', () => ({
  appendPayrollStatutorySettings: vi.fn(),
  putStaffStatutoryProfile: vi.fn(),
  putStaffTaxDeclaration: vi.fn(),
}));

import {
  appendPayrollStatutorySettings,
  putStaffStatutoryProfile,
  putStaffTaxDeclaration,
} from '@/lib/api/staff';

import {
  appendStatutorySettingsAction,
  saveStatutoryProfileAction,
  saveTaxDeclarationAction,
} from './actions';
import {
  buildStatutorySettings,
  formFromSettings,
  type StatutorySettingsFormInput,
} from './settings-form-model';

const STAFF = '770e8400-e29b-41d4-a716-446655440002';

const base: StatutorySettingsFormInput = {
  effectiveMonth: '2026-10',
  ptStates: [],
  esiApplicable: false,
  esiEmployerCode: '',
  epfRestrictToCeiling: true,
  epfEstablishmentCode: '',
  tdsTan: '',
  tdsDeductorName: '',
  bonusApplicable: false,
  bonusRatePercent: '',
  note: '',
};

// Test-only fake state ZZ (no real state's rates are shipped).
const zz = {
  stateCode: 'zz',
  slabs: [
    { fromRupees: '0', toRupees: '9999', amountRupees: '0', februaryRupees: '' },
    { fromRupees: '10000', toRupees: '14999', amountRupees: '150', februaryRupees: '' },
    { fromRupees: '15000', toRupees: '', amountRupees: '200', februaryRupees: '300' },
  ],
};

describe('buildStatutorySettings (rupees -> paise)', () => {
  it('empty PT means no pt key (payroll says "PT not configured")', () => {
    const r = buildStatutorySettings(base);
    expect(r).toMatchObject({ ok: true, effectiveFrom: '2026-10-01' });
    expect(r.ok && r.settings.pt).toBeUndefined();
  });

  it('whole-rupee rows become contiguous paise slabs with a February override', () => {
    const r = buildStatutorySettings({ ...base, ptStates: [zz] });
    expect(r.ok && r.settings.pt?.byState).toEqual({
      ZZ: {
        slabs: [
          { fromCents: 0, toCents: 999_999, amountCents: 0 },
          { fromCents: 1_000_000, toCents: 1_499_999, amountCents: 15_000 },
          {
            fromCents: 1_500_000,
            toCents: null,
            amountCents: 20_000,
            monthOverrides: { '02': 30_000 },
          },
        ],
      },
    });
    // Round trip back into the form.
    const again = formFromSettings(r.ok ? r.settings : null, '2026-11');
    expect(again.ptStates[0]?.slabs[2]).toEqual({
      fromRupees: '15000',
      toRupees: '',
      amountRupees: '200',
      februaryRupees: '300',
    });
  });

  it('rejects a bad state code, duplicate state, fractional limits and a missing month', () => {
    expect(buildStatutorySettings({ ...base, ptStates: [{ ...zz, stateCode: 'Z1' }] }).ok).toBe(
      false,
    );
    expect(buildStatutorySettings({ ...base, ptStates: [zz, zz] }).ok).toBe(false);
    const frac = { ...zz, slabs: [{ ...zz.slabs[0]!, toRupees: '9999.5' }] };
    expect(buildStatutorySettings({ ...base, ptStates: [frac] }).ok).toBe(false);
    expect(buildStatutorySettings({ ...base, effectiveMonth: '' }).ok).toBe(false);
    expect(buildStatutorySettings({ ...base, bonusRatePercent: 'abc' }).ok).toBe(false);
  });
});

describe('statutory server actions', () => {
  it('appends a version and reports its number', async () => {
    vi.mocked(appendPayrollStatutorySettings).mockResolvedValue({
      id: 'v',
      version: 3,
      effectiveFrom: '2026-10-01',
      settings: {},
      note: null,
      createdBy: null,
      createdAt: '2026-12-28T00:00:00Z',
    });
    const r = await appendStatutorySettingsAction({ ...base, esiApplicable: true });
    expect(r).toMatchObject({ status: 'success', version: 3 });
    expect(vi.mocked(appendPayrollStatutorySettings).mock.calls[0]?.[0]).toMatchObject({
      effectiveFrom: '2026-10-01',
      settings: { esi: { applicable: true }, epf: { restrictToCeiling: true } },
    });
  });

  it('validates the profile before calling the API; blank identifiers clear', async () => {
    const input = {
      uan: '',
      esiIpNumber: '',
      pan: 'abcde1234f',
      pfEnrolled: true,
      epsEligible: true,
      isPwd: false,
      gender: '' as const,
      ptStateCode: 'ka',
      taxRegime: 'new' as const,
    };
    expect((await saveStatutoryProfileAction(STAFF, { ...input, pan: 'BAD' })).status).toBe(
      'error',
    );
    expect((await saveStatutoryProfileAction(STAFF, { ...input, uan: '123' })).status).toBe(
      'error',
    );
    expect((await saveStatutoryProfileAction('nope', input)).status).toBe('error');
    expect(putStaffStatutoryProfile).not.toHaveBeenCalled();
    vi.mocked(putStaffStatutoryProfile).mockResolvedValue({} as never);
    expect((await saveStatutoryProfileAction(STAFF, input)).status).toBe('success');
    expect(vi.mocked(putStaffStatutoryProfile).mock.calls[0]?.[1]).toEqual({
      uan: null,
      esiIpNumber: null,
      pan: 'ABCDE1234F',
      pfEnrolled: true,
      epsEligible: true,
      isPwd: false,
      gender: null,
      ptStateCode: 'KA',
      taxRegime: 'new',
    });
  });

  it('converts declaration rupees to paise and rejects a bad tax year', async () => {
    const empty = {
      sec80c: '150000',
      sec80d: '',
      hraExempt: '',
      other: '',
      previousEmployerIncome: '',
      previousEmployerTds: '',
    };
    expect((await saveTaxDeclarationAction(STAFF, '2026-28', empty)).status).toBe('error');
    vi.mocked(putStaffTaxDeclaration).mockResolvedValue({} as never);
    expect((await saveTaxDeclarationAction(STAFF, '2026-27', empty)).status).toBe('success');
    expect(vi.mocked(putStaffTaxDeclaration).mock.calls[0]).toEqual([
      STAFF,
      '2026-27',
      { sec80cCents: 15_000_000 },
    ]);
  });
});

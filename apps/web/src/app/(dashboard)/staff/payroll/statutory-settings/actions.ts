'use server';

import { revalidatePath } from 'next/cache';

import {
  appendPayrollStatutorySettings,
  putStaffStatutoryProfile,
  putStaffTaxDeclaration,
  type StaffStatutoryProfile,
  type StaffStatutoryProfileInput,
  type StaffTaxDeclarationInput,
} from '@/lib/api/staff';
import { genericActionErrorMessage } from '@/lib/api/action-error';

import { buildStatutorySettings, type StatutorySettingsFormInput } from './settings-form-model';

export interface StatutoryActionState {
  status: 'idle' | 'success' | 'error';
  message?: string;
  version?: number;
  profile?: StaffStatutoryProfile;
}

/** PR-B6: append a new settings version (the API never edits an existing one). */
export async function appendStatutorySettingsAction(
  input: StatutorySettingsFormInput,
): Promise<StatutoryActionState> {
  const built = buildStatutorySettings(input);
  if (!built.ok) return { status: 'error', message: built.message };
  try {
    const row = await appendPayrollStatutorySettings({
      effectiveFrom: built.effectiveFrom,
      settings: built.settings,
      ...(built.note ? { note: built.note } : {}),
    });
    revalidatePath('/staff/payroll/statutory-settings');
    revalidatePath('/staff/payroll');
    return {
      status: 'success',
      message: `Saved as version ${row.version}, effective from ${row.effectiveFrom}.`,
      version: row.version,
    };
  } catch (error) {
    return {
      status: 'error',
      message: genericActionErrorMessage(error, 'Failed to save statutory settings'),
    };
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PAN = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

/** PR-B6: save a staff statutory profile. Blank identifiers are cleared. */
export async function saveStatutoryProfileAction(
  staffId: string,
  input: {
    uan: string;
    esiIpNumber: string;
    pan: string;
    pfEnrolled: boolean;
    epsEligible: boolean;
    isPwd: boolean;
    gender: '' | 'female' | 'male' | 'other';
    ptStateCode: string;
    taxRegime: 'new' | 'old';
  },
): Promise<StatutoryActionState> {
  if (!UUID.test(staffId)) return { status: 'error', message: 'Invalid staff member.' };
  const uan = input.uan.trim();
  const ip = input.esiIpNumber.trim();
  const pan = input.pan.trim().toUpperCase();
  const state = input.ptStateCode.trim().toUpperCase();
  if (uan && !/^\d{12}$/.test(uan)) return { status: 'error', message: 'UAN must be 12 digits.' };
  if (ip && !/^\d{10}$/.test(ip)) {
    return { status: 'error', message: 'ESI IP number must be 10 digits.' };
  }
  if (pan && !PAN.test(pan)) return { status: 'error', message: 'PAN must look like ABCDE1234F.' };
  if (state && !/^[A-Z]{2}$/.test(state)) {
    return { status: 'error', message: 'PT state must be a two-letter code, for example KA.' };
  }
  const body: StaffStatutoryProfileInput = {
    uan: uan || null,
    esiIpNumber: ip || null,
    pan: pan || null,
    pfEnrolled: input.pfEnrolled,
    epsEligible: input.epsEligible,
    isPwd: input.isPwd,
    gender: input.gender || null,
    ptStateCode: state || null,
    taxRegime: input.taxRegime === 'old' ? 'old' : 'new',
  };
  try {
    const profile = await putStaffStatutoryProfile(staffId, body);
    revalidatePath(`/staff/${staffId}`);
    return { status: 'success', message: 'Statutory profile saved.', profile };
  } catch (error) {
    return {
      status: 'error',
      message: genericActionErrorMessage(error, 'Failed to save the statutory profile'),
    };
  }
}

const RUPEES = /^\d{1,10}(\.\d{1,2})?$/;

/** PR-B6: save a tax declaration (amounts in rupees; blank = 0). */
export async function saveTaxDeclarationAction(
  staffId: string,
  taxYear: string,
  input: Record<
    'sec80c' | 'sec80d' | 'hraExempt' | 'other' | 'previousEmployerIncome' | 'previousEmployerTds',
    string
  >,
): Promise<StatutoryActionState> {
  if (!UUID.test(staffId)) return { status: 'error', message: 'Invalid staff member.' };
  const start = Number(taxYear.slice(0, 4));
  if (!/^\d{4}-\d{2}$/.test(taxYear) || (start + 1) % 100 !== Number(taxYear.slice(5))) {
    return { status: 'error', message: 'Tax year must look like 2026-27.' };
  }
  const body: StaffTaxDeclarationInput = {};
  const map = {
    sec80c: 'sec80cCents',
    sec80d: 'sec80dCents',
    hraExempt: 'hraExemptCents',
    other: 'otherCents',
    previousEmployerIncome: 'previousEmployerIncomeCents',
    previousEmployerTds: 'previousEmployerTdsCents',
  } as const;
  for (const [field, key] of Object.entries(map) as Array<
    [keyof typeof map, (typeof map)[keyof typeof map]]
  >) {
    const raw = (input[field] ?? '').trim();
    if (!raw) continue;
    if (!RUPEES.test(raw))
      return { status: 'error', message: 'Amounts must be rupees, for example 150000.' };
    body[key] = Math.round(Number(raw) * 100);
  }
  try {
    await putStaffTaxDeclaration(staffId, taxYear, body);
    revalidatePath(`/staff/${staffId}`);
    return { status: 'success', message: `Tax declaration for ${taxYear} saved.` };
  } catch (error) {
    return {
      status: 'error',
      message: genericActionErrorMessage(error, 'Failed to save the tax declaration'),
    };
  }
}

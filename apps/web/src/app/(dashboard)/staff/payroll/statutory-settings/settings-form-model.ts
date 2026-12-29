/**
 * PR-B6: form model for payroll statutory settings. The form works in whole rupees; the
 * API stores paise. A slab "to" amount is inclusive up to the rupee (₹9,999 covers
 * ₹9,999.99), so whole-rupee rows such as 0-9,999 and 10,000-14,999 are contiguous.
 * The API validates the table again (start at 0, contiguous, last row open-ended).
 */
import type { PayrollStatutorySettings, PtSlab } from '@/lib/api/staff';

export interface SlabRowInput {
  fromRupees: string;
  toRupees: string;
  amountRupees: string;
  februaryRupees: string;
}

export interface PtStateInput {
  stateCode: string;
  slabs: SlabRowInput[];
}

export interface StatutorySettingsFormInput {
  /** YYYY-MM: the settings apply from the first day of this month. */
  effectiveMonth: string;
  ptStates: PtStateInput[];
  esiApplicable: boolean;
  esiEmployerCode: string;
  epfRestrictToCeiling: boolean;
  epfEstablishmentCode: string;
  tdsTan: string;
  tdsDeductorName: string;
  bonusApplicable: boolean;
  bonusRatePercent: string;
  note: string;
}

export type BuildResult =
  | { ok: true; effectiveFrom: string; settings: PayrollStatutorySettings; note?: string }
  | { ok: false; message: string };

const WHOLE = /^\d{1,9}$/;
const MONEY = /^\d{1,9}(\.\d{1,2})?$/;

function paise(rupees: string): number {
  return Math.round(Number(rupees) * 100);
}

export function buildStatutorySettings(input: StatutorySettingsFormInput): BuildResult {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input.effectiveMonth)) {
    return { ok: false, message: 'Choose the month the settings start from.' };
  }
  const byState: Record<string, { slabs: PtSlab[] }> = {};
  for (const state of input.ptStates) {
    const code = state.stateCode.trim().toUpperCase();
    const rows = state.slabs.filter(
      (r) => r.fromRupees.trim() || r.toRupees.trim() || r.amountRupees.trim(),
    );
    if (!code && rows.length === 0) continue;
    if (!/^[A-Z]{2}$/.test(code)) {
      return { ok: false, message: 'Each PT table needs a two-letter state code, for example KA.' };
    }
    if (byState[code]) return { ok: false, message: `State ${code} is listed twice.` };
    if (rows.length === 0) return { ok: false, message: `Add at least one PT slab for ${code}.` };
    const slabs: PtSlab[] = [];
    for (const r of rows) {
      const from = r.fromRupees.trim();
      const to = r.toRupees.trim();
      const amount = r.amountRupees.trim();
      const feb = r.februaryRupees.trim();
      if (!WHOLE.test(from) || (to && !WHOLE.test(to))) {
        return { ok: false, message: `${code}: salary limits must be whole rupees.` };
      }
      if (!MONEY.test(amount) || (feb && !MONEY.test(feb))) {
        return { ok: false, message: `${code}: PT amounts must be rupees, for example 200.` };
      }
      slabs.push({
        fromCents: paise(from),
        toCents: to ? paise(to) + 99 : null,
        amountCents: paise(amount),
        ...(feb ? { monthOverrides: { '02': paise(feb) } } : {}),
      });
    }
    byState[code] = { slabs: slabs.sort((a, b) => a.fromCents - b.fromCents) };
  }
  const settings: PayrollStatutorySettings = {
    epf: {
      restrictToCeiling: input.epfRestrictToCeiling,
      ...(input.epfEstablishmentCode.trim()
        ? { establishmentCode: input.epfEstablishmentCode.trim().toUpperCase() }
        : {}),
    },
    esi: {
      applicable: input.esiApplicable,
      ...(input.esiEmployerCode.trim() ? { employerCode: input.esiEmployerCode.trim() } : {}),
    },
    tds: {
      ...(input.tdsTan.trim() ? { tan: input.tdsTan.trim().toUpperCase() } : {}),
      ...(input.tdsDeductorName.trim() ? { deductorName: input.tdsDeductorName.trim() } : {}),
    },
    bonus: {
      applicable: input.bonusApplicable,
      ...(input.bonusRatePercent.trim() ? { ratePercent: Number(input.bonusRatePercent) } : {}),
    },
  };
  if (Object.keys(byState).length > 0) settings.pt = { byState };
  if (
    input.bonusRatePercent.trim() &&
    !/^\d{1,3}(\.\d{1,2})?$/.test(input.bonusRatePercent.trim())
  ) {
    return { ok: false, message: 'Bonus rate must be a percentage, for example 8.33.' };
  }
  return {
    ok: true,
    effectiveFrom: `${input.effectiveMonth}-01`,
    settings,
    ...(input.note.trim() ? { note: input.note.trim().slice(0, 500) } : {}),
  };
}

/** Prefill the form from a stored version (paise -> whole rupees). */
export function formFromSettings(
  settings: PayrollStatutorySettings | null,
  effectiveMonth: string,
): StatutorySettingsFormInput {
  const rupees = (c: number) => String(Math.floor(c / 100));
  const money = (c: number) => (c % 100 === 0 ? String(c / 100) : (c / 100).toFixed(2));
  return {
    effectiveMonth,
    ptStates: Object.entries(settings?.pt?.byState ?? {}).map(([stateCode, t]) => ({
      stateCode,
      slabs: t.slabs.map((s) => ({
        fromRupees: rupees(s.fromCents),
        toRupees: s.toCents === null ? '' : rupees(s.toCents),
        amountRupees: money(s.amountCents),
        februaryRupees: s.monthOverrides?.['02'] !== undefined ? money(s.monthOverrides['02']) : '',
      })),
    })),
    esiApplicable: Boolean(settings?.esi?.applicable),
    esiEmployerCode: settings?.esi?.employerCode ?? '',
    epfRestrictToCeiling: settings?.epf?.restrictToCeiling ?? true,
    epfEstablishmentCode: settings?.epf?.establishmentCode ?? '',
    tdsTan: settings?.tds?.tan ?? '',
    tdsDeductorName: settings?.tds?.deductorName ?? '',
    bonusApplicable: Boolean(settings?.bonus?.applicable),
    bonusRatePercent:
      settings?.bonus?.ratePercent !== undefined ? String(settings.bonus.ratePercent) : '',
    note: '',
  };
}

/**
 * Statutory attributes the schema has no column for are read from documented
 * `custom_data` keys that admins capture through the custom-field engine
 * (program decision g). The first key of each list is the documented name; the
 * rest are accepted aliases. docs/statutory/README.md lists the same catalogue.
 */

export const STUDENT_FIELD_KEYS = {
  socialCategory: ['category', 'socialCategory'],
  religion: ['religion'],
  minority: ['minority'],
  cwsn: ['cwsn', 'disabilityType'],
  bpl: ['bpl'],
  motherTongue: ['motherTongue'],
  fatherName: ['fatherName'],
  motherName: ['motherName'],
  guardianName: ['guardianName'],
  /** `students.admission_number` wins when set. */
  admissionNo: ['admissionNo', 'admissionNumber'],
  rollNumber: ['rollNumber'],
  apaarId: ['apaarId'],
  pen: ['pen'],
  rteQuota: ['rteQuota'],
  cbseSubjectCodes: ['cbseSubjectCodes'],
  /** PR-CBSE: registration number CBSE allotted in Class IX/XI (LOC only). */
  cbseRegistrationNo: ['cbseRegistrationNo'],
  singleGirlChild: ['singleGirlChild'],
  /**
   * PR-C8: the student's National Scholarship Portal application id, used when
   * the scholarship application's `financial_info.nspApplicationId` is not set.
   */
  nspApplicationId: ['nspApplicationId'],
} as const;

export const STAFF_FIELD_KEYS = {
  /** The staff table has no gender column. */
  gender: ['gender'],
} as const;

export const INSTITUTION_FIELD_KEYS = {
  /** `institutions.code` is the UDISE code entered on the institution form; this key overrides it. */
  udise: ['udise', 'udiseCode'],
  medium: ['medium'],
  established: ['established'],
  shift: ['shift'],
  headmaster: ['headmaster'],
  pinCode: ['pinCode', 'pincode'],
  district: ['district'],
  block: ['block', 'udiseBlock'],
  locationType: ['locationType'],
  schoolType: ['schoolType'],
  cbseAffiliationNo: ['cbseAffiliationNo', 'affiliationNo'],
  cbseSchoolNo: ['cbseSchoolNo'],
  pmPoshanEligibleGradeCodes: ['pmPoshanEligibleGradeCodes'],
  rteReimbursementPerChildCents: ['rteReimbursementPerChildCents'],
} as const;

/** Keys inside the reserved `__profile` envelope written by the institution form. */
export const INSTITUTION_PROFILE_KEYS = [
  'address',
  'contactPhone',
  'contactEmail',
  'latitude',
  'longitude',
] as const;

/** `custom_data.udiseFacilities.<key>` with the DCF 2025-26 Section 2 question it answers. */
export const UDISE_FACILITY_KEYS: ReadonlyArray<{ key: string; ref: string; field: string }> = [
  { key: 'buildingStatus', ref: '2.1', field: 'Status of present school building' },
  { key: 'buildingType', ref: '2.2', field: 'Type of school building' },
  { key: 'classrooms', ref: '2.3(a)', field: 'Classrooms available' },
  { key: 'boundaryWall', ref: '2.4', field: 'Type of boundary wall' },
  { key: 'electricity', ref: '2.5(a)', field: 'Electricity connection available' },
  { key: 'toilets', ref: '2.7', field: 'Toilets / urinals' },
  { key: 'handWashing', ref: '2.8', field: 'Hand washing facility with soap' },
  { key: 'drinkingWater', ref: '2.9(a)', field: 'Main source of drinking water' },
  { key: 'rainWaterHarvesting', ref: '2.10', field: 'Rain water harvesting' },
  { key: 'library', ref: '2.11(a)', field: 'Library / book bank / reading corner' },
  { key: 'landArea', ref: '2.12(a)', field: 'Approximate land area' },
  { key: 'playground', ref: '2.13', field: 'Playground facility' },
  { key: 'ramp', ref: '2.15', field: 'Ramp for disabled children' },
  { key: 'specialEducator', ref: '2.16', field: 'Special educator' },
  { key: 'kitchenGarden', ref: '2.17(a)', field: 'Kitchen garden' },
  { key: 'computers', ref: '2.24', field: 'Computer / digital equipment status' },
];

export type JsonRecord = Record<string, unknown>;

export function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function scalarText(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return null;
}

/** First non-empty scalar among `keys`, as text; null when none is held. */
export function readCustomText(customData: unknown, keys: readonly string[]): string | null {
  const record = asRecord(customData);
  for (const key of keys) {
    const text = scalarText(record[key]);
    if (text !== null) return text;
  }
  return null;
}

/** A value of the institution `__profile` envelope, as text. */
export function readProfileText(customData: unknown, key: string): string | null {
  return scalarText(asRecord(asRecord(customData)['__profile'])[key]);
}

/** A string list held as a JSON array or a comma-separated string; empty when unset. */
export function readCustomList(customData: unknown, keys: readonly string[]): string[] {
  const record = asRecord(customData);
  for (const key of keys) {
    const raw = record[key];
    const items = Array.isArray(raw)
      ? raw.map((v) => scalarText(v))
      : typeof raw === 'string'
        ? raw.split(',').map((v) => v.trim())
        : [];
    const list = items.filter((v): v is string => Boolean(v));
    if (list.length > 0) return list;
  }
  return [];
}

/** UDISE+ DCF 4.1.2 / 3.3.2 gender buckets. Free text that names none of them stays "Not recorded". */
export type DcfGender = 'Boys' | 'Girls' | 'Transgender' | 'Not recorded';

export function dcfGender(raw: string | null | undefined): DcfGender {
  const v = (raw ?? '').trim().toLowerCase();
  if (['m', 'male', 'boy', 'boys'].includes(v)) return 'Boys';
  if (['f', 'female', 'girl', 'girls'].includes(v)) return 'Girls';
  if (['t', 'transgender', 'trans', 'third gender'].includes(v)) return 'Transgender';
  return 'Not recorded';
}

/** UDISE+ DCF 4.1.13 social category (General-1, SC-2, ST-3, OBC-4). */
export type DcfSocialCategory = 'General' | 'SC' | 'ST' | 'OBC' | 'Not recorded';

export function dcfSocialCategory(raw: string | null | undefined): DcfSocialCategory {
  const v = (raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (['GENERAL', 'GEN', 'GN', '1'].includes(v)) return 'General';
  if (['SC', 'SCHEDULEDCASTE', '2'].includes(v)) return 'SC';
  if (['ST', 'SCHEDULEDTRIBE', '3'].includes(v)) return 'ST';
  if (['OBC', 'OTHERBACKWARDCLASS', 'OTHERBACKWARDCLASSES', '4'].includes(v)) return 'OBC';
  return 'Not recorded';
}

/** A CWSN value counts as "yes" when it is true/yes/1 or names an impairment type. */
export function isCwsn(raw: string | null): boolean {
  if (raw === null) return false;
  const v = raw.trim().toLowerCase();
  if (['no', 'n', 'false', '0', '2', 'none', 'nil', 'na', 'n/a'].includes(v)) return false;
  return v.length > 0;
}

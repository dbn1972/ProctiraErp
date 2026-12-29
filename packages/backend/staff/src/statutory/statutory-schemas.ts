/**
 * PR-B6 typebox schemas: statutory settings versions, staff statutory profile and
 * tax declarations. Format patterns match the db/sql/384-385 CHECK constraints.
 */
import { Type, type Static } from '@sinclair/typebox';

const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
/** Settings apply from the first day of a payroll month. */
const MONTH_START_PATTERN = '^\\d{4}-(0[1-9]|1[0-2])-01$';
export const TAX_YEAR_PATTERN = '^\\d{4}-\\d{2}$';
const STATE_CODE_PATTERN = '^[A-Z]{2}$';
export const UAN_PATTERN = '^[0-9]{12}$';
export const ESI_IP_PATTERN = '^[0-9]{10}$';
export const PAN_PATTERN = '^[A-Z]{5}[0-9]{4}[A-Z]$';
/** Upper bound for any paise amount (Rs 1,000 crore) so integers stay exact. */
const MAX_CENTS = 1_000_000_000_000;

const Cents = Type.Integer({ minimum: 0, maximum: MAX_CENTS });
const Gender = Type.Union([Type.Literal('female'), Type.Literal('male'), Type.Literal('other')]);

export const PtSlabSchema = Type.Object(
  {
    fromCents: Cents,
    toCents: Type.Union([Cents, Type.Null()]),
    amountCents: Cents,
    gender: Type.Optional(Gender),
    monthOverrides: Type.Optional(
      Type.Record(Type.String({ pattern: '^(0[1-9]|1[0-2])$' }), Cents, {
        additionalProperties: false,
      }),
    ),
  },
  { additionalProperties: false },
);

export const StatutorySettingsSchema = Type.Object(
  {
    pt: Type.Optional(
      Type.Object(
        {
          byState: Type.Record(
            Type.String({ pattern: STATE_CODE_PATTERN }),
            Type.Object(
              { slabs: Type.Array(PtSlabSchema, { minItems: 1, maxItems: 50 }) },
              { additionalProperties: false },
            ),
            { additionalProperties: false },
          ),
        },
        { additionalProperties: false },
      ),
    ),
    epf: Type.Optional(
      Type.Object(
        {
          establishmentCode: Type.Optional(
            Type.String({ minLength: 1, maxLength: 32, pattern: '^[A-Z0-9/]+$' }),
          ),
          restrictToCeiling: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
    ),
    esi: Type.Optional(
      Type.Object(
        {
          applicable: Type.Optional(Type.Boolean()),
          employerCode: Type.Optional(Type.String({ pattern: '^[0-9]{10,17}$' })),
        },
        { additionalProperties: false },
      ),
    ),
    tds: Type.Optional(
      Type.Object(
        {
          tan: Type.Optional(Type.String({ pattern: '^[A-Z]{4}[0-9]{5}[A-Z]$' })),
          deductorName: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
        },
        { additionalProperties: false },
      ),
    ),
    bonus: Type.Optional(
      Type.Object(
        {
          applicable: Type.Optional(Type.Boolean()),
          ratePercent: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })),
          calculationCeilingCents: Type.Optional(Cents),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export const AppendStatutorySettingsSchema = Type.Object(
  {
    effectiveFrom: Type.String({ pattern: MONTH_START_PATTERN }),
    settings: StatutorySettingsSchema,
    note: Type.Optional(Type.String({ maxLength: 500 })),
  },
  { additionalProperties: false },
);
export type AppendStatutorySettingsInput = Static<typeof AppendStatutorySettingsSchema>;

/** PUT body: omitted fields keep their current value (defaults for a new profile); null clears. */
export const StatutoryProfileSchema = Type.Object(
  {
    uan: Type.Optional(Type.Union([Type.String({ pattern: UAN_PATTERN }), Type.Null()])),
    esiIpNumber: Type.Optional(Type.Union([Type.String({ pattern: ESI_IP_PATTERN }), Type.Null()])),
    pan: Type.Optional(Type.Union([Type.String({ pattern: PAN_PATTERN }), Type.Null()])),
    pfEnrolled: Type.Optional(Type.Boolean()),
    epsEligible: Type.Optional(Type.Boolean()),
    isPwd: Type.Optional(Type.Boolean()),
    gender: Type.Optional(Type.Union([Gender, Type.Null()])),
    ptStateCode: Type.Optional(
      Type.Union([Type.String({ pattern: STATE_CODE_PATTERN }), Type.Null()]),
    ),
    taxRegime: Type.Optional(Type.Union([Type.Literal('new'), Type.Literal('old')])),
  },
  { additionalProperties: false },
);
export type StatutoryProfileInput = Static<typeof StatutoryProfileSchema>;

/** PUT body: the whole declaration for the tax year; omitted amounts are 0. */
export const TaxDeclarationSchema = Type.Object(
  {
    sec80cCents: Type.Optional(Cents),
    sec80dCents: Type.Optional(Cents),
    hraExemptCents: Type.Optional(Cents),
    otherCents: Type.Optional(Cents),
    previousEmployerIncomeCents: Type.Optional(Cents),
    previousEmployerTdsCents: Type.Optional(Cents),
  },
  { additionalProperties: false },
);
export type TaxDeclarationInput = Static<typeof TaxDeclarationSchema>;

export const StaffIdParamsSchema = Type.Object({ id: Type.String({ pattern: UUID_PATTERN }) });
export const TaxDeclarationParamsSchema = Type.Object({
  id: Type.String({ pattern: UUID_PATTERN }),
  taxYear: Type.String({ pattern: TAX_YEAR_PATTERN }),
});

/** '2026-27' is valid; '2026-28' is not (the second part must be the next year). */
export function isConsecutiveTaxYear(taxYear: string): boolean {
  const start = Number(taxYear.slice(0, 4));
  return (start + 1) % 100 === Number(taxYear.slice(5, 7));
}

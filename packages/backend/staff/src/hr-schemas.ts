/**
 * Typebox schemas for Staff / HR ops (G-918): contracts, qualifications,
 * attendance, CSV import, payroll export.
 */
import { Type, type Static } from '@sinclair/typebox';

const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
const DATE_PATTERN = '^\\d{4}-\\d{2}-\\d{2}$';
const MONTH_PATTERN = '^\\d{4}-\\d{2}$';

export const ContractTypeSchema = Type.Union([
  Type.Literal('permanent'),
  Type.Literal('probation'),
  Type.Literal('fixed_term'),
  Type.Literal('visiting'),
  Type.Literal('intern'),
]);

export const ContractStatusSchema = Type.Union([
  Type.Literal('draft'),
  Type.Literal('active'),
  Type.Literal('expired'),
  Type.Literal('terminated'),
]);

export const AttendanceStatusSchema = Type.Union([
  Type.Literal('present'),
  Type.Literal('absent'),
  Type.Literal('leave'),
  Type.Literal('half_day'),
]);

export const CreateContractSchema = Type.Object({
  staffId: Type.String({ pattern: UUID_PATTERN }),
  contractType: ContractTypeSchema,
  startDate: Type.String({ pattern: DATE_PATTERN }),
  endDate: Type.Optional(Type.String({ pattern: DATE_PATTERN })),
  salaryBand: Type.Optional(Type.String({ maxLength: 64 })),
  monthlyGrossCents: Type.Optional(Type.Integer({ minimum: 0 })),
  /** PR-B6: monthly Basic + DA in paise (EPF wage base); must be <= monthlyGrossCents. */
  basicDaCents: Type.Optional(Type.Integer({ minimum: 0 })),
  status: Type.Optional(ContractStatusSchema),
  notes: Type.Optional(Type.String({ maxLength: 2000 })),
});
export type CreateContractInput = Static<typeof CreateContractSchema>;

export const UpdateContractSchema = Type.Object({
  contractType: Type.Optional(ContractTypeSchema),
  startDate: Type.Optional(Type.String({ pattern: DATE_PATTERN })),
  endDate: Type.Optional(Type.Union([Type.String({ pattern: DATE_PATTERN }), Type.Null()])),
  salaryBand: Type.Optional(Type.String({ maxLength: 64 })),
  monthlyGrossCents: Type.Optional(Type.Integer({ minimum: 0 })),
  basicDaCents: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.Null()])),
  status: Type.Optional(ContractStatusSchema),
  notes: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
});
export type UpdateContractInput = Static<typeof UpdateContractSchema>;

export const ContractParamsSchema = Type.Object({
  id: Type.String({ pattern: UUID_PATTERN }),
});
export type ContractParams = Static<typeof ContractParamsSchema>;

/** PRC-M379: bounded list paging for HR list endpoints. */
export const HR_LIST_MAX_PAGE_SIZE = 100;
export const HR_LIST_DEFAULT_PAGE_SIZE = 50;
const ListPageFields = {
  page: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000 })),
  pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: HR_LIST_MAX_PAGE_SIZE })),
};
export const ListPageQuerySchema = Type.Object(ListPageFields, { additionalProperties: false });
export type ListPageQuery = Static<typeof ListPageQuerySchema>;

/**
 * AIT-T04-006: GET /staff/leaves. The gateway injects `institutionId` (the caller's primary
 * school) for school-bound callers; the list then holds only leaves of that school's staff.
 */
export const LeaveListQuerySchema = Type.Object(
  {
    institutionId: Type.Optional(Type.String({ pattern: UUID_PATTERN })),
    ...ListPageFields,
  },
  { additionalProperties: false },
);
export type LeaveListQuery = Static<typeof LeaveListQuerySchema>;

export const ContractListQuerySchema = Type.Object(
  {
    staffId: Type.Optional(Type.String({ pattern: UUID_PATTERN })),
    ...ListPageFields,
  },
  { additionalProperties: false },
);
export type ContractListQuery = Static<typeof ContractListQuerySchema>;

export const CreateQualificationSchema = Type.Object({
  staffId: Type.String({ pattern: UUID_PATTERN }),
  degree: Type.String({ minLength: 1, maxLength: 200 }),
  institution: Type.String({ minLength: 1, maxLength: 200 }),
  year: Type.Integer({ minimum: 1950, maximum: 2100 }),
  verified: Type.Optional(Type.Boolean()),
  documentRef: Type.Optional(Type.String({ maxLength: 512 })),
});
export type CreateQualificationInput = Static<typeof CreateQualificationSchema>;

export const QualificationParamsSchema = Type.Object({
  id: Type.String({ pattern: UUID_PATTERN }),
});
export type QualificationParams = Static<typeof QualificationParamsSchema>;

export const VerifyQualificationSchema = Type.Object({
  verified: Type.Boolean(),
  documentRef: Type.Optional(Type.String({ maxLength: 512 })),
});
export type VerifyQualificationInput = Static<typeof VerifyQualificationSchema>;

export const QualificationListQuerySchema = Type.Object(
  {
    staffId: Type.Optional(Type.String({ pattern: UUID_PATTERN })),
    ...ListPageFields,
  },
  { additionalProperties: false },
);
export type QualificationListQuery = Static<typeof QualificationListQuerySchema>;

export const MarkAttendanceSchema = Type.Object({
  staffId: Type.String({ pattern: UUID_PATTERN }),
  date: Type.String({ pattern: DATE_PATTERN }),
  status: AttendanceStatusSchema,
  notes: Type.Optional(Type.String({ maxLength: 1000 })),
});
export type MarkAttendanceInput = Static<typeof MarkAttendanceSchema>;

export const BulkAttendanceSchema = Type.Object({
  date: Type.String({ pattern: DATE_PATTERN }),
  marks: Type.Array(
    Type.Object({
      staffId: Type.String({ pattern: UUID_PATTERN }),
      status: AttendanceStatusSchema,
      notes: Type.Optional(Type.String({ maxLength: 1000 })),
    }),
    { minItems: 1, maxItems: 500 },
  ),
});
export type BulkAttendanceInput = Static<typeof BulkAttendanceSchema>;

export const AttendanceListQuerySchema = Type.Object(
  {
    date: Type.Optional(Type.String({ pattern: DATE_PATTERN })),
    staffId: Type.Optional(Type.String({ pattern: UUID_PATTERN })),
    from: Type.Optional(Type.String({ pattern: DATE_PATTERN })),
    to: Type.Optional(Type.String({ pattern: DATE_PATTERN })),
    ...ListPageFields,
  },
  { additionalProperties: false },
);

/** PRC-M379: page/pageSize -> window and response meta. */
export function toPageWindow(query: ListPageQuery): {
  page: number;
  pageSize: number;
  limit: number;
  offset: number;
} {
  const page = query.page ?? 1;
  const pageSize = Math.min(query.pageSize ?? HR_LIST_DEFAULT_PAGE_SIZE, HR_LIST_MAX_PAGE_SIZE);
  return { page, pageSize, limit: pageSize, offset: (page - 1) * pageSize };
}

export function pageMeta(page: number, pageSize: number, totalItems: number) {
  return { page, pageSize, totalItems, totalPages: Math.ceil(totalItems / pageSize) };
}
export type AttendanceListQuery = Static<typeof AttendanceListQuerySchema>;

export const AttendanceSummaryQuerySchema = Type.Object({
  month: Type.String({ pattern: MONTH_PATTERN }),
  staffId: Type.Optional(Type.String({ pattern: UUID_PATTERN })),
});
export type AttendanceSummaryQuery = Static<typeof AttendanceSummaryQuerySchema>;

export const StaffImportSchema = Type.Object({
  csv: Type.String({ minLength: 1, maxLength: 1_000_000 }),
  filename: Type.Optional(Type.String({ maxLength: 255 })),
  /** PRC-L153: when true, any invalid row rejects the whole import before anything is written. */
  allOrNothing: Type.Optional(Type.Boolean()),
});
export type StaffImportInput = Static<typeof StaffImportSchema>;

export const PayrollExportQuerySchema = Type.Object({
  month: Type.String({ pattern: MONTH_PATTERN }),
  /** W1-DATA-07: when true, reverse the current posted run and insert a replacement. */
  replace: Type.Optional(Type.Boolean()),
});
export type PayrollExportQuery = Static<typeof PayrollExportQuerySchema>;

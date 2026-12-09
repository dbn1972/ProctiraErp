/**
 * Typebox schemas for Hostel API validation.
 */
import { DateSchema } from '@proctira/validation';
import { Type, type Static } from '@sinclair/typebox';

// PRC-L117: every date field is DateSchema (YYYY-MM-DD and a real calendar date),
// so 2026-02-31 or 'xxxxxxxxxx' is a 400 instead of a PG date error.

const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
/** PRC-L118: any-version uuid (institution ids are not always RFC 4122 v1-8). */
const ANY_UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
export const ANY_UUID_RE = new RegExp(ANY_UUID_PATTERN);

export const CreateHostelSchema = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 255 }),
  code: Type.String({ minLength: 1, maxLength: 32 }),
  address: Type.Optional(Type.String({ maxLength: 500 })),
  capacity: Type.Optional(Type.Number({ minimum: 0 })),
  /** PRC-L118 (DR49): institution the hostel belongs to (same tenant). */
  institutionId: Type.Optional(Type.String({ pattern: ANY_UUID_PATTERN })),
});

export type CreateHostelInput = Static<typeof CreateHostelSchema>;

export const HostelParamsSchema = Type.Object({
  id: Type.String({ pattern: UUID_PATTERN }),
});

export type HostelParams = Static<typeof HostelParamsSchema>;

export const CreateAssignmentSchema = Type.Object({
  studentId: Type.String({ pattern: UUID_PATTERN }),
  bedId: Type.String({ pattern: UUID_PATTERN }),
  startDate: DateSchema,
  endDate: Type.Optional(DateSchema),
  isActive: Type.Optional(Type.Boolean()),
  feeStructureId: Type.Optional(Type.String({ pattern: UUID_PATTERN })),
});

export type CreateAssignmentInput = Static<typeof CreateAssignmentSchema>;

/** PRC-M277: checkout (vacate) of an active bed assignment; endDate defaults to today. */
export const VacateAssignmentSchema = Type.Object({
  endDate: Type.Optional(DateSchema),
});

export type VacateAssignmentInput = Static<typeof VacateAssignmentSchema>;

export const CreateLeaveSchema = Type.Object({
  studentId: Type.String({ pattern: UUID_PATTERN }),
  hostelId: Type.String({ pattern: UUID_PATTERN }),
  startDate: DateSchema,
  endDate: DateSchema,
  reason: Type.Optional(Type.String({ maxLength: 1000 })),
});

export type CreateLeaveInput = Static<typeof CreateLeaveSchema>;

export const LeaveParamsSchema = Type.Object({
  id: Type.String({ pattern: UUID_PATTERN }),
});

export type LeaveParams = Static<typeof LeaveParamsSchema>;

export const DecideLeaveSchema = Type.Object({
  status: Type.Union([Type.Literal('approved'), Type.Literal('rejected')]),
});

export type DecideLeaveInput = Static<typeof DecideLeaveSchema>;

export const VisitorParamsSchema = Type.Object({
  id: Type.String({ pattern: UUID_PATTERN }),
});

export type VisitorParams = Static<typeof VisitorParamsSchema>;

export const UpdateVisitorStatusSchema = Type.Object({
  status: Type.Union([
    Type.Literal('checked_in'),
    Type.Literal('checked_out'),
    Type.Literal('denied'),
  ]),
});

export type UpdateVisitorStatusInput = Static<typeof UpdateVisitorStatusSchema>;

export const CreateVisitorSchema = Type.Object({
  hostelId: Type.String({ pattern: UUID_PATTERN }),
  visitorName: Type.String({ minLength: 1, maxLength: 255 }),
  studentId: Type.String({ pattern: UUID_PATTERN }),
  visitDate: DateSchema,
});

export type CreateVisitorInput = Static<typeof CreateVisitorSchema>;

export const CreateBlockSchema = Type.Object({
  hostelId: Type.String({ pattern: UUID_PATTERN }),
  name: Type.String({ minLength: 1, maxLength: 255 }),
  floor: Type.Optional(Type.Number()),
});

export type CreateBlockInput = Static<typeof CreateBlockSchema>;

export const CreateRoomSchema = Type.Object({
  blockId: Type.String({ pattern: UUID_PATTERN }),
  roomNumber: Type.String({ minLength: 1, maxLength: 32 }),
  capacity: Type.Optional(Type.Number({ minimum: 1 })),
});

export type CreateRoomInput = Static<typeof CreateRoomSchema>;

export const CreateBedSchema = Type.Object({
  roomId: Type.String({ pattern: UUID_PATTERN }),
  bedLabel: Type.String({ minLength: 1, maxLength: 32 }),
  isAvailable: Type.Optional(Type.Boolean()),
});

export type CreateBedInput = Static<typeof CreateBedSchema>;

export const CreateMessPlanSchema = Type.Object({
  hostelId: Type.String({ pattern: UUID_PATTERN }),
  name: Type.String({ minLength: 1, maxLength: 255 }),
  mealCount: Type.Optional(Type.Number({ minimum: 1, maximum: 6 })),
});

export type CreateMessPlanInput = Static<typeof CreateMessPlanSchema>;

export const CreateMessMenuItemSchema = Type.Object({
  planId: Type.String({ pattern: UUID_PATTERN }),
  weekday: Type.Number({ minimum: 0, maximum: 6 }),
  meal: Type.Union([
    Type.Literal('breakfast'),
    Type.Literal('lunch'),
    Type.Literal('dinner'),
    Type.Literal('snacks'),
  ]),
  itemName: Type.String({ minLength: 1, maxLength: 255 }),
});

export type CreateMessMenuItemInput = Static<typeof CreateMessMenuItemSchema>;

export const CreateMessSubscriptionSchema = Type.Object({
  planId: Type.String({ pattern: UUID_PATTERN }),
  studentId: Type.String({ pattern: UUID_PATTERN }),
  startDate: DateSchema,
  endDate: Type.Optional(DateSchema),
});

export type CreateMessSubscriptionInput = Static<typeof CreateMessSubscriptionSchema>;

/** PRC-M478: ISO-8601 date-time with `Z` or `+HH:MM` / `-HH:MM` offset. */
export const ISO_INSTANT_WITH_OFFSET =
  '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(:\\d{2}(\\.\\d{1,9})?)?(Z|[+-]\\d{2}:\\d{2})$';
export const CreateGatePassSchema = Type.Object({
  hostelId: Type.String({ pattern: UUID_PATTERN }),
  studentId: Type.String({ pattern: UUID_PATTERN }),
  requestedBy: Type.Optional(Type.Union([Type.Literal('resident'), Type.Literal('parent')])),
  requesterUserId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  reason: Type.Optional(Type.String({ maxLength: 1000 })),
  // PRC-M478: instants must carry an explicit offset so they are never parsed in
  // the server's timezone.
  expectedOutAt: Type.String({ pattern: ISO_INSTANT_WITH_OFFSET }),
  expectedInAt: Type.String({ pattern: ISO_INSTANT_WITH_OFFSET }),
});

export type CreateGatePassInput = Static<typeof CreateGatePassSchema>;

export const GatePassParamsSchema = Type.Object({
  id: Type.String({ pattern: UUID_PATTERN }),
});

export type GatePassParams = Static<typeof GatePassParamsSchema>;

export const CreateFeeStructureSchema = Type.Object({
  hostelId: Type.String({ pattern: UUID_PATTERN }),
  roomType: Type.String({ minLength: 1, maxLength: 64 }),
  termLabel: Type.String({ minLength: 1, maxLength: 64 }),
  // PRC-M095: integer minor units, never a zero-fee structure.
  amountCents: Type.Integer({ minimum: 1 }),
  currency: Type.Optional(Type.String({ minLength: 3, maxLength: 3 })),
});
export type CreateFeeStructureInput = Static<typeof CreateFeeStructureSchema>;

export const CreateAttendanceSchema = Type.Object({
  blockId: Type.String({ pattern: UUID_PATTERN }),
  studentId: Type.String({ pattern: UUID_PATTERN }),
  onDate: DateSchema,
  status: Type.Union([Type.Literal('present'), Type.Literal('absent'), Type.Literal('leave')]),
  reason: Type.Optional(Type.String({ maxLength: 500 })),
});

export type CreateAttendanceInput = Static<typeof CreateAttendanceSchema>;

export const TransitionGatePassSchema = Type.Object({
  status: Type.Union([
    Type.Literal('approved'),
    Type.Literal('rejected'),
    Type.Literal('out'),
    Type.Literal('in'),
  ]),
});

export type TransitionGatePassInput = Static<typeof TransitionGatePassSchema>;

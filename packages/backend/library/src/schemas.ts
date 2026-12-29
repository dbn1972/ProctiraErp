/**
 * Typebox schemas for Library API validation.
 */
import { Type, type Static } from '@sinclair/typebox';

const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';

/** PRC-L327: any-version uuid (institution ids are not always RFC 4122 v1-8). */
const ANY_UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
export const ANY_UUID_RE = new RegExp(ANY_UUID_PATTERN);

export const CreateLibraryItemSchema = Type.Object({
  isbn: Type.Optional(Type.String({ maxLength: 32 })),
  title: Type.String({ minLength: 1, maxLength: 500 }),
  author: Type.Optional(Type.String({ maxLength: 255 })),
  // PRC-L128: bound + integer-validate copies to prevent resource exhaustion
  // (sequential inserts) and non-integer values that corrupt the INT column.
  copies: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
  barcode: Type.Optional(Type.String({ maxLength: 64 })),
  accessionNo: Type.Optional(Type.String({ maxLength: 64 })),
  publisher: Type.Optional(Type.String({ maxLength: 255 })),
  publishedYear: Type.Optional(Type.Number({ minimum: 1000, maximum: 9999 })),
  /** PRC-L327 (DR49): institution the item belongs to (same tenant). */
  institutionId: Type.Optional(Type.String({ pattern: ANY_UUID_PATTERN })),
});

export type CreateLibraryItemInput = Static<typeof CreateLibraryItemSchema>;

export const ImportIsbnSchema = Type.Object({
  isbn: Type.String({ minLength: 10, maxLength: 32 }),
  // PRC-L128: bound + integer-validate copies on import as well.
  copies: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
  /** PRC-L327 (DR49): institution the imported item belongs to (same tenant). */
  institutionId: Type.Optional(Type.String({ pattern: ANY_UUID_PATTERN })),
});

export type ImportIsbnInput = Static<typeof ImportIsbnSchema>;

export const IsbnParamsSchema = Type.Object({
  isbn: Type.String({ minLength: 10, maxLength: 32 }),
});

export type IsbnParams = Static<typeof IsbnParamsSchema>;

export const ItemParamsSchema = Type.Object({
  id: Type.String({ pattern: UUID_PATTERN }),
});

export type ItemParams = Static<typeof ItemParamsSchema>;

export const HoldParamsSchema = Type.Object({
  id: Type.String({ pattern: UUID_PATTERN }),
});

export type HoldParams = Static<typeof HoldParamsSchema>;

export const FineParamsSchema = Type.Object({
  id: Type.String({ pattern: UUID_PATTERN }),
});

export type FineParams = Static<typeof FineParamsSchema>;

/**
 * PRC-H025 — payment method + receipt reference captured by staff when marking
 * a library fine paid. Replaces the previous synthetic `library-fine:<id>`
 * reference so the fee-ledger settlement records the real receipt.
 */
export const PayFineSchema = Type.Object({
  paymentMethod: Type.Union(
    [
      Type.Literal('cash'),
      Type.Literal('card'),
      Type.Literal('upi'),
      Type.Literal('bank_transfer'),
      Type.Literal('cheque'),
      Type.Literal('other'),
    ],
    { description: 'How the fine was paid' },
  ),
  reference: Type.String({
    minLength: 1,
    maxLength: 128,
    description: 'Receipt / transaction reference for the payment',
  }),
});

export type PayFineInput = Static<typeof PayFineSchema>;

export const PlaceHoldSchema = Type.Object({
  itemId: Type.String({ pattern: UUID_PATTERN }),
  patronUserId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  studentId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
});

export type PlaceHoldInput = Static<typeof PlaceHoldSchema>;

export const CheckoutSchema = Type.Object({
  itemId: Type.Optional(Type.String({ pattern: UUID_PATTERN })),
  barcode: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  patronUserId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  /** AIT-T02-007: students.id is a uuid column; a malformed id is a 400, not a Prisma 500. */
  studentId: Type.Optional(Type.String({ pattern: ANY_UUID_PATTERN })),
  dueAt: Type.Optional(Type.String()),
});

export type CheckoutInput = Static<typeof CheckoutSchema>;

export const ReturnSchema = Type.Object({
  loanId: Type.String({ pattern: UUID_PATTERN }),
});

export type ReturnInput = Static<typeof ReturnSchema>;

export const RenewSchema = Type.Object({
  loanId: Type.String({ pattern: UUID_PATTERN }),
  extendDays: Type.Optional(Type.Number({ minimum: 1, maximum: 90 })),
});

export type RenewInput = Static<typeof RenewSchema>;

export const PatronParamsSchema = Type.Object({
  studentId: Type.String({ minLength: 1, maxLength: 128 }),
});

export type PatronParams = Static<typeof PatronParamsSchema>;

/** G-603 — assess overdue fine and post to fees ledger. */
export const AssessFineSchema = Type.Object({
  loanId: Type.String({ pattern: UUID_PATTERN }),
  // PRC-M526: cents must be integers with an upper bound to prevent INT
  // overflow (library_fines.amount_cents is INT) and policy bypass. The
  // service additionally clamps/validates any override against the tenant
  // fine policy cap (see assessFine).
  amountCents: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000_000 })),
  centsPerDay: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000_000 })),
  capCents: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000_000 })),
  title: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
  description: Type.Optional(Type.String({ maxLength: 2000 })),
  currency: Type.Optional(Type.String({ minLength: 3, maxLength: 3 })),
});

export type AssessFineInput = Static<typeof AssessFineSchema>;

export const FinePolicySchema = Type.Object({
  // PRC-M526 / PRC-L131: integer + bounded policy values.
  centsPerDay: Type.Integer({ minimum: 0, maximum: 100_000_000 }),
  capCents: Type.Integer({ minimum: 0, maximum: 100_000_000 }),
  currency: Type.Optional(Type.String({ minLength: 3, maxLength: 3 })),
});

export type FinePolicyInput = Static<typeof FinePolicySchema>;

export const BarcodeQuerySchema = Type.Object({
  barcode: Type.String({ minLength: 1, maxLength: 64 }),
});

export type BarcodeQuery = Static<typeof BarcodeQuerySchema>;

export const ReturnBarcodeSchema = Type.Object({
  barcode: Type.String({ minLength: 1, maxLength: 64 }),
});

export type ReturnBarcodeInput = Static<typeof ReturnBarcodeSchema>;

export const OpacSearchQuerySchema = Type.Object({
  q: Type.Optional(Type.String({ maxLength: 200 })),
});

export type OpacSearchQuery = Static<typeof OpacSearchQuerySchema>;

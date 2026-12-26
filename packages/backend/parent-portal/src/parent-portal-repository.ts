/**
 * Parent portal repository interface (in-memory v1 / Postgres).
 */
import type { MutationAuditTxnInput } from '@proctira/backend-audit';

export type LinkStatus = 'active' | 'pending' | 'revoked';
export type LinkRelationship = 'guardian' | 'mother' | 'father' | 'other';
export type ThreadStatus = 'open' | 'closed';
export type SenderRole = 'parent' | 'staff' | 'system';
export type ConsentType =
  'photo_media' | 'medical_treatment' | 'field_trip' | 'data_sharing' | 'other';
export type ConsentStatus = 'pending' | 'approved' | 'denied' | 'revoked';
export type InvoiceStatus = 'open' | 'paid' | 'void' | 'overdue';
export type PaymentMethod = 'sandbox' | 'upi' | 'card' | 'cash';
export type PaymentStatus = 'pending' | 'succeeded' | 'failed';
export type HouseholdStatus = 'active' | 'archived';
export type HouseholdMemberRole = 'primary' | 'guardian' | 'other';
export type HouseholdMemberStatus = 'active' | 'revoked';
export type CustodyType = 'sole' | 'joint' | 'visitation' | 'none';
export type CustodyStatus = 'active' | 'ended';
export type CustodyRestrictionKind = 'court_order' | 'protective_order' | 'school_admin' | 'other';
export type CustodyRestrictionStatus = 'active' | 'lifted';

export interface GuardianHouseholdEntity {
  id: string;
  tenantId: string;
  label: string;
  status: HouseholdStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface GuardianHouseholdMemberEntity {
  id: string;
  tenantId: string;
  householdId: string;
  parentUserId: string;
  role: HouseholdMemberRole;
  status: HouseholdMemberStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface GuardianStudentCustodyEntity {
  id: string;
  tenantId: string;
  studentId: string;
  householdId: string;
  custodyType: CustodyType;
  status: CustodyStatus;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Effective-dated court / protective restriction against a guardian (W1-SEC-03). */
export interface GuardianCustodyRestrictionEntity {
  id: string;
  tenantId: string;
  studentId: string;
  parentUserId: string;
  householdId: string | null;
  restrictionKind: CustodyRestrictionKind;
  blocksMedical: boolean;
  blocksFees: boolean;
  blocksAllAccess: boolean;
  status: CustodyRestrictionStatus;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  courtOrderRef: string;
  notes: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ParentChildLinkEntity {
  id: string;
  tenantId: string;
  parentUserId: string;
  studentId: string;
  relationship: LinkRelationship;
  status: LinkStatus;
  /** Primary household contact (custody/authority signal). */
  isPrimary: boolean;
  /** Required to decide medical_treatment consents. */
  canConsentMedical: boolean;
  /** Required to list or pay student fee invoices. */
  canViewFees: boolean;
  /** Household scope when custody graph is active (W1-SEC-03). */
  householdId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Named authority flags enforced beyond binary parent↔student link. */
export type ParentLinkAuthorityFlag = 'canConsentMedical' | 'canViewFees';

export interface MessageThreadEntity {
  id: string;
  tenantId: string;
  studentId: string;
  subject: string;
  createdBy: string;
  status: ThreadStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface MessageEntity {
  id: string;
  threadId: string;
  tenantId: string;
  senderUserId: string;
  senderRole: SenderRole;
  body: string;
  createdAt: Date;
}

export interface ConsentEntity {
  id: string;
  tenantId: string;
  studentId: string;
  parentUserId: string;
  consentType: ConsentType;
  title: string;
  description: string;
  status: ConsentStatus;
  consentVersion: string;
  /** Stable logical id across append-only versions (W1-PRIV-01). */
  consentChainId: string;
  version: number;
  supersedesId: string | null;
  validFrom: Date;
  validTo: Date | null;
  decidedAt: Date | null;
  createdBy: string | null;
  /** PRC-M318: free-text reason supplied by the guardian on withdraw. */
  withdrawalReason: string | null;
  /** PRC-M318: channel/method the decision was recorded via (e.g. 'portal', 'paper'). */
  decidedVia: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type FeePlanFrequency = 'once' | 'term' | 'month' | 'year';
export type FeePlanStatus = 'active' | 'archived';

export interface FeePlanEntity {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  description: string;
  amountCents: number;
  currency: string;
  frequency: FeePlanFrequency;
  status: FeePlanStatus;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface FeeInvoiceEntity {
  id: string;
  tenantId: string;
  studentId: string;
  planId: string | null;
  title: string;
  description: string;
  amountCents: number;
  currency: string;
  status: InvoiceStatus;
  dueAt: Date | null;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface FeePaymentEntity {
  id: string;
  invoiceId: string;
  tenantId: string;
  payerUserId: string;
  amountCents: number;
  method: PaymentMethod;
  status: PaymentStatus;
  paidAt: Date;
  createdAt: Date;
}

export interface FeeReceiptEntity {
  id: string;
  tenantId: string;
  paymentId: string;
  invoiceId: string;
  receiptNumber: string;
  amountCents: number;
  currency: string;
  issuedAt: Date;
  createdAt: Date;
}

/**
 * PRC-M533: builds the same-transaction audit row for a domain write, given the
 * write's own result. Returning undefined (or omitting the factory entirely)
 * skips the audit append — used by callers that have no actor context (e.g.
 * seed/test paths) rather than failing the whole mutation.
 */
export type ParentPortalAuditFactory<TResult> = (
  result: TResult,
) => Omit<MutationAuditTxnInput, 'tenantId'>;

export interface ParentPortalRepository {
  createChildLink(
    data: Omit<ParentChildLinkEntity, 'createdAt' | 'updatedAt'>,
    auditFactory?: ParentPortalAuditFactory<ParentChildLinkEntity>,
  ): Promise<ParentChildLinkEntity>;
  listChildLinksForParent(tenantId: string, parentUserId: string): Promise<ParentChildLinkEntity[]>;
  listChildLinksForStudent(tenantId: string, studentId: string): Promise<ParentChildLinkEntity[]>;
  findChildLink(id: string, tenantId: string): Promise<ParentChildLinkEntity | null>;
  findActiveLink(
    tenantId: string,
    parentUserId: string,
    studentId: string,
  ): Promise<ParentChildLinkEntity | null>;
  hasActiveLink(tenantId: string, parentUserId: string, studentId: string): Promise<boolean>;

  createHousehold(
    data: Omit<GuardianHouseholdEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<GuardianHouseholdEntity>;
  /** PRC-M319: the tenant's household with this id, or null (another tenant's id is null). */
  findHouseholdById(id: string, tenantId: string): Promise<GuardianHouseholdEntity | null>;
  addHouseholdMember(
    data: Omit<GuardianHouseholdMemberEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<GuardianHouseholdMemberEntity>;
  assignStudentCustody(
    data: Omit<GuardianStudentCustodyEntity, 'createdAt' | 'updatedAt' | 'effectiveTo'>,
  ): Promise<GuardianStudentCustodyEntity>;
  createCustodyRestriction(
    data: Omit<GuardianCustodyRestrictionEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<GuardianCustodyRestrictionEntity>;
  listActiveCustodyHouseholdIdsForStudent(
    tenantId: string,
    studentId: string,
    at?: Date,
  ): Promise<string[]>;
  listActiveHouseholdIdsForParent(tenantId: string, parentUserId: string): Promise<string[]>;
  /**
   * Active effective-dated restrictions for a guardian↔student pair.
   * Used to fail closed governed ops and all-access blocks.
   */
  listActiveCustodyRestrictions(
    tenantId: string,
    parentUserId: string,
    studentId: string,
    at?: Date,
  ): Promise<GuardianCustodyRestrictionEntity[]>;

  /** PRC-M533: `auditFactory` appends the audit row in the insert transaction. */
  createThread(
    data: Omit<MessageThreadEntity, 'createdAt' | 'updatedAt'>,
    auditFactory?: ParentPortalAuditFactory<MessageThreadEntity>,
  ): Promise<MessageThreadEntity>;
  listThreadsForStudentIds(tenantId: string, studentIds: string[]): Promise<MessageThreadEntity[]>;
  findThreadById(id: string, tenantId: string): Promise<MessageThreadEntity | null>;

  /**
   * PRC-M533: the message insert, the thread `updated_at` bump and (with `auditFactory`) the
   * audit row commit in one transaction.
   */
  createMessage(
    data: Omit<MessageEntity, 'createdAt'>,
    auditFactory?: ParentPortalAuditFactory<MessageEntity>,
  ): Promise<MessageEntity>;
  listMessagesForThread(tenantId: string, threadId: string): Promise<MessageEntity[]>;

  createConsent(
    data: Omit<ConsentEntity, 'createdAt' | 'updatedAt' | 'validTo' | 'decidedAt'> & {
      decidedAt?: Date | null;
    },
  ): Promise<ConsentEntity>;
  listConsentsForParent(tenantId: string, parentUserId: string): Promise<ConsentEntity[]>;
  findConsentById(id: string, tenantId: string): Promise<ConsentEntity | null>;
  /** All versions for a consent chain (audit), oldest first. */
  listConsentVersions(tenantId: string, consentChainId: string): Promise<ConsentEntity[]>;
  /**
   * Close an open version's effective window (valid_to only).
   * Body/status mutation is refused by the DB + service layer.
   */
  closeConsentValidTo(tenantId: string, id: string, validTo: Date): Promise<ConsentEntity | null>;
  /**
   * PRC-M315: atomically close the current open version and insert its successor.
   * Implementations MUST make this appear atomic from the caller's perspective —
   * either both the close and the insert happen, or neither does — so two
   * concurrent decisions on the same open version cannot both succeed. Throws
   * ConflictError when `currentId` is already closed, or when a concurrent
   * decision already inserted the next version for the chain.
   */
  appendConsentVersion(
    tenantId: string,
    input: {
      currentId: string;
      successor: Omit<ConsentEntity, 'createdAt' | 'updatedAt' | 'validTo' | 'decidedAt'> & {
        decidedAt?: Date | null;
      };
      closedAt: Date;
    },
    auditFactory?: ParentPortalAuditFactory<ConsentEntity>,
  ): Promise<ConsentEntity>;

  createFeePlan(data: Omit<FeePlanEntity, 'createdAt' | 'updatedAt'>): Promise<FeePlanEntity>;
  listFeePlans(tenantId: string): Promise<FeePlanEntity[]>;
  findFeePlanById(id: string, tenantId: string): Promise<FeePlanEntity | null>;

  createInvoice(data: Omit<FeeInvoiceEntity, 'createdAt' | 'updatedAt'>): Promise<FeeInvoiceEntity>;
  listInvoicesForStudentIds(tenantId: string, studentIds: string[]): Promise<FeeInvoiceEntity[]>;
  listInvoicesForTenant(tenantId: string): Promise<FeeInvoiceEntity[]>;
  findInvoiceById(id: string, tenantId: string): Promise<FeeInvoiceEntity | null>;
  updateInvoice(
    id: string,
    tenantId: string,
    data: Partial<Pick<FeeInvoiceEntity, 'status'>>,
    auditFactory?: ParentPortalAuditFactory<FeeInvoiceEntity>,
  ): Promise<FeeInvoiceEntity | null>;

  createPayment(
    data: Omit<FeePaymentEntity, 'createdAt'>,
    auditFactory?: ParentPortalAuditFactory<FeePaymentEntity>,
  ): Promise<FeePaymentEntity>;
  listPaymentsForTenant(tenantId: string): Promise<FeePaymentEntity[]>;

  createReceipt(data: Omit<FeeReceiptEntity, 'createdAt'>): Promise<FeeReceiptEntity>;
  listReceiptsForTenant(tenantId: string): Promise<FeeReceiptEntity[]>;
  listReceiptsForInvoiceIds(tenantId: string, invoiceIds: string[]): Promise<FeeReceiptEntity[]>;
  findReceiptById(id: string, tenantId: string): Promise<FeeReceiptEntity | null>;
}

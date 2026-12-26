/**
 * Parent portal service — child links, messaging, consents, fee sandbox, academic reads.
 */
import {
  appendAuditEntryOnClient,
  toCreateAuditLogInput,
  type MutationAuditTxnInput,
} from '@proctira/backend-audit';
import { AppError, BusinessRuleError, ForbiddenError, NotFoundError } from '@proctira/common';
import type { PgQueryable } from '@proctira/database';
import { v4 as uuidv4 } from 'uuid';

import {
  EmptyAcademicVisibilityStore,
  STUDENT_SELF_BINDING_ASSUMPTION,
  type AcademicVisibilityStore,
} from './academic-visibility.js';
import type {
  ConsentEntity,
  FeeInvoiceEntity,
  MessageEntity,
  ParentChildLinkEntity,
  ParentLinkAuthorityFlag,
  ParentPortalRepository,
} from './parent-portal-repository.js';
import type {
  CreateConsentInput,
  CreateFeePlanInput,
  CreateInvoiceInput,
  CreateThreadInput,
  DecideConsentInput,
  LinkChildInput,
  PayInvoiceInput,
  SupersedeConsentInput,
  WithdrawConsentInput,
} from './schemas.js';

/**
 * PRC-M533: actor identity the route/gateway resolved from the verified JWT (and client IP),
 * supplied so the repository's same-transaction audit write records who made the regulated
 * mutation. Absent (e.g. a direct service caller with no HTTP request) ⇒ no audit row is
 * appended — the mutation itself still succeeds (this finding adds proof of audit coverage
 * for the four named mutation families; it never makes the audit a precondition for the write).
 */
export interface ParentPortalAuditActor {
  userId: string;
  userName: string;
  ipAddress: string;
}

/**
 * PRC-M533: one of the four mutation families the finding names (decide/withdraw/supersede
 * consent, link create, invoice void, payment record — 6 call sites total since consent has
 * three). Shape matches FeesMoneyAuditEvent (packages/backend/fees/src/fees-repository.ts,
 * consumed by fees-plugin.ts's buildMoneyAuditSink) adapted to this package's entities.
 */
export type ParentPortalAuditEvent = {
  kind:
    | 'consent_decide'
    | 'consent_withdraw'
    | 'consent_supersede'
    | 'link_create'
    | 'invoice_void'
    | 'payment_record'
    // PRC-M533 (owner decision 2026-11-21): parent-portal messages are audited too.
    | 'thread_create'
    | 'message_create';
  entityId: string;
  beforeStatus?: string | null;
  afterStatus?: string | null;
  details?: Record<string, unknown>;
};

/**
 * PRC-M533: maps an actor + audit event to the same-transaction audit entry handed to a
 * repository method's `auditFactory` parameter. Mirrors FeesMoneyAuditSink's role (a thin
 * request/actor -> audit-input closure, see fees-plugin.ts's buildMoneyAuditSink) adapted to
 * this package's auditFactory-based repository contract (appendAuditEntryOnClient is called
 * inside the repository's own withPgTenant callback, not via a tx-bound callback parameter).
 */
export type ParentPortalAuditSink = (
  actor: ParentPortalAuditActor,
  event: ParentPortalAuditEvent,
) => Omit<MutationAuditTxnInput, 'tenantId'>;

const AUDIT_CREATE_KINDS: ReadonlySet<ParentPortalAuditEvent['kind']> = new Set([
  'link_create',
  'consent_supersede',
  'payment_record',
  'thread_create',
  'message_create',
]);

/** Default {@link ParentPortalAuditSink}: entityType 'parent-portal', one row per event. */
export function defaultParentPortalAuditSink(
  actor: ParentPortalAuditActor,
  event: ParentPortalAuditEvent,
): Omit<MutationAuditTxnInput, 'tenantId'> {
  return {
    entityType: 'parent-portal',
    entityId: event.entityId,
    operation: AUDIT_CREATE_KINDS.has(event.kind) ? 'CREATE' : 'UPDATE',
    userId: actor.userId,
    userName: actor.userName,
    ipAddress: actor.ipAddress,
    beforeValues: event.beforeStatus !== undefined ? { status: event.beforeStatus } : null,
    afterValues:
      event.afterStatus !== undefined
        ? { status: event.afterStatus, ...event.details }
        : (event.details ?? null),
    metadata: { regulated: `parent-portal.${event.kind}`, atomic: true },
  };
}

/** PRC-M533: message audit row (ids and sender role only, never the message body). */
function messageAuditFactory(
  auditActor: ParentPortalAuditActor | undefined,
): ((message: MessageEntity) => Omit<MutationAuditTxnInput, 'tenantId'>) | undefined {
  if (!auditActor) return undefined;
  return (message) =>
    defaultParentPortalAuditSink(auditActor, {
      kind: 'message_create',
      entityId: message.id,
      details: {
        threadId: message.threadId,
        senderUserId: message.senderUserId,
        senderRole: message.senderRole,
      },
    });
}

export { STUDENT_SELF_BINDING_ASSUMPTION };

/** Student principal for self-service reads. Bound by id only (PRC-H075); email is not an identity link. */
export interface StudentActor {
  userId: string;
}

/**
 * PRC-M533: structural shape of FeesService's `FeesMoneyAuditSink` for the void branch. The
 * fees repository bound to the invoice lock exposes its transaction client (null in memory).
 */
export type FeesLedgerVoidAuditSink = (
  tx: { transactionClient?(): PgQueryable | null },
  event: { entityId: string; invoiceId: string | null; beforeStatus: string; afterStatus: string },
) => Promise<void>;

/** PRC-M533: structural shape of FeesService.recordPayment's `appendAuditInTxn` hook. */
export type FeesLedgerPaymentAuditHook = (
  client: PgQueryable,
  settled: {
    invoice: { status: string };
    payment: { id: string; invoiceId: string; amountCents: number; method: string };
  },
) => Promise<void>;

/** Duck-typed FeesService so parent-portal fee routes share one ledger (G-903). */
export interface FeesLedgerPort {
  createFeePlan(tenantId: string, actorId: string, input: CreateFeePlanInput): Promise<unknown>;
  listFeePlans(tenantId: string): Promise<unknown[]>;
  createInvoice(tenantId: string, actorId: string, input: CreateInvoiceInput): Promise<unknown>;
  listInvoices(tenantId: string): Promise<unknown[]>;
  listInvoicesForStudentIds(tenantId: string, studentIds: string[]): Promise<unknown[]>;
  getInvoice(tenantId: string, invoiceId: string): Promise<{ studentId: string }>;
  /** PRC-H058: FeesService.voidInvoice — status check, void and reversal journal in one invoice lock. */
  voidInvoice(
    tenantId: string,
    invoiceId: string,
    options?: {
      actorId?: string | null;
      reason?: string | null;
      /** PRC-M533: FeesMoneyAuditSink — runs on the invoice-lock transaction before COMMIT. */
      audit?: FeesLedgerVoidAuditSink;
    },
  ): Promise<unknown>;
  recordPayment(
    tenantId: string,
    actorId: string,
    input: {
      invoiceId: string;
      payerUserId?: string;
      method?: PayInvoiceInput['method'];
      // PRC-C001: replay-safe key so a re-submitted pay request settles at most once.
      idempotencyKey?: string;
    },
    /** PRC-M533: appended on the settlement transaction's client before COMMIT. */
    options?: { appendAuditInTxn?: FeesLedgerPaymentAuditHook },
  ): Promise<{ invoice: unknown; payment: unknown; receipt: unknown }>;
  listPayments(tenantId: string): Promise<unknown[]>;
  listReceipts(tenantId: string): Promise<unknown[]>;
  listReceiptsForInvoiceIds(tenantId: string, invoiceIds: string[]): Promise<unknown[]>;
  getReceipt(tenantId: string, receiptId: string): Promise<unknown>;
  /**
   * PR A T1.6: FeesService.createOnlinePaymentOrder — opens a PSP order (no money moves;
   * the signed webhook settles). Absent when the ledger has no online payment support.
   */
  createOnlinePaymentOrder?(
    tenantId: string,
    payerUserId: string,
    invoiceId: string,
  ): Promise<OnlinePaymentOrderView>;
}

/** PR A T1.6: public checkout data returned to the guardian (no secrets). */
export interface OnlinePaymentOrderView {
  provider: string;
  orderId: string;
  keyId: string;
  amountCents: number;
  currency: string;
  invoiceId: string;
}

/** PR A T1.6: 409 when online payment is not wired for this deployment. */
export class OnlinePaymentUnavailableError extends AppError {
  constructor(message = 'Online payment is not available for this school') {
    super(message, 'ONLINE_PAYMENT_UNAVAILABLE', 409);
  }
}

/** PRC-L211: keep only `studentId` when given; an unlinked id leaves nothing. */
function narrowToChild(linked: string[], studentId: string | undefined): string[] {
  if (studentId === undefined) return linked;
  return linked.includes(studentId) ? [studentId] : [];
}

export class ParentPortalService {
  constructor(
    private readonly repository: ParentPortalRepository,
    private readonly academicStore: AcademicVisibilityStore = new EmptyAcademicVisibilityStore(),
    private readonly fees?: FeesLedgerPort,
  ) {}

  async linkChild(
    tenantId: string,
    parentUserId: string,
    input: LinkChildInput,
    // PRC-M533: auditActor is optional — absent (e.g. a non-HTTP caller) means no audit row
    // is appended, matching this FEAT's own "audit proof, not an audit precondition" scope.
    options: { isStaff?: boolean; auditActor?: ParentPortalAuditActor } = {},
  ) {
    const existing = await this.repository.hasActiveLink(tenantId, parentUserId, input.studentId);
    if (existing) {
      throw new BusinessRuleError('Parent is already linked to this student');
    }

    // PRC-M531: a self-service (non-staff) caller MUST NOT be able to grant itself
    // authority. Such links are created in a 'pending' state with every authority
    // flag off; a staff member reviews and elevates them. Only a staff caller may
    // assert isPrimary / canConsentMedical / canViewFees and create an 'active' link.
    const isStaff = options.isStaff === true;
    const auditActor = options.auditActor;
    return this.repository.createChildLink(
      {
        id: uuidv4(),
        tenantId,
        parentUserId,
        studentId: input.studentId,
        relationship: input.relationship ?? 'guardian',
        status: isStaff ? 'active' : 'pending',
        isPrimary: isStaff ? (input.isPrimary ?? false) : false,
        canConsentMedical: isStaff ? (input.canConsentMedical ?? false) : false,
        canViewFees: isStaff ? (input.canViewFees ?? false) : false,
        householdId: isStaff ? (input.householdId ?? null) : null,
      },
      auditActor
        ? (link: ParentChildLinkEntity) =>
            defaultParentPortalAuditSink(auditActor, {
              kind: 'link_create',
              entityId: link.id,
              afterStatus: link.status,
              details: { parentUserId: link.parentUserId, studentId: link.studentId },
            })
        : undefined,
    );
  }

  /** Staff provisioning — guardian household unit (W1-SEC-03). */
  async createHousehold(tenantId: string, input: { id?: string; label?: string } = {}) {
    return this.repository.createHousehold({
      id: input.id ?? uuidv4(),
      tenantId,
      label: input.label ?? '',
      status: 'active',
    });
  }

  /** Staff provisioning — guardian membership in a household. */
  async addHouseholdMember(
    tenantId: string,
    input: {
      householdId: string;
      parentUserId: string;
      role?: 'primary' | 'guardian' | 'other';
    },
  ) {
    await this.assertHouseholdInTenant(tenantId, input.householdId);
    return this.repository.addHouseholdMember({
      id: uuidv4(),
      tenantId,
      householdId: input.householdId,
      parentUserId: input.parentUserId,
      role: input.role ?? 'guardian',
      status: 'active',
    });
  }

  /** Staff provisioning — assign student custody to a household. */
  async assignStudentCustody(
    tenantId: string,
    input: {
      studentId: string;
      householdId: string;
      custodyType?: 'sole' | 'joint' | 'visitation' | 'none';
      effectiveFrom?: Date;
    },
  ) {
    await this.assertHouseholdInTenant(tenantId, input.householdId);
    return this.repository.assignStudentCustody({
      id: uuidv4(),
      tenantId,
      studentId: input.studentId,
      householdId: input.householdId,
      custodyType: input.custodyType ?? 'sole',
      status: 'active',
      effectiveFrom: input.effectiveFrom ?? new Date(),
    });
  }

  /** Staff provisioning — court / protective restriction order (W1-SEC-03 COMPLETE). */
  async createCustodyRestriction(
    tenantId: string,
    input: {
      studentId: string;
      parentUserId: string;
      householdId?: string | null;
      restrictionKind?: 'court_order' | 'protective_order' | 'school_admin' | 'other';
      blocksMedical?: boolean;
      blocksFees?: boolean;
      blocksAllAccess?: boolean;
      effectiveFrom?: Date;
      effectiveTo?: Date | null;
      courtOrderRef?: string;
      notes?: string;
    },
  ) {
    if (input.householdId != null) {
      await this.assertHouseholdInTenant(tenantId, input.householdId);
    }
    const effectiveFrom = input.effectiveFrom ?? new Date();
    if (input.effectiveTo != null && input.effectiveTo <= effectiveFrom) {
      throw new BusinessRuleError('Restriction effectiveTo must be after effectiveFrom');
    }
    return this.repository.createCustodyRestriction({
      id: uuidv4(),
      tenantId,
      studentId: input.studentId,
      parentUserId: input.parentUserId,
      householdId: input.householdId ?? null,
      restrictionKind: input.restrictionKind ?? 'court_order',
      blocksMedical: input.blocksMedical ?? true,
      blocksFees: input.blocksFees ?? true,
      blocksAllAccess: input.blocksAllAccess ?? false,
      status: 'active',
      effectiveFrom,
      effectiveTo: input.effectiveTo ?? null,
      courtOrderRef: input.courtOrderRef ?? '',
      notes: input.notes ?? '',
    });
  }

  /**
   * PRC-M319: a household id from a request must name a household of this tenant. The
   * household FK is not tenant-composite, so without this check staff could attach a
   * guardian or custody row to another tenant's household. 404, no existence oracle.
   */
  private async assertHouseholdInTenant(tenantId: string, householdId: string): Promise<void> {
    const household = await this.repository.findHouseholdById(householdId, tenantId);
    if (!household) {
      throw new NotFoundError(`Household with id '${householdId}' not found`);
    }
  }

  /**
   * PRC-M319: staff creates an active, authority-bearing link for a named guardian. The
   * household, when given, must belong to this tenant.
   */
  async linkChildByStaff(
    tenantId: string,
    parentUserId: string,
    input: LinkChildInput,
    auditActor?: ParentPortalAuditActor,
  ) {
    if (input.householdId != null) {
      await this.assertHouseholdInTenant(tenantId, input.householdId);
    }
    return this.linkChild(tenantId, parentUserId, input, { isStaff: true, auditActor });
  }

  /** PRC-M319: staff opens a thread with a student's guardians; the first message is 'staff'. */
  async createStaffThread(tenantId: string, staffUserId: string, input: CreateThreadInput) {
    const thread = await this.repository.createThread({
      id: uuidv4(),
      tenantId,
      studentId: input.studentId,
      subject: input.subject,
      createdBy: staffUserId,
      status: 'open',
    });
    const message = await this.repository.createMessage({
      id: uuidv4(),
      threadId: thread.id,
      tenantId,
      senderUserId: staffUserId,
      senderRole: 'staff',
      body: input.body,
    });
    return { thread, message };
  }

  /** PRC-M319: staff view of one student's threads in this tenant. */
  async listStaffThreadsForStudent(tenantId: string, studentId: string) {
    return this.repository.listThreadsForStudentIds(tenantId, [studentId]);
  }

  /** PRC-M319: staff read of a thread in this tenant (no guardian-link check). */
  async listStaffMessages(tenantId: string, threadId: string) {
    const thread = await this.repository.findThreadById(threadId, tenantId);
    if (!thread) {
      throw new NotFoundError(`Message thread with id '${threadId}' not found`);
    }
    return this.repository.listMessagesForThread(tenantId, threadId);
  }

  /** PRC-M319: staff reply; always posted as 'staff'. */
  async addStaffMessage(tenantId: string, staffUserId: string, threadId: string, body: string) {
    return this.addMessage(tenantId, staffUserId, threadId, body, 'staff');
  }

  async listChildrenForParent(tenantId: string, parentUserId: string) {
    return this.getAccessibleLinks(tenantId, parentUserId);
  }

  async listChildrenForStudent(tenantId: string, studentId: string) {
    return this.repository.listChildLinksForStudent(tenantId, studentId);
  }

  private async getAccessibleLinks(
    tenantId: string,
    parentUserId: string,
  ): Promise<ParentChildLinkEntity[]> {
    const links = await this.repository.listChildLinksForParent(tenantId, parentUserId);
    const accessible: ParentChildLinkEntity[] = [];
    for (const link of links) {
      if (
        await this.hasHouseholdCustodyAccess(
          tenantId,
          parentUserId,
          link.studentId,
          link.householdId,
        )
      ) {
        accessible.push(link);
      }
    }
    return accessible;
  }

  private async getLinkedStudentIds(tenantId: string, parentUserId: string): Promise<string[]> {
    const links = await this.getAccessibleLinks(tenantId, parentUserId);
    return links.map((link) => link.studentId);
  }

  /** Student ids where the guardian may view/pay fees. */
  private async getFeeVisibleStudentIds(tenantId: string, parentUserId: string): Promise<string[]> {
    const links = await this.getAccessibleLinks(tenantId, parentUserId);
    const visible: string[] = [];
    for (const link of links) {
      if (!link.canViewFees) continue;
      const restrictions = await this.repository.listActiveCustodyRestrictions(
        tenantId,
        parentUserId,
        link.studentId,
      );
      const blocked = restrictions.some((row) => {
        if (
          link.householdId != null &&
          row.householdId != null &&
          row.householdId !== link.householdId
        ) {
          return false;
        }
        return row.blocksFees;
      });
      if (!blocked) visible.push(link.studentId);
    }
    return visible;
  }

  /**
   * W1-SEC-03 COMPLETE: guardian access requires an active effective-dated
   * custody overlap with the parent's household. Missing custody ⇒ deny
   * (fail closed). Active blocks_all_access restrictions also deny.
   */
  private async hasHouseholdCustodyAccess(
    tenantId: string,
    parentUserId: string,
    studentId: string,
    linkHouseholdId: string | null,
  ): Promise<boolean> {
    const custodyHouseholds = await this.repository.listActiveCustodyHouseholdIdsForStudent(
      tenantId,
      studentId,
    );
    // Fail closed: no custody rows ⇒ no guardian access.
    if (custodyHouseholds.length === 0) {
      return false;
    }

    const parentHouseholds = await this.repository.listActiveHouseholdIdsForParent(
      tenantId,
      parentUserId,
    );
    const eligible = custodyHouseholds.filter((householdId) =>
      parentHouseholds.includes(householdId),
    );
    if (eligible.length === 0) {
      return false;
    }
    if (linkHouseholdId != null && !eligible.includes(linkHouseholdId)) {
      return false;
    }

    const restrictions = await this.repository.listActiveCustodyRestrictions(
      tenantId,
      parentUserId,
      studentId,
    );
    const blocked = restrictions.some((row) => {
      if (!row.blocksAllAccess) return false;
      if (row.householdId != null && !eligible.includes(row.householdId)) return false;
      return true;
    });
    return !blocked;
  }

  private async assertParentLinkedToStudent(
    tenantId: string,
    parentUserId: string,
    studentId: string,
  ): Promise<ParentChildLinkEntity> {
    const link = await this.repository.findActiveLink(tenantId, parentUserId, studentId);
    if (!link) {
      throw new NotFoundError(`Student with id '${studentId}' not found`);
    }
    if (
      !(await this.hasHouseholdCustodyAccess(tenantId, parentUserId, studentId, link.householdId))
    ) {
      throw new NotFoundError(`Student with id '${studentId}' not found`);
    }
    return link;
  }

  /**
   * PRC-H073: staff-facing link assertion for consent create/supersede. Unlike the
   * guardian-facing {@link assertParentLinkedToStudent} (which returns 404 to avoid leaking
   * whether a student exists to an untrusted caller), the caller here is already trusted staff
   * naming a (parent, student) pair, so a missing/withdrawn link is a 422 business-rule error.
   */
  private async assertConsentTargetLinked(
    tenantId: string,
    parentUserId: string,
    studentId: string,
  ): Promise<ParentChildLinkEntity> {
    const link = await this.repository.findActiveLink(tenantId, parentUserId, studentId);
    if (!link) {
      throw new BusinessRuleError(
        'Consent target guardian is not an active linked guardian for this student',
      );
    }
    return link;
  }

  /**
   * Relationship-scoped gate: linked parent must hold the named authority flag
   * and must not be under an active restriction that suspends that authority.
   * Unlinked / no custody → 404 (no existence leak). Linked without flag or
   * restricted → 403.
   */
  private async assertParentAuthority(
    tenantId: string,
    parentUserId: string,
    studentId: string,
    flag: ParentLinkAuthorityFlag,
  ): Promise<ParentChildLinkEntity> {
    const link = await this.assertParentLinkedToStudent(tenantId, parentUserId, studentId);
    if (!link[flag]) {
      throw new ForbiddenError(
        flag === 'canConsentMedical'
          ? 'Guardian is not authorised to decide medical consents for this student'
          : 'Guardian is not authorised to view or pay fees for this student',
      );
    }

    const restrictions = await this.repository.listActiveCustodyRestrictions(
      tenantId,
      parentUserId,
      studentId,
    );
    const blockedByRestriction = restrictions.some((row) => {
      if (
        link.householdId != null &&
        row.householdId != null &&
        row.householdId !== link.householdId
      ) {
        return false;
      }
      if (flag === 'canConsentMedical') return row.blocksMedical;
      return row.blocksFees;
    });
    if (blockedByRestriction) {
      throw new ForbiddenError(
        flag === 'canConsentMedical'
          ? 'Guardian medical authority is suspended by an active custody restriction'
          : 'Guardian fee authority is suspended by an active custody restriction',
      );
    }
    return link;
  }

  async createThread(
    tenantId: string,
    parentUserId: string,
    input: CreateThreadInput,
    // PRC-M533: absent (non-HTTP caller) means no audit row, as for the other mutations.
    auditActor?: ParentPortalAuditActor,
  ) {
    await this.assertParentLinkedToStudent(tenantId, parentUserId, input.studentId);
    const thread = await this.repository.createThread(
      {
        id: uuidv4(),
        tenantId,
        studentId: input.studentId,
        subject: input.subject,
        createdBy: parentUserId,
        status: 'open',
      },
      // PRC-M533: same-transaction audit for the thread insert (ids only, no subject/body).
      auditActor
        ? (created) =>
            defaultParentPortalAuditSink(auditActor, {
              kind: 'thread_create',
              entityId: created.id,
              afterStatus: created.status,
              details: { studentId: created.studentId, createdBy: created.createdBy },
            })
        : undefined,
    );
    const message = await this.repository.createMessage(
      {
        id: uuidv4(),
        threadId: thread.id,
        tenantId,
        senderUserId: parentUserId,
        senderRole: 'parent',
        body: input.body,
      },
      messageAuditFactory(auditActor),
    );
    return { thread, message };
  }

  /**
   * PRC-L211: `studentId` narrows the list to one linked child server-side. An
   * id the parent is not linked to yields an empty list (no existence oracle).
   */
  async listThreadsForParent(tenantId: string, parentUserId: string, studentId?: string) {
    const studentIds = narrowToChild(
      await this.getLinkedStudentIds(tenantId, parentUserId),
      studentId,
    );
    return this.repository.listThreadsForStudentIds(tenantId, studentIds);
  }

  async addMessage(
    tenantId: string,
    parentUserId: string,
    threadId: string,
    body: string,
    senderRole: 'parent' | 'staff' | 'system' = 'parent',
    // PRC-M533: absent (non-HTTP caller) means no audit row, as for the other mutations.
    auditActor?: ParentPortalAuditActor,
  ) {
    const thread = await this.repository.findThreadById(threadId, tenantId);
    if (!thread) {
      throw new NotFoundError(`Message thread with id '${threadId}' not found`);
    }

    if (senderRole === 'parent') {
      await this.assertParentLinkedToStudent(tenantId, parentUserId, thread.studentId);
    }

    return this.repository.createMessage(
      {
        id: uuidv4(),
        threadId,
        tenantId,
        senderUserId: parentUserId,
        senderRole,
        body,
      },
      messageAuditFactory(auditActor),
    );
  }

  async listMessages(tenantId: string, parentUserId: string, threadId: string) {
    const thread = await this.repository.findThreadById(threadId, tenantId);
    if (!thread) {
      throw new NotFoundError(`Message thread with id '${threadId}' not found`);
    }

    await this.assertParentLinkedToStudent(tenantId, parentUserId, thread.studentId);
    return this.repository.listMessagesForThread(tenantId, threadId);
  }

  async createConsentRequest(tenantId: string, actorId: string, input: CreateConsentInput) {
    // PRC-H073: the route restricts this to staff. Staff must still name a real (parent,student)
    // relationship — a consent addressed to a guardian who is not linked to the student is a
    // business-rule violation (422), not a valid record to create.
    await this.assertConsentTargetLinked(tenantId, input.parentUserId, input.studentId);
    const id = uuidv4();
    const validFrom = new Date();
    return this.repository.createConsent({
      id,
      tenantId,
      studentId: input.studentId,
      parentUserId: input.parentUserId,
      consentType: input.consentType,
      title: input.title,
      description: input.description ?? '',
      status: 'pending',
      consentVersion: input.consentVersion,
      consentChainId: id,
      version: 1,
      supersedesId: null,
      validFrom,
      createdBy: actorId,
      withdrawalReason: null,
      decidedVia: null,
    });
  }

  /** PRC-L211: optional server-side narrowing to one child. */
  async listConsentsForParent(tenantId: string, parentUserId: string, studentId?: string) {
    const consents = await this.repository.listConsentsForParent(tenantId, parentUserId);
    return studentId === undefined
      ? consents
      : consents.filter((consent) => consent.studentId === studentId);
  }

  async listConsentHistory(tenantId: string, parentUserId: string, consentId: string) {
    const consent = await this.repository.findConsentById(consentId, tenantId);
    if (!consent || consent.parentUserId !== parentUserId) {
      throw new NotFoundError(`Consent with id '${consentId}' not found`);
    }
    return this.repository.listConsentVersions(tenantId, consent.consentChainId);
  }

  /**
   * W1-PRIV-01: historical consent bodies are immutable. Callers must withdraw/supersede.
   */
  refuseConsentBodyMutation(): never {
    throw new BusinessRuleError(
      'Consent body fields are immutable; use withdraw or supersede to create a new version',
    );
  }

  async decideConsent(
    tenantId: string,
    parentUserId: string,
    consentId: string,
    input: DecideConsentInput,
    auditActor?: ParentPortalAuditActor,
  ) {
    const consent = await this.repository.findConsentById(consentId, tenantId);
    if (!consent) {
      throw new NotFoundError(`Consent with id '${consentId}' not found`);
    }
    if (consent.parentUserId !== parentUserId) {
      throw new NotFoundError(`Consent with id '${consentId}' not found`);
    }
    if (consent.validTo != null) {
      throw new BusinessRuleError('Consent version is closed; operate on the current open version');
    }
    if (consent.status !== 'pending') {
      throw new BusinessRuleError('Consent has already been decided');
    }

    // P0-03: medical_treatment decisions require can_consent_medical on the active link.
    if (consent.consentType === 'medical_treatment') {
      await this.assertParentAuthority(
        tenantId,
        parentUserId,
        consent.studentId,
        'canConsentMedical',
      );
    } else {
      // Non-medical consents still require an active parent↔student link.
      await this.assertParentLinkedToStudent(tenantId, parentUserId, consent.studentId);
    }

    const decidedAt = new Date();
    // PRC-M315: close+insert run as one atomic call so two concurrent decisions
    // on the same open version cannot both succeed.
    return this.repository.appendConsentVersion(
      tenantId,
      {
        currentId: consent.id,
        closedAt: decidedAt,
        successor: {
          id: uuidv4(),
          tenantId,
          studentId: consent.studentId,
          parentUserId: consent.parentUserId,
          consentType: consent.consentType,
          title: consent.title,
          description: consent.description,
          status: input.status,
          consentVersion: consent.consentVersion,
          consentChainId: consent.consentChainId,
          version: consent.version + 1,
          supersedesId: consent.id,
          validFrom: decidedAt,
          decidedAt,
          createdBy: consent.createdBy,
          withdrawalReason: null,
          decidedVia: null,
        },
      },
      // PRC-M533: same-transaction audit for the consent decide mutation.
      auditActor
        ? (successor: ConsentEntity) =>
            defaultParentPortalAuditSink(auditActor, {
              kind: 'consent_decide',
              entityId: successor.id,
              beforeStatus: consent.status,
              afterStatus: successor.status,
              details: { consentChainId: successor.consentChainId },
            })
        : undefined,
    );
  }

  /**
   * Withdraw (revoke) the current open consent version by appending a revoked successor.
   */
  async withdrawConsent(
    tenantId: string,
    parentUserId: string,
    consentId: string,
    input: WithdrawConsentInput = {},
    auditActor?: ParentPortalAuditActor,
  ) {
    const consent = await this.repository.findConsentById(consentId, tenantId);
    if (!consent || consent.parentUserId !== parentUserId) {
      throw new NotFoundError(`Consent with id '${consentId}' not found`);
    }
    if (consent.validTo != null) {
      throw new BusinessRuleError('Consent version is closed; operate on the current open version');
    }
    if (consent.status === 'revoked') {
      throw new BusinessRuleError('Consent is already withdrawn');
    }
    if (consent.status === 'pending') {
      throw new BusinessRuleError(
        'Pending consents cannot be withdrawn; deny or supersede instead',
      );
    }

    if (consent.consentType === 'medical_treatment') {
      await this.assertParentAuthority(
        tenantId,
        parentUserId,
        consent.studentId,
        'canConsentMedical',
      );
    } else {
      await this.assertParentLinkedToStudent(tenantId, parentUserId, consent.studentId);
    }

    const at = new Date();
    // PRC-M315: atomic close+insert. PRC-M318: persist the withdrawal reason /
    // decision channel instead of dropping them on the floor.
    return this.repository.appendConsentVersion(
      tenantId,
      {
        currentId: consent.id,
        closedAt: at,
        successor: {
          id: uuidv4(),
          tenantId,
          studentId: consent.studentId,
          parentUserId: consent.parentUserId,
          consentType: consent.consentType,
          title: consent.title,
          description: consent.description,
          status: 'revoked',
          consentVersion: consent.consentVersion,
          consentChainId: consent.consentChainId,
          version: consent.version + 1,
          supersedesId: consent.id,
          validFrom: at,
          decidedAt: at,
          createdBy: parentUserId,
          withdrawalReason: input.reason ?? null,
          decidedVia: input.decidedVia ?? null,
        },
      },
      // PRC-M533: same-transaction audit for the consent withdraw mutation.
      auditActor
        ? (successor: ConsentEntity) =>
            defaultParentPortalAuditSink(auditActor, {
              kind: 'consent_withdraw',
              entityId: successor.id,
              beforeStatus: consent.status,
              afterStatus: successor.status,
              details: { consentChainId: successor.consentChainId },
            })
        : undefined,
    );
  }

  /**
   * Supersede with a new policy/form version: closes prior and appends a pending successor.
   */
  async supersedeConsent(
    tenantId: string,
    actorId: string,
    consentId: string,
    input: SupersedeConsentInput,
    auditActor?: ParentPortalAuditActor,
  ) {
    const consent = await this.repository.findConsentById(consentId, tenantId);
    if (!consent) {
      throw new NotFoundError(`Consent with id '${consentId}' not found`);
    }
    // PRC-H073: the route restricts this to staff. Do not re-open a consent chain for a guardian
    // who is no longer an active linked guardian of the student.
    await this.assertConsentTargetLinked(tenantId, consent.parentUserId, consent.studentId);
    if (consent.validTo != null) {
      throw new BusinessRuleError('Consent version is closed; operate on the current open version');
    }
    if (
      input.consentVersion === consent.consentVersion &&
      !input.title &&
      input.description === undefined
    ) {
      throw new BusinessRuleError(
        'Supersede requires a new consentVersion (or title/description change)',
      );
    }

    const at = new Date();
    // PRC-M315: atomic close+insert so two concurrent supersede/decide/withdraw
    // calls on the same open version cannot both succeed.
    return this.repository.appendConsentVersion(
      tenantId,
      {
        currentId: consent.id,
        closedAt: at,
        successor: {
          id: uuidv4(),
          tenantId,
          studentId: consent.studentId,
          parentUserId: consent.parentUserId,
          consentType: consent.consentType,
          title: input.title ?? consent.title,
          description: input.description ?? consent.description,
          status: 'pending',
          consentVersion: input.consentVersion,
          consentChainId: consent.consentChainId,
          version: consent.version + 1,
          supersedesId: consent.id,
          validFrom: at,
          createdBy: actorId,
          withdrawalReason: null,
          decidedVia: null,
        },
      },
      // PRC-M533: same-transaction audit for the consent supersede mutation.
      auditActor
        ? (successor: ConsentEntity) =>
            defaultParentPortalAuditSink(auditActor, {
              kind: 'consent_supersede',
              entityId: successor.id,
              beforeStatus: consent.status,
              afterStatus: successor.status,
              details: { consentChainId: successor.consentChainId },
            })
        : undefined,
    );
  }

  async createFeePlan(tenantId: string, actorId: string, input: CreateFeePlanInput) {
    if (this.fees) {
      return this.fees.createFeePlan(tenantId, actorId, input) as unknown as ReturnType<
        ParentPortalRepository['createFeePlan']
      >;
    }
    const code =
      input.code?.trim() ||
      input.name
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '_')
        .replace(/^_|_$/g, '')
        .slice(0, 32) ||
      'PLAN';

    return this.repository.createFeePlan({
      id: uuidv4(),
      tenantId,
      code,
      name: input.name,
      description: input.description ?? '',
      amountCents: input.amountCents,
      currency: input.currency ?? 'INR',
      frequency: input.frequency ?? 'term',
      status: 'active',
      createdBy: actorId,
    });
  }

  async listFeePlans(tenantId: string) {
    if (this.fees) {
      return this.fees.listFeePlans(tenantId) as ReturnType<ParentPortalRepository['listFeePlans']>;
    }
    return this.repository.listFeePlans(tenantId);
  }

  async createInvoice(tenantId: string, actorId: string, input: CreateInvoiceInput) {
    if (this.fees) {
      return this.fees.createInvoice(tenantId, actorId, input) as unknown as ReturnType<
        ParentPortalRepository['createInvoice']
      >;
    }
    let title = input.title;
    let description = input.description ?? '';
    let amountCents = input.amountCents;
    let currency = input.currency ?? 'INR';
    let planId: string | null = input.planId ?? null;

    if (input.planId) {
      const plan = await this.repository.findFeePlanById(input.planId, tenantId);
      if (!plan || plan.status !== 'active') {
        throw new NotFoundError(`Fee plan with id '${input.planId}' not found`);
      }
      planId = plan.id;
      title = input.title ?? plan.name;
      description = input.description ?? plan.description;
      amountCents = input.amountCents ?? plan.amountCents;
      currency = input.currency ?? plan.currency;
    }

    if (title == null || title.trim() === '') {
      throw new BusinessRuleError('Invoice title is required');
    }
    if (amountCents == null || !Number.isInteger(amountCents) || amountCents < 0) {
      throw new BusinessRuleError('Invoice amountCents must be a non-negative integer');
    }

    // PRC-M317: a syntactically valid pattern can still be a semantically invalid
    // calendar date (e.g. 2026-13-40T...). Reject it as a 422 instead of letting
    // an Invalid Date reach the repository.
    let dueAt: Date | null = null;
    if (input.dueAt) {
      const parsed = new Date(input.dueAt);
      if (Number.isNaN(parsed.getTime())) {
        throw new BusinessRuleError('Invoice dueAt is not a valid date-time');
      }
      dueAt = parsed;
    }

    return this.repository.createInvoice({
      id: uuidv4(),
      tenantId,
      studentId: input.studentId,
      planId,
      title,
      description,
      amountCents,
      currency,
      status: 'open',
      dueAt,
      createdBy: actorId,
    });
  }

  /** PRC-L211: optional server-side narrowing to one fee-visible child. */
  async listInvoicesForParent(tenantId: string, parentUserId: string, studentId?: string) {
    const studentIds = narrowToChild(
      await this.getFeeVisibleStudentIds(tenantId, parentUserId),
      studentId,
    );
    if (this.fees) {
      return this.fees.listInvoicesForStudentIds(tenantId, studentIds) as ReturnType<
        ParentPortalRepository['listInvoicesForStudentIds']
      >;
    }
    return this.repository.listInvoicesForStudentIds(tenantId, studentIds);
  }

  async listInvoicesForStaff(tenantId: string) {
    if (this.fees) {
      return this.fees.listInvoices(tenantId) as ReturnType<
        ParentPortalRepository['listInvoicesForTenant']
      >;
    }
    return this.repository.listInvoicesForTenant(tenantId);
  }

  async voidInvoice(
    tenantId: string,
    invoiceId: string,
    options: {
      actorId?: string | null;
      reason?: string | null;
      // PRC-M533: same-transaction audit actor for both branches (fees ledger and fallback).
      auditActor?: ParentPortalAuditActor;
    } = {},
  ) {
    if (this.fees) {
      // PRC-H058: the shared fees ledger locks the invoice and posts the reversal
      // journal in the same transaction as the status change, attributed to the actor.
      // PRC-M533: the audit row is appended on that invoice-lock transaction too.
      const auditActor = options.auditActor;
      return this.fees.voidInvoice(tenantId, invoiceId, {
        actorId: options.actorId ?? null,
        reason: options.reason ?? null,
        ...(auditActor
          ? {
              audit: async (tx, event) => {
                const client = tx.transactionClient?.() ?? null;
                if (!client) return;
                await appendAuditEntryOnClient(
                  client,
                  toCreateAuditLogInput({
                    tenantId,
                    ...defaultParentPortalAuditSink(auditActor, {
                      kind: 'invoice_void',
                      entityId: event.entityId,
                      beforeStatus: event.beforeStatus,
                      afterStatus: event.afterStatus,
                      details: { reason: options.reason ?? null, ledger: 'fees' },
                    }),
                  }),
                );
              },
            }
          : {}),
      }) as unknown as NonNullable<Awaited<ReturnType<ParentPortalRepository['updateInvoice']>>>;
    }
    // PRC-H058: the legacy repository path has no ledger, lock or reversal journal;
    // voiding money there would desync AR. Fail closed outside dev/test.
    if (process.env.NODE_ENV === 'production') {
      throw new BusinessRuleError(
        'Invoice void requires the fees ledger; the parent-portal fallback store cannot reverse journals',
      );
    }
    const invoice = await this.repository.findInvoiceById(invoiceId, tenantId);
    if (!invoice) {
      throw new NotFoundError(`Invoice with id '${invoiceId}' not found`);
    }
    if (invoice.status === 'paid') {
      throw new BusinessRuleError('Cannot void a paid invoice');
    }
    if (invoice.status === 'void') {
      return invoice;
    }
    const beforeStatus = invoice.status;
    const auditActor = options.auditActor;
    const updated = await this.repository.updateInvoice(
      invoiceId,
      tenantId,
      { status: 'void' },
      // PRC-M533: same-transaction audit for the non-fees-ledger invoice void fallback.
      auditActor
        ? (voided: FeeInvoiceEntity) =>
            defaultParentPortalAuditSink(auditActor, {
              kind: 'invoice_void',
              entityId: voided.id,
              beforeStatus,
              afterStatus: voided.status,
              details: { reason: options.reason ?? null },
            })
        : undefined,
    );
    return updated!;
  }

  async listPaymentsForStaff(tenantId: string) {
    if (this.fees) {
      return this.fees.listPayments(tenantId) as ReturnType<
        ParentPortalRepository['listPaymentsForTenant']
      >;
    }
    return this.repository.listPaymentsForTenant(tenantId);
  }

  async listReceiptsForStaff(tenantId: string) {
    if (this.fees) {
      return this.fees.listReceipts(tenantId) as ReturnType<
        ParentPortalRepository['listReceiptsForTenant']
      >;
    }
    return this.repository.listReceiptsForTenant(tenantId);
  }

  async listReceiptsForParent(tenantId: string, parentUserId: string) {
    const invoices = await this.listInvoicesForParent(tenantId, parentUserId);
    if (this.fees) {
      return this.fees.listReceiptsForInvoiceIds(
        tenantId,
        invoices.map((invoice) => invoice.id),
      ) as ReturnType<ParentPortalRepository['listReceiptsForInvoiceIds']>;
    }
    return this.repository.listReceiptsForInvoiceIds(
      tenantId,
      invoices.map((invoice) => invoice.id),
    );
  }

  async getReceipt(tenantId: string, receiptId: string) {
    if (this.fees) {
      return this.fees.getReceipt(tenantId, receiptId) as unknown as NonNullable<
        Awaited<ReturnType<ParentPortalRepository['findReceiptById']>>
      >;
    }
    const receipt = await this.repository.findReceiptById(receiptId, tenantId);
    if (!receipt) {
      throw new NotFoundError(`Receipt with id '${receiptId}' not found`);
    }
    return receipt;
  }

  /**
   * PRC-C008: fetch a receipt for a guardian/student, enforcing ownership. The receipt's
   * invoice must belong to a fee-visible linked student. Returns NotFound (404) — not a 403 —
   * for a foreign or missing receipt so a guardian cannot probe which receipt ids exist.
   */
  async getReceiptForParent(tenantId: string, parentUserId: string, receiptId: string) {
    const receipt = await this.getReceipt(tenantId, receiptId);
    const invoiceId = (receipt as { invoiceId?: string }).invoiceId;
    const visibleStudentIds = new Set(await this.getFeeVisibleStudentIds(tenantId, parentUserId));
    let ownerStudentId: string | undefined;
    if (invoiceId) {
      if (this.fees) {
        const invoice = await this.fees.getInvoice(tenantId, invoiceId);
        ownerStudentId = invoice.studentId;
      } else {
        const invoice = await this.repository.findInvoiceById(invoiceId, tenantId);
        ownerStudentId = invoice?.studentId;
      }
    }
    if (!ownerStudentId || !visibleStudentIds.has(ownerStudentId)) {
      throw new NotFoundError(`Receipt with id '${receiptId}' not found`);
    }
    return receipt;
  }

  /**
   * PR A T1.6: open an online (PSP) payment order for a linked child's invoice. Same
   * guardian authority as {@link payInvoice} (linked + canViewFees; unlinked -> 404).
   * Requires the shared fees ledger with online order support, else 409.
   */
  async startOnlinePayment(
    tenantId: string,
    parentUserId: string,
    invoiceId: string,
  ): Promise<OnlinePaymentOrderView> {
    const fees = this.fees;
    if (!fees?.createOnlinePaymentOrder) throw new OnlinePaymentUnavailableError();
    const invoice = await fees.getInvoice(tenantId, invoiceId);
    await this.assertParentAuthority(tenantId, parentUserId, invoice.studentId, 'canViewFees');
    return fees.createOnlinePaymentOrder(tenantId, parentUserId, invoiceId);
  }

  async payInvoice(
    tenantId: string,
    parentUserId: string,
    invoiceId: string,
    input: PayInvoiceInput = {},
    // PRC-M533: same-transaction audit actor for the fees-ledger settlement.
    auditActor?: ParentPortalAuditActor,
  ) {
    if (this.fees) {
      const invoice = await this.fees.getInvoice(tenantId, invoiceId);
      await this.assertParentAuthority(tenantId, parentUserId, invoice.studentId, 'canViewFees');
      const payment = {
        invoiceId,
        payerUserId: parentUserId,
        method: input.method,
        // PRC-C001: settle at most once per (tenant, invoice, payer) even if the parent
        // double-submits; FeesService verifies the charge via the payment adapter.
        idempotencyKey: `pp-pay:${invoiceId}:${parentUserId}`,
      };
      const settle = auditActor
        ? this.fees.recordPayment(tenantId, parentUserId, payment, {
            // PRC-M533: appended on the settlement transaction before COMMIT.
            appendAuditInTxn: async (client, settled) => {
              await appendAuditEntryOnClient(
                client,
                toCreateAuditLogInput({
                  tenantId,
                  ...defaultParentPortalAuditSink(auditActor, {
                    kind: 'payment_record',
                    entityId: settled.payment.id,
                    afterStatus: settled.invoice.status,
                    details: {
                      invoiceId: settled.payment.invoiceId,
                      amountCents: settled.payment.amountCents,
                      method: settled.payment.method,
                      ledger: 'fees',
                    },
                  }),
                }),
              );
            },
          })
        : this.fees.recordPayment(tenantId, parentUserId, payment);
      return settle as unknown as Promise<{
        invoice: NonNullable<Awaited<ReturnType<ParentPortalRepository['findInvoiceById']>>>;
        payment: Awaited<ReturnType<ParentPortalRepository['createPayment']>>;
        receipt: Awaited<ReturnType<ParentPortalRepository['createReceipt']>>;
      }>;
    }
    const invoice = await this.repository.findInvoiceById(invoiceId, tenantId);
    if (!invoice) {
      throw new NotFoundError(`Invoice with id '${invoiceId}' not found`);
    }

    await this.assertParentAuthority(tenantId, parentUserId, invoice.studentId, 'canViewFees');

    // PRC-M532: the in-package sandbox settle path is removed. Without the shared fees
    // ledger there is no payment adapter, no charge verification and no journal, so this
    // service can never mark an invoice paid on its own — in any environment. Payments
    // settle only through FeesService.recordPayment (the gateway always injects it).
    throw new BusinessRuleError(
      'Invoice payment requires the fees ledger; the parent-portal store cannot settle payments',
    );
  }

  /**
   * PRC-H075: the store binds only on an explicit identity link and throws `ConflictError`
   * (409) when the link is ambiguous. There is deliberately no fallback here — not email,
   * not contacts, and not "treat the sub as a students.id" when the store found nothing.
   */
  async resolveStudentSelfId(tenantId: string, actor: StudentActor): Promise<string> {
    // `routes.getActorId` yields 'anonymous' for a principal without an id; never look that up.
    if (!actor.userId || actor.userId === 'anonymous') {
      throw new NotFoundError('Student record not found for this account');
    }
    const mapped = await this.academicStore.resolveStudentId(tenantId, actor.userId);
    if (mapped) return mapped;
    throw new NotFoundError('Student record not found for this account');
  }

  async getChildAttendance(tenantId: string, parentUserId: string, studentId: string) {
    await this.assertParentLinkedToStudent(tenantId, parentUserId, studentId);
    return this.academicStore.getAttendance(tenantId, studentId);
  }

  async getChildGrades(tenantId: string, parentUserId: string, studentId: string) {
    await this.assertParentLinkedToStudent(tenantId, parentUserId, studentId);
    return this.academicStore.getGrades(tenantId, studentId);
  }

  async getChildTimetable(tenantId: string, parentUserId: string, studentId: string) {
    await this.assertParentLinkedToStudent(tenantId, parentUserId, studentId);
    return this.academicStore.getTimetable(tenantId, studentId);
  }

  async getChildHomework(tenantId: string, parentUserId: string, studentId: string) {
    await this.assertParentLinkedToStudent(tenantId, parentUserId, studentId);
    return this.academicStore.getHomework(tenantId, studentId);
  }

  async getChildLms(tenantId: string, parentUserId: string, studentId: string) {
    await this.assertParentLinkedToStudent(tenantId, parentUserId, studentId);
    return this.academicStore.getLms(tenantId, studentId);
  }

  async getChildReportCards(tenantId: string, parentUserId: string, studentId: string) {
    await this.assertParentLinkedToStudent(tenantId, parentUserId, studentId);
    return this.academicStore.getReportCards(tenantId, studentId);
  }

  async getChildPalPlan(tenantId: string, parentUserId: string, studentId: string) {
    await this.assertParentLinkedToStudent(tenantId, parentUserId, studentId);
    return this.academicStore.getPalPlan(tenantId, studentId);
  }

  async getChildCalendar(tenantId: string, parentUserId: string, studentId: string) {
    await this.assertParentLinkedToStudent(tenantId, parentUserId, studentId);
    return this.academicStore.getCalendar(tenantId, studentId);
  }

  async getChildNotices(tenantId: string, parentUserId: string, studentId: string) {
    await this.assertParentLinkedToStudent(tenantId, parentUserId, studentId);
    return this.academicStore.getNotices(tenantId, studentId, parentUserId);
  }

  async getSelfAttendance(tenantId: string, actor: StudentActor) {
    const studentId = await this.resolveStudentSelfId(tenantId, actor);
    return this.academicStore.getAttendance(tenantId, studentId);
  }

  async getSelfGrades(tenantId: string, actor: StudentActor) {
    const studentId = await this.resolveStudentSelfId(tenantId, actor);
    return this.academicStore.getGrades(tenantId, studentId);
  }

  async getSelfTimetable(tenantId: string, actor: StudentActor) {
    const studentId = await this.resolveStudentSelfId(tenantId, actor);
    return this.academicStore.getTimetable(tenantId, studentId);
  }

  async getSelfHomework(tenantId: string, actor: StudentActor) {
    const studentId = await this.resolveStudentSelfId(tenantId, actor);
    return this.academicStore.getHomework(tenantId, studentId);
  }

  async getSelfLms(tenantId: string, actor: StudentActor) {
    const studentId = await this.resolveStudentSelfId(tenantId, actor);
    return this.academicStore.getLms(tenantId, studentId);
  }

  async getSelfReportCards(tenantId: string, actor: StudentActor) {
    const studentId = await this.resolveStudentSelfId(tenantId, actor);
    return this.academicStore.getReportCards(tenantId, studentId);
  }

  async getSelfCalendar(tenantId: string, actor: StudentActor) {
    const studentId = await this.resolveStudentSelfId(tenantId, actor);
    return this.academicStore.getCalendar(tenantId, studentId);
  }

  async getSelfNotices(tenantId: string, actor: StudentActor) {
    const studentId = await this.resolveStudentSelfId(tenantId, actor);
    return this.academicStore.getNotices(tenantId, studentId, actor.userId);
  }

  async getSelfPalPlan(tenantId: string, actor: StudentActor) {
    const studentId = await this.resolveStudentSelfId(tenantId, actor);
    return this.academicStore.getPalPlan(tenantId, studentId);
  }
}

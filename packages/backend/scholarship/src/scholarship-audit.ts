/**
 * PRC-M013 (owner decision 2026-11-21, topic 5 extended to scholarship): same-transaction
 * audit for scholarship mutations, using the pattern of the staff/student audit in #709 and the
 * parent-portal `auditFactory` contract (PRC-M533).
 *
 * The service builds a {@link ScholarshipAuditFactory} from the verified caller; the Postgres
 * repository calls it inside the mutation's own `withPgTenant` transaction and appends the
 * keyed audit row on that client, so a failed append rolls the mutation back. Rows carry ids,
 * statuses, amounts and dates only (never personal statements, financial info, documents or
 * payment references). The in-memory repository has no transaction and ignores the factory.
 */
import {
  appendAuditEntryOnClient,
  toCreateAuditLogInput,
  type MutationAuditTxnInput,
} from '@proctira/backend-audit';
import type { PgQueryable } from '@proctira/database';
import type { FastifyRequest } from 'fastify';

import type {
  ComplianceRecordEntity,
  DisbursementEntity,
  ScholarshipApplicationEntity,
  ScholarshipProgramEntity,
} from './scholarship-repository.js';

/** Verified caller (JWT `sub`) and client IP of a scholarship mutation. */
export interface ScholarshipAuditActor {
  userId: string;
  userName: string;
  ipAddress: string;
}

/** Builds the audit row from the row after (and, for updates, before) the write. */
export type ScholarshipAuditFactory<T> = (
  after: T,
  before: T | null,
) => Omit<MutationAuditTxnInput, 'tenantId'>;

/** The verified actor of a request, or undefined when it carries no `sub`. */
export function scholarshipAuditActor(request: FastifyRequest): ScholarshipAuditActor | undefined {
  const user = (
    request as FastifyRequest & {
      user?: { sub?: string; userId?: string; displayName?: string; email?: string };
    }
  ).user;
  const userId = user?.sub ?? user?.userId;
  if (!userId) return undefined;
  return {
    userId,
    userName: user?.displayName ?? user?.email ?? userId,
    ipAddress: request.ip || '0.0.0.0',
  };
}

export const auditProgram = (row: ScholarshipProgramEntity): Record<string, unknown> => ({
  name: row.name,
  code: row.code ?? null,
  status: row.status,
  totalSlots: row.totalSlots,
  usedSlots: row.usedSlots,
  amountPerRecipientCents: row.amountPerRecipientCents,
  currency: row.currency,
  applicationStartDate: row.applicationStartDate,
  applicationEndDate: row.applicationEndDate,
});

export const auditApplication = (row: ScholarshipApplicationEntity): Record<string, unknown> => ({
  programId: row.programId,
  applicantId: row.applicantId,
  status: row.status,
  reviewerId: row.reviewerId ?? null,
  workflowInstanceId: row.workflowInstanceId,
});

export const auditDisbursement = (row: DisbursementEntity): Record<string, unknown> => ({
  applicationId: row.applicationId,
  amountCents: row.amountCents,
  paymentStatus: row.paymentStatus,
  scheduledDate: row.scheduledDate,
  paidDate: row.paidDate,
});

export const auditCompliance = (row: ComplianceRecordEntity): Record<string, unknown> => ({
  applicationId: row.applicationId,
  complianceType: row.complianceType,
  status: row.status,
  evaluationDate: row.evaluationDate,
  evaluatorId: row.evaluatorId,
});

/**
 * A factory for one scholarship mutation, or undefined without an actor (non-HTTP callers
 * append no row, as for the parent-portal mutations). `before` overrides the before-values
 * when the repository cannot read the prior row itself (delete).
 */
export function scholarshipAuditFactory<T extends { id: string }>(
  actor: ScholarshipAuditActor | undefined,
  spec: {
    action: string;
    entityType: string;
    operation: 'CREATE' | 'UPDATE' | 'DELETE';
    project: (row: T) => Record<string, unknown>;
    before?: Record<string, unknown> | null;
  },
): ScholarshipAuditFactory<T> | undefined {
  if (!actor) return undefined;
  return (after, before) => ({
    entityType: spec.entityType,
    entityId: after.id,
    operation: spec.operation,
    userId: actor.userId,
    userName: actor.userName,
    ipAddress: actor.ipAddress,
    beforeValues: spec.before !== undefined ? spec.before : before ? spec.project(before) : null,
    afterValues: spec.operation === 'DELETE' ? null : spec.project(after),
    metadata: { regulated: `scholarship.${spec.action}`, atomic: true },
  });
}

/** Appends the audit row on the mutation's own transaction client (no-op without a factory). */
export async function appendScholarshipAudit<T>(
  client: PgQueryable,
  tenantId: string,
  factory: ScholarshipAuditFactory<T> | undefined,
  after: T,
  before: T | null,
): Promise<void> {
  if (!factory) return;
  await appendAuditEntryOnClient(
    client,
    toCreateAuditLogInput({ tenantId, ...factory(after, before) }),
  );
}

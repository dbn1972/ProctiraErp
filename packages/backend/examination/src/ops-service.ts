/**
 * G-908 examination ops: invigilator allocation (clash check), persisted
 * seating, double marks entry with variance, re-evaluation workflow.
 */
import { randomUUID } from 'node:crypto';

import {
  AppError,
  BusinessRuleError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from '@proctira/common';
import type { FieldError } from '@proctira/common';

import type { AllocationConflict } from './clash.js';
import type { DocumentRepository } from './document-repository.js';
import type { ExaminationRepository } from './examination-repository.js';
import type {
  AllocateInvigilatorInput,
  AssignReevaluationInput,
  CompleteReevaluationInput,
  CreateExamSessionInput,
  CreateReevaluationInput,
  GenerateSeatingInput,
  RecordDoubleEntryInput,
  RejectReevaluationInput,
  ResolveMarksInput,
} from './ops-schemas.js';
import type {
  ExamInvigilatorRecord,
  ExamMarksEntryRecord,
  ExamOpsAuditRecord,
  ExamOpsStore,
  ExamReevaluationRecord,
  ExamSeatingRecord,
  ExamSessionRecord,
} from './ops-store.js';
import type { ResultRepository } from './result-repository.js';
import { UNKNOWN_AREA_ID } from './result-repository.js';
import { generateSeatingPlan } from './seating-generator.js';

export const DEFAULT_VARIANCE_TOLERANCE = 2;

/**
 * Roles that may resolve a double-entry marks variance, after
 * {@link normalizeRoleName}. PRC-M237: every entry is a realm / DEFAULT_ROLES
 * role (`super_admin` is `super-admin` respelt, `super_administrator` and
 * `administrator` are the DEFAULT_ROLES display names). `moderator` was
 * dropped: no realm role, and the ops route gate (`ops.moderate`) never let it
 * through, so moderation is held by examinations_officer and the admins.
 */
export const MODERATOR_ROLE_IDS: ReadonlySet<string> = new Set([
  'super_admin',
  'super_administrator',
  'administrator',
  'admin',
  'principal',
  'examinations_officer',
]);

export function normalizeRoleName(role: string): string {
  return role
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

export function isModeratorRole(roles: string[]): boolean {
  return roles.some((role) => MODERATOR_ROLE_IDS.has(normalizeRoleName(role)));
}

export interface ExamOpsActor {
  userId: string;
  roles: string[];
}

export interface ExamOpsServiceDeps {
  store: ExamOpsStore;
  examinations: ExaminationRepository;
  documents?: DocumentRepository;
  /**
   * PRC-H057: candidate result store. When set, resolved double-entry marks and
   * completed re-evaluations are written back to candidate subjectResults.
   */
  results?: ResultRepository;
  /**
   * PRC-H057: re-grade and re-publish (academic records appended with a new
   * publishedAt) when marks change after results were already published.
   */
  republish?: (tenantId: string, examinationId: string) => Promise<unknown>;
  /**
   * PRC-H057: regenerate result certificates for candidates whose marks changed
   * after publication. Ids are RESULT-STORE candidate ids (the `candidateId` on
   * publication gradeResults that the document layer filters by), not
   * registration ids. Invoked after the marks unit commits.
   */
  regenerateCertificates?: (
    tenantId: string,
    examinationId: string,
    candidateIds: string[],
  ) => Promise<unknown>;
  varianceTolerance?: number;
  onAudit?: (entry: ExamOpsAuditRecord) => void | Promise<void>;
}

/** PRC-H057: outcome of writing final marks back to candidate results. */
export interface FinalMarksWriteBack {
  writtenBack: boolean;
  previousScore: number | null;
  republished: boolean;
  /** 'requested' | 'failed' | 'skipped' (not published / no generator). */
  certificates: 'requested' | 'failed' | 'skipped';
}

/** Ops-store mutation for a marks unit: applies the change, returns its compensator. */
type OpsMutation = () => Promise<() => Promise<void>>;

export interface AllocateResult {
  ok: true;
  allocation: ExamInvigilatorRecord;
}

export interface AllocateConflictResult {
  ok: false;
  conflicts: AllocationConflict[];
}

export type AllocateOutcome = AllocateResult | AllocateConflictResult;

export interface CreateSessionResult {
  ok: true;
  session: ExamSessionRecord;
}

export interface CreateSessionConflictResult {
  ok: false;
  conflicts: AllocationConflict[];
}

export type CreateSessionOutcome = CreateSessionResult | CreateSessionConflictResult;

export interface MarksPairView {
  candidateId: string;
  subjectId: string;
  entry1: ExamMarksEntryRecord | null;
  entry2: ExamMarksEntryRecord | null;
  varianceFlag: boolean;
  variance: number | null;
  finalMarks: number | null;
  resolved: boolean;
}

/** PRC-M230: reject marks above the subject's maximum score (422). */
function assertMarksWithinSubject(
  exam: { subjects: ReadonlyArray<{ id: string; maxScore: number }> },
  subjectId: string,
  marks: number,
  field: string,
): void {
  const subject = exam.subjects.find((s) => s.id === subjectId);
  if (subject && marks > subject.maxScore) {
    throw new BusinessRuleError(
      `${field} (${marks}) exceeds the subject maximum score (${subject.maxScore})`,
    );
  }
}

export class ExamOpsService {
  private readonly store: ExamOpsStore;
  private readonly examinations: ExaminationRepository;
  private readonly documents?: DocumentRepository;
  private readonly results?: ResultRepository;
  private readonly republish?: ExamOpsServiceDeps['republish'];
  private readonly regenerateCertificates?: ExamOpsServiceDeps['regenerateCertificates'];
  private readonly varianceTolerance: number;
  private readonly onAudit?: ExamOpsServiceDeps['onAudit'];
  private readonly localAudits: ExamOpsAuditRecord[] = [];

  constructor(deps: ExamOpsServiceDeps) {
    this.store = deps.store;
    this.examinations = deps.examinations;
    this.documents = deps.documents;
    this.results = deps.results;
    this.republish = deps.republish;
    this.regenerateCertificates = deps.regenerateCertificates;
    this.varianceTolerance = deps.varianceTolerance ?? DEFAULT_VARIANCE_TOLERANCE;
    this.onAudit = deps.onAudit;
  }

  private async requireExam(tenantId: string, examinationId: string) {
    const exam = await this.examinations.findById(examinationId, tenantId);
    if (!exam) throw new NotFoundError(`Examination with id '${examinationId}' not found`);
    return exam;
  }

  private async audit(
    tenantId: string,
    examinationId: string,
    action: string,
    entityType: string,
    entityId: string,
    actorId: string | null,
    details: Record<string, unknown>,
  ): Promise<void> {
    const entry: ExamOpsAuditRecord = {
      id: randomUUID(),
      tenantId,
      examinationId,
      action,
      entityType,
      entityId,
      actorId,
      at: new Date(),
      details,
    };
    this.localAudits.push(entry);
    await this.store.appendAudit(entry);
    await this.onAudit?.(entry);
  }

  /** PRC-H057: record a compensated (rolled-back) marks unit; never masks the original error. */
  private async auditFailure(
    tenantId: string,
    examinationId: string,
    action: string,
    entityType: string,
    entityId: string,
    actorId: string | null,
    details: Record<string, unknown>,
    error: unknown,
  ): Promise<void> {
    await this.audit(tenantId, examinationId, `${action}.failed`, entityType, entityId, actorId, {
      ...details,
      rolledBack: true,
      error: error instanceof Error ? error.message : String(error),
    }).catch(() => undefined);
  }

  async listAudits(tenantId: string, examinationId: string): Promise<ExamOpsAuditRecord[]> {
    const stored = await this.store.listAudits(tenantId, examinationId);
    const local = this.localAudits.filter(
      (row) => row.tenantId === tenantId && row.examinationId === examinationId,
    );
    const byId = new Map<string, ExamOpsAuditRecord>();
    for (const row of [...stored, ...local]) byId.set(row.id, row);
    return [...byId.values()].sort((a, b) => a.at.getTime() - b.at.getTime());
  }

  async listSessions(tenantId: string, examinationId: string): Promise<ExamSessionRecord[]> {
    await this.requireExam(tenantId, examinationId);
    return this.store.listSessions(tenantId, examinationId);
  }

  async createSession(
    tenantId: string,
    examinationId: string,
    input: CreateExamSessionInput,
    actor: ExamOpsActor,
  ): Promise<CreateSessionOutcome> {
    const exam = await this.requireExam(tenantId, examinationId);
    if (!exam.subjects.some((s) => s.id === input.subjectId)) {
      throw new ValidationError('Subject is not part of this examination', [
        {
          field: 'subjectId',
          rule: 'exists',
          message: `Subject '${input.subjectId}' is not part of this examination`,
        },
      ]);
    }
    if (input.endTime <= input.startTime) {
      throw new ValidationError('End time must be after start time', [
        { field: 'endTime', rule: 'range', message: 'End time must be after start time' },
      ]);
    }
    const now = new Date();
    const session: ExamSessionRecord = {
      id: randomUUID(),
      tenantId,
      examinationId,
      subjectId: input.subjectId,
      date: input.date,
      startTime: input.startTime,
      endTime: input.endTime,
      roomId: input.roomId.trim(),
      centerId: input.centerId ?? null,
      createdAt: now,
      updatedAt: now,
    };
    const outcome = await this.store.createSessionGuarded(session);
    if (!outcome.ok) return outcome;

    await this.audit(
      tenantId,
      examinationId,
      'session.create',
      'exam_session',
      outcome.session.id,
      actor.userId,
      {
        roomId: outcome.session.roomId,
        date: outcome.session.date,
      },
    );
    return { ok: true, session: outcome.session };
  }

  async deleteSession(tenantId: string, examinationId: string, sessionId: string): Promise<void> {
    await this.requireExam(tenantId, examinationId);
    const existing = await this.store.findSession(tenantId, sessionId);
    if (!existing || existing.examinationId !== examinationId) {
      throw new NotFoundError(`Exam session '${sessionId}' not found`);
    }
    await this.store.deleteSession(tenantId, sessionId);
  }

  async listInvigilators(
    tenantId: string,
    examinationId: string,
    sessionId: string,
  ): Promise<ExamInvigilatorRecord[]> {
    await this.requireExam(tenantId, examinationId);
    const session = await this.store.findSession(tenantId, sessionId);
    if (!session || session.examinationId !== examinationId) {
      throw new NotFoundError(`Exam session '${sessionId}' not found`);
    }
    return this.store.listInvigilators(tenantId, sessionId);
  }

  /** PRC-L236: every invigilator allocation of an examination in one read (no per-session N+1). */
  async listExaminationInvigilators(
    tenantId: string,
    examinationId: string,
  ): Promise<ExamInvigilatorRecord[]> {
    await this.requireExam(tenantId, examinationId);
    return this.store.listInvigilatorsForExamination(tenantId, examinationId);
  }

  async allocateInvigilator(
    tenantId: string,
    examinationId: string,
    sessionId: string,
    input: AllocateInvigilatorInput,
    actor: ExamOpsActor,
  ): Promise<AllocateOutcome> {
    await this.requireExam(tenantId, examinationId);
    const session = await this.store.findSession(tenantId, sessionId);
    if (!session || session.examinationId !== examinationId) {
      throw new NotFoundError(`Exam session '${sessionId}' not found`);
    }

    const outcome = await this.store.createInvigilatorGuarded(
      {
        id: randomUUID(),
        tenantId,
        sessionId,
        staffId: input.staffId,
        allocatedAt: new Date(),
        allocatedBy: actor.userId || null,
      },
      session,
    );
    if (!outcome.ok) return outcome;

    await this.audit(
      tenantId,
      examinationId,
      'invigilator.allocate',
      'exam_invigilator',
      outcome.allocation.id,
      actor.userId,
      { staffId: input.staffId, sessionId },
    );
    return { ok: true, allocation: outcome.allocation };
  }

  async removeInvigilator(
    tenantId: string,
    examinationId: string,
    sessionId: string,
    allocationId: string,
  ): Promise<void> {
    await this.requireExam(tenantId, examinationId);
    const row = await this.store.findInvigilator(tenantId, allocationId);
    if (!row || row.sessionId !== sessionId) {
      throw new NotFoundError(`Invigilator allocation '${allocationId}' not found`);
    }
    await this.store.deleteInvigilator(tenantId, allocationId);
  }

  async listSeating(tenantId: string, examinationId: string): Promise<ExamSeatingRecord[]> {
    await this.requireExam(tenantId, examinationId);
    return this.store.listSeating(tenantId, examinationId);
  }

  async generateSeating(
    tenantId: string,
    examinationId: string,
    input: GenerateSeatingInput,
    actor: ExamOpsActor,
  ): Promise<ExamSeatingRecord[]> {
    const exam = await this.requireExam(tenantId, examinationId);
    const sessionId = input.sessionId ?? null;
    let sessionSubjectId: string | null = null;
    if (sessionId) {
      const session = await this.store.findSession(tenantId, sessionId);
      if (!session || session.examinationId !== examinationId) {
        throw new NotFoundError(`Exam session '${sessionId}' not found`);
      }
      sessionSubjectId = session.subjectId;
    }

    // PRC-M238: once admit cards are issued, seat numbers are printed on them;
    // regenerating requires an explicit, audited `force`.
    const admitCardsIssued = this.documents
      ? (await this.documents.listJobs(examinationId, tenantId)).some(
          (j) => j.documentType === 'admit_card' && j.status === 'completed',
        )
      : false;
    if (admitCardsIssued && !input.force) {
      throw new ConflictError(
        'Admit cards have already been generated for this examination; pass force=true to regenerate seating',
      );
    }

    const allRegistrations = await this.examinations.listCandidateRegistrations(
      examinationId,
      tenantId,
    );
    // PRC-M238: a session-scoped run seats only candidates sitting that session.
    const registrations = sessionSubjectId
      ? allRegistrations.filter((r) => r.subjectIds.includes(sessionSubjectId))
      : allRegistrations;
    const docs = this.documents
      ? await this.documents.getDocumentCandidates(examinationId, tenantId)
      : [];
    const docById = new Map(docs.map((d) => [d.id, d] as const));
    const centerName = new Map(exam.centers.map((c) => [c.id, c.name] as const));
    const subjectName = new Map(exam.subjects.map((s) => [s.id, s.name] as const));

    const candidates = registrations.map((reg) => {
      const doc = docById.get(reg.id);
      return {
        candidateId: reg.id,
        studentId: reg.studentId,
        studentName: doc?.studentName ?? reg.studentId,
        rollNumber: doc?.rollNumber ?? reg.id,
        centerId: reg.centerId,
        centerName: doc?.centerName ?? centerName.get(reg.centerId) ?? reg.centerId,
        subjectNames: doc?.subjectNames ?? reg.subjectIds.map((id) => subjectName.get(id) ?? id),
      };
    });

    const generated = generateSeatingPlan(candidates, input.seatsPerRoom);
    const now = new Date();
    const seats: ExamSeatingRecord[] = generated.map((seat) => ({
      id: randomUUID(),
      tenantId,
      examinationId,
      sessionId,
      candidateId: seat.candidateId,
      studentId: seat.studentId,
      studentName: seat.studentName,
      rollNumber: seat.rollNumber,
      centerId: seat.centerId,
      centerName: seat.centerName,
      roomNumber: seat.roomNumber,
      seatNumber: seat.seatNumber,
      subjectNames: seat.subjectNames,
      generatedAt: now,
    }));

    const saved = await this.store.replaceSeatingGuarded(tenantId, examinationId, seats, sessionId);
    await this.audit(
      tenantId,
      examinationId,
      'seating.generate',
      'exam_seating',
      examinationId,
      actor.userId,
      {
        count: saved.length,
        sessionId,
        forcedAfterAdmitCards: admitCardsIssued && input.force === true,
      },
    );
    return saved;
  }

  /** PRC-H057: count double-entry pairs flagged for variance and not yet resolved. */
  async countUnresolvedVariances(tenantId: string, examinationId: string): Promise<number> {
    const pairs = await this.listMarksPairs(tenantId, examinationId);
    return pairs.filter((p) => p.varianceFlag && !p.resolved).length;
  }

  /**
   * PRC-H057: one marks unit of work — ops-store update, candidate subjectResults
   * write-back and (when already published) re-grade/re-publish succeed together
   * or are all compensated. The ops store (pg) and result store (Prisma) are
   * separate connections, so atomicity is enforced by ordered compensation:
   * a failure in write-back or republish restores the candidate row, restores the
   * ops-store row, and re-publishes the restored marks. Certificates are
   * regenerated only after the unit commits.
   *
   * `opsOrder: 'after'` runs the ops mutation last (after write-back and
   * republish) so a terminal ops state (re-evaluation `completed`) is only
   * written once the marks landed; if write-back and its compensation both
   * fail, the ops row is untouched and the operation stays retryable.
   */
  private async applyFinalMarksUnit(
    tenantId: string,
    examinationId: string,
    registrationId: string,
    subjectId: string,
    marks: number,
    opsMutation: OpsMutation,
    opsOrder: 'before' | 'after' = 'before',
  ): Promise<FinalMarksWriteBack> {
    if (!this.results) {
      await opsMutation();
      return {
        writtenBack: false,
        previousScore: null,
        republished: false,
        certificates: 'skipped',
      };
    }
    const results = this.results;
    // Resolve everything the audit and the compensation need BEFORE any write.
    const registrations = await this.examinations.listCandidateRegistrations(
      examinationId,
      tenantId,
    );
    const registration = registrations.find((r) => r.id === registrationId);
    if (!registration) {
      throw new NotFoundError(`Candidate '${registrationId}' is not registered`);
    }
    const candidates = await results.getCandidates(examinationId, tenantId);
    const current = candidates.find((c) => c.studentId === registration.studentId) ?? null;
    const snapshot = current ? structuredClone(current) : null;
    const previous = current?.subjectResults.find((r) => r.subjectId === subjectId);
    const published = (await results.getPublicationResult(examinationId, tenantId)) !== null;
    // Result-store candidate id: publication gradeResults (and so certificate
    // generation) are keyed by this id, not by the registration id.
    const candidateId = current?.id ?? randomUUID();
    const subjectResults = (current?.subjectResults ?? []).filter((r) => r.subjectId !== subjectId);
    subjectResults.push({ candidateId, subjectId, score: marks, isComplete: true });

    // Restore the result store to its before-state. When the unit created the
    // candidate row (no snapshot), delete it rather than leaving a placeholder.
    const restoreCandidate = (): Promise<void> =>
      snapshot
        ? results.upsertCandidates(tenantId, [snapshot])
        : results.deleteCandidates(tenantId, examinationId, [registration.studentId]);

    let compensateOps: (() => Promise<void>) | null =
      opsOrder === 'before' ? await opsMutation() : null;
    let candidateWritten = false;
    let republishAttempted = false;
    try {
      await results.upsertCandidates(tenantId, [
        {
          id: candidateId,
          examinationId,
          studentId: registration.studentId,
          centerId: current?.centerId ?? registration.centerId,
          // PRC-M240: never invent a gender; 'unknown' is its own analysis bucket.
          gender: current?.gender ?? 'unknown',
          areaId: current?.areaId ?? UNKNOWN_AREA_ID,
          subjectResults,
        },
      ]);
      candidateWritten = true;
      if (published && this.republish) {
        republishAttempted = true;
        await this.republish(tenantId, examinationId);
      }
      if (opsOrder === 'after') compensateOps = await opsMutation();
    } catch (error: unknown) {
      // Compensate in reverse order; keep the original error.
      if (candidateWritten) {
        await restoreCandidate().catch(() => undefined);
        if (republishAttempted && this.republish) {
          await this.republish(tenantId, examinationId).catch(() => undefined);
        }
      }
      if (compensateOps) await compensateOps().catch(() => undefined);
      throw error;
    }
    let certificates: FinalMarksWriteBack['certificates'] = 'skipped';
    if (published && this.regenerateCertificates) {
      try {
        await this.regenerateCertificates(tenantId, examinationId, [candidateId]);
        certificates = 'requested';
      } catch {
        // Marks + publication are committed; a failed request is surfaced in the audit
        // and can be re-requested from the documents API.
        certificates = 'failed';
      }
    }
    return {
      writtenBack: true,
      previousScore: previous?.score ?? null,
      republished: published && Boolean(this.republish),
      certificates,
    };
  }

  async listMarksPairs(tenantId: string, examinationId: string): Promise<MarksPairView[]> {
    await this.requireExam(tenantId, examinationId);
    const entries = await this.store.listMarksEntries(tenantId, examinationId);
    const grouped = new Map<string, ExamMarksEntryRecord[]>();
    for (const entry of entries) {
      const key = `${entry.candidateId}:${entry.subjectId}`;
      const list = grouped.get(key) ?? [];
      list.push(entry);
      grouped.set(key, list);
    }
    return [...grouped.entries()].map(([, list]) => {
      const entry1 = list.find((e) => e.entryNo === 1) ?? null;
      const entry2 = list.find((e) => e.entryNo === 2) ?? null;
      const variance = entry1 && entry2 ? Math.abs(entry1.marks - entry2.marks) : null;
      const finalMarks = entry1?.finalMarks ?? entry2?.finalMarks ?? null;
      return {
        candidateId: (entry1 ?? entry2)!.candidateId,
        subjectId: (entry1 ?? entry2)!.subjectId,
        entry1,
        entry2,
        varianceFlag: Boolean(entry1?.varianceFlag || entry2?.varianceFlag),
        variance,
        finalMarks,
        resolved: finalMarks !== null,
      };
    });
  }

  async recordDoubleEntry(
    tenantId: string,
    examinationId: string,
    input: RecordDoubleEntryInput,
    actor: ExamOpsActor,
  ): Promise<ExamMarksEntryRecord> {
    const exam = await this.requireExam(tenantId, examinationId);
    if (!exam.subjects.some((s) => s.id === input.subjectId)) {
      throw new ValidationError('Subject is not part of this examination', [
        {
          field: 'subjectId',
          rule: 'exists',
          message: `Subject '${input.subjectId}' is not part of this examination`,
        },
      ]);
    }
    const registration = await this.examinations.listCandidateRegistrations(
      examinationId,
      tenantId,
    );
    if (!registration.some((r) => r.id === input.candidateId)) {
      throw new NotFoundError(`Candidate '${input.candidateId}' is not registered`);
    }
    if (!actor.userId) {
      throw new AppError('Authenticated actor is required', 'UNAUTHORIZED', 401);
    }

    const pair = await this.store.findMarksPair(
      tenantId,
      examinationId,
      input.candidateId,
      input.subjectId,
    );
    const existing = pair.find((e) => e.entryNo === input.entryNo);
    if (existing) {
      throw new ConflictError(`Entry ${input.entryNo} already recorded for this candidate/subject`);
    }
    if (input.entryNo === 2) {
      const first = pair.find((e) => e.entryNo === 1);
      if (!first) {
        throw new BusinessRuleError('First marks entry must be recorded before the second');
      }
      if (first.enteredBy === actor.userId) {
        throw new BusinessRuleError('Second marks entry must be recorded by a different user');
      }
    }

    // PRC-M230: marks are bounded by the subject maximum.
    assertMarksWithinSubject(exam, input.subjectId, input.marks, 'marks');

    const first = pair.find((e) => e.entryNo === 1);
    // PRC-M230: server-side tolerance only — any client-supplied value is ignored.
    const tolerance = this.varianceTolerance;
    let varianceFlag = false;
    if (input.entryNo === 2 && first) {
      varianceFlag = Math.abs(first.marks - input.marks) > tolerance;
    }

    const record = await this.store.createMarksEntry({
      id: randomUUID(),
      tenantId,
      examinationId,
      candidateId: input.candidateId,
      subjectId: input.subjectId,
      entryNo: input.entryNo,
      marks: input.marks,
      enteredBy: actor.userId,
      enteredAt: new Date(),
      varianceFlag,
      finalMarks: null,
      resolvedBy: null,
      resolvedAt: null,
    });

    if (varianceFlag && first) {
      await this.store.updateMarksEntries(tenantId, [first.id, record.id], { varianceFlag: true });
    }

    await this.audit(
      tenantId,
      examinationId,
      'marks.entry',
      'exam_marks_entry',
      record.id,
      actor.userId,
      { entryNo: input.entryNo, varianceFlag, marks: input.marks },
    );
    return { ...record, varianceFlag };
  }

  async resolveMarks(
    tenantId: string,
    examinationId: string,
    input: ResolveMarksInput,
    actor: ExamOpsActor,
  ): Promise<MarksPairView> {
    const exam = await this.requireExam(tenantId, examinationId);
    if (!isModeratorRole(actor.roles)) {
      throw new AppError('Resolving marks variance requires a moderator role', 'FORBIDDEN', 403);
    }
    assertMarksWithinSubject(exam, input.subjectId, input.finalMarks, 'finalMarks');
    const pair = await this.store.findMarksPair(
      tenantId,
      examinationId,
      input.candidateId,
      input.subjectId,
    );
    if (pair.length < 2) {
      throw new BusinessRuleError('Both marks entries are required before resolution');
    }
    let writeBack: FinalMarksWriteBack;
    try {
      writeBack = await this.applyFinalMarksUnit(
        tenantId,
        examinationId,
        input.candidateId,
        input.subjectId,
        input.finalMarks,
        async () => {
          await this.store.updateMarksEntries(
            tenantId,
            pair.map((p) => p.id),
            { finalMarks: input.finalMarks, resolvedBy: actor.userId, resolvedAt: new Date() },
          );
          return async () => {
            for (const entry of pair) {
              await this.store.updateMarksEntries(tenantId, [entry.id], {
                finalMarks: entry.finalMarks,
                resolvedBy: entry.resolvedBy,
                resolvedAt: entry.resolvedAt,
              });
            }
          };
        },
      );
    } catch (error: unknown) {
      await this.auditFailure(
        tenantId,
        examinationId,
        'marks.resolve',
        'exam_marks_entry',
        input.candidateId,
        actor.userId,
        {
          subjectId: input.subjectId,
          finalMarks: input.finalMarks,
        },
        error,
      );
      throw error;
    }
    await this.audit(
      tenantId,
      examinationId,
      'marks.resolve',
      'exam_marks_entry',
      input.candidateId,
      actor.userId,
      {
        subjectId: input.subjectId,
        before: writeBack.previousScore,
        finalMarks: input.finalMarks,
        writtenBack: writeBack.writtenBack,
        republished: writeBack.republished,
        certificates: writeBack.certificates,
      },
    );
    const views = await this.listMarksPairs(tenantId, examinationId);
    const view = views.find(
      (v) => v.candidateId === input.candidateId && v.subjectId === input.subjectId,
    );
    if (!view) throw new NotFoundError('Marks pair not found after resolve');
    return view;
  }

  async listReevaluations(
    tenantId: string,
    examinationId: string,
  ): Promise<ExamReevaluationRecord[]> {
    await this.requireExam(tenantId, examinationId);
    return this.store.listReevaluations(tenantId, examinationId);
  }

  async requestReevaluation(
    tenantId: string,
    examinationId: string,
    input: CreateReevaluationInput,
    actor: ExamOpsActor,
  ): Promise<ExamReevaluationRecord> {
    await this.requireExam(tenantId, examinationId);
    if (!actor.userId) {
      throw new AppError('Authenticated actor is required', 'UNAUTHORIZED', 401);
    }
    const registrations = await this.examinations.listCandidateRegistrations(
      examinationId,
      tenantId,
    );
    if (!registrations.some((r) => r.id === input.candidateId)) {
      throw new NotFoundError(`Candidate '${input.candidateId}' is not registered`);
    }
    const now = new Date();
    const record = await this.store.createReevaluation({
      id: randomUUID(),
      tenantId,
      examinationId,
      candidateId: input.candidateId,
      subjectId: input.subjectId,
      status: 'requested',
      requesterId: actor.userId,
      requesterRole: input.requesterRole ?? 'staff',
      evaluatorId: null,
      originalMarks: input.originalMarks ?? null,
      revisedMarks: null,
      feeRequired: input.feeRequired ?? false,
      feeAmount: input.feeAmount ?? null,
      notes: input.notes?.trim() || null,
      createdAt: now,
      updatedAt: now,
    });
    await this.audit(
      tenantId,
      examinationId,
      'reevaluation.request',
      'exam_reevaluation_request',
      record.id,
      actor.userId,
      { candidateId: input.candidateId, subjectId: input.subjectId },
    );
    return record;
  }

  async assignReevaluation(
    tenantId: string,
    examinationId: string,
    requestId: string,
    input: AssignReevaluationInput,
    actor: ExamOpsActor,
  ): Promise<ExamReevaluationRecord> {
    await this.requireExam(tenantId, examinationId);
    const existing = await this.store.findReevaluation(tenantId, requestId);
    if (!existing || existing.examinationId !== examinationId) {
      throw new NotFoundError(`Re-evaluation request '${requestId}' not found`);
    }
    if (existing.status !== 'requested') {
      throw new BusinessRuleError(`Cannot assign a re-evaluation in '${existing.status}' status`);
    }
    const updated = await this.store.updateReevaluation(tenantId, requestId, {
      status: 'assigned',
      evaluatorId: input.evaluatorId,
    });
    if (!updated) throw new NotFoundError(`Re-evaluation request '${requestId}' not found`);
    await this.audit(
      tenantId,
      examinationId,
      'reevaluation.assign',
      'exam_reevaluation_request',
      requestId,
      actor.userId,
      { evaluatorId: input.evaluatorId },
    );
    return updated;
  }

  async completeReevaluation(
    tenantId: string,
    examinationId: string,
    requestId: string,
    input: CompleteReevaluationInput,
    actor: ExamOpsActor,
  ): Promise<ExamReevaluationRecord> {
    const exam = await this.requireExam(tenantId, examinationId);
    const existing = await this.store.findReevaluation(tenantId, requestId);
    if (!existing || existing.examinationId !== examinationId) {
      throw new NotFoundError(`Re-evaluation request '${requestId}' not found`);
    }
    if (existing.status !== 'assigned') {
      throw new BusinessRuleError(`Cannot complete a re-evaluation in '${existing.status}' status`);
    }
    assertMarksWithinSubject(exam, existing.subjectId, input.revisedMarks, 'revisedMarks');
    // PRC-H057: completion, write-back and republish are one unit; any failure
    // compensates and leaves the request retryable in 'assigned'. Write-back and
    // republish run BEFORE the request is flipped to 'completed' (opsOrder
    // 'after'), so a failed write-back whose compensation also fails can never
    // leave a 'completed' request without its marks.
    const notes = [existing.notes, input.notes?.trim()].filter(Boolean).join('\n') || null;
    let updated: ExamReevaluationRecord | null = null;
    let writeBack: FinalMarksWriteBack;
    try {
      writeBack = await this.applyFinalMarksUnit(
        tenantId,
        examinationId,
        existing.candidateId,
        existing.subjectId,
        input.revisedMarks,
        async () => {
          updated = await this.store.updateReevaluation(tenantId, requestId, {
            status: 'completed',
            revisedMarks: input.revisedMarks,
            notes,
          });
          if (!updated) throw new NotFoundError(`Re-evaluation request '${requestId}' not found`);
          return async () => {
            await this.store.updateReevaluation(tenantId, requestId, {
              status: existing.status,
              revisedMarks: existing.revisedMarks,
              notes: existing.notes,
            });
          };
        },
        'after',
      );
    } catch (error: unknown) {
      await this.auditFailure(
        tenantId,
        examinationId,
        'reevaluation.complete',
        'exam_reevaluation_request',
        requestId,
        actor.userId,
        {
          originalMarks: existing.originalMarks,
          revisedMarks: input.revisedMarks,
        },
        error,
      );
      throw error;
    }
    if (!updated) throw new NotFoundError(`Re-evaluation request '${requestId}' not found`);
    const completed: ExamReevaluationRecord = updated;
    const original = existing.originalMarks ?? 0;
    const delta = input.revisedMarks - original;
    await this.audit(
      tenantId,
      examinationId,
      'reevaluation.complete',
      'exam_reevaluation_request',
      requestId,
      actor.userId,
      {
        originalMarks: existing.originalMarks,
        revisedMarks: input.revisedMarks,
        delta,
        before: writeBack.previousScore,
        writtenBack: writeBack.writtenBack,
        // PRC-H057: report what actually happened instead of a hard-coded `published: true`.
        republished: writeBack.republished,
        certificates: writeBack.certificates,
      },
    );
    return completed;
  }

  async rejectReevaluation(
    tenantId: string,
    examinationId: string,
    requestId: string,
    input: RejectReevaluationInput,
    actor: ExamOpsActor,
  ): Promise<ExamReevaluationRecord> {
    await this.requireExam(tenantId, examinationId);
    const existing = await this.store.findReevaluation(tenantId, requestId);
    if (!existing || existing.examinationId !== examinationId) {
      throw new NotFoundError(`Re-evaluation request '${requestId}' not found`);
    }
    if (existing.status === 'completed') {
      throw new BusinessRuleError('Cannot reject a completed re-evaluation');
    }
    const notes = [existing.notes, input.notes?.trim()].filter(Boolean).join('\n') || null;
    const updated = await this.store.updateReevaluation(tenantId, requestId, {
      status: 'rejected',
      notes,
    });
    if (!updated) throw new NotFoundError(`Re-evaluation request '${requestId}' not found`);
    await this.audit(
      tenantId,
      examinationId,
      'reevaluation.reject',
      'exam_reevaluation_request',
      requestId,
      actor.userId,
      {},
    );
    return updated;
  }
}

export function conflictResponse(conflicts: AllocationConflict[]) {
  const errors: FieldError[] = conflicts.map((c) => ({
    field: c.kind === 'room_overlap' ? 'roomId' : 'staffId',
    rule: c.kind,
    message: c.message,
  }));
  return {
    code: 'CONFLICT',
    message: conflicts[0]?.message ?? 'Allocation conflict',
    statusCode: 409,
    conflicts,
    errors,
  };
}

/**
 * Upload, list, download, delete, and verify scholarship supporting documents.
 */
import {
  AppError,
  BusinessRuleError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from '@proctira/common';
import { createMalwareScannerFromEnv, type MalwareScanner } from '@proctira/storage';
import { v4 as uuidv4 } from 'uuid';

import type { ScholarshipActor } from './document-access.js';
import type { ScholarshipDocumentBlobStore } from './document-blob-store.js';
import {
  assertDocumentBytes,
  DOCUMENT_MAX_BYTES,
  sanitizeFilename,
  type ScholarshipDocumentDownloadAuditEvent,
  sha256Hex,
  signDocumentDownloadToken,
} from './document-bytes.js';
import {
  SCHOLARSHIP_DOCUMENT_ACCESS_ENTITY,
  type ScholarshipApplicationDocument,
  type ScholarshipDocumentAudit,
  type ScholarshipDocumentStore,
} from './document-store.js';
import type { ScholarshipApplicationEntity } from './scholarship-repository.js';
import type { ScholarshipService } from './scholarship-service.js';

export const DOCUMENT_TYPES = [
  'income_certificate',
  'marksheet',
  'caste_certificate',
  'category_certificate',
  'id_proof',
  'transcript',
  'national_id',
  'recommendation_letter',
  'other',
] as const;

/** Application statuses after which supporting documents may not be removed. */
export const DOCUMENT_LOCKED_STATUSES: readonly ScholarshipApplicationEntity['status'][] = [
  'submitted',
  'under_review',
  'approved',
];
const DOCUMENT_TYPE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/** PRC-M215: documents erased per tenant per retention sweep run. */
export const DOCUMENT_PURGE_BATCH = 500;

/** PRC-M355: default cap on documents per application (SCHOLARSHIP_MAX_DOCS_PER_APPLICATION). */
export const DEFAULT_MAX_DOCS_PER_APPLICATION = 20;

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw?.trim());
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/**
 * PRC-M355: per-application storage caps. `maxDocBytes`
 * (SCHOLARSHIP_MAX_DOC_BYTES) can lower the per-document limit below the hard
 * 10 MiB DOCUMENT_MAX_BYTES, never raise it.
 */
export function scholarshipDocumentLimits(env: NodeJS.ProcessEnv = process.env): {
  maxDocsPerApplication: number;
  maxDocBytes: number;
} {
  return {
    maxDocsPerApplication: positiveInt(
      env['SCHOLARSHIP_MAX_DOCS_PER_APPLICATION'],
      DEFAULT_MAX_DOCS_PER_APPLICATION,
    ),
    maxDocBytes: Math.min(
      positiveInt(env['SCHOLARSHIP_MAX_DOC_BYTES'], DOCUMENT_MAX_BYTES),
      DOCUMENT_MAX_BYTES,
    ),
  };
}

export type VirusScanHook = (input: {
  bytes: Buffer;
  mimeType: string;
  fileName: string;
}) => Promise<void>;

/**
 * PRC-M355 (Topic 18 Option A): only bytes the scanner calls `clean` are
 * stored. `infected` is refused with 422; any other verdict (scanner down, or
 * no CLAMAV_HOST in production) is refused with 503 so unscanned bytes are
 * never stored.
 */
export function malwareScanHook(scanner: MalwareScanner): VirusScanHook {
  return async ({ bytes }) => {
    const verdict = await scanner.scan(bytes);
    if (verdict.status === 'infected') {
      throw new AppError(
        'The uploaded document failed the malware scan and was not stored.',
        'DOCUMENT_INFECTED',
        422,
      );
    }
    if (verdict.status !== 'clean') {
      throw new AppError(
        'Document scanning is temporarily unavailable; please try again shortly.',
        'DOCUMENT_SCAN_UNAVAILABLE',
        503,
      );
    }
  };
}

export interface ScholarshipDocumentServiceDeps {
  documents: ScholarshipDocumentStore;
  blobs: ScholarshipDocumentBlobStore;
  scholarshipService: ScholarshipService;
  /**
   * Scanner hook. Defaults to {@link malwareScanHook} over
   * `createMalwareScannerFromEnv()` (clamd at CLAMAV_HOST; fail-closed in
   * production without it; no-op in dev/test).
   */
  virusScan?: VirusScanHook;
  signedUrlTtlSeconds?: number;
}

function publicDocument(row: ScholarshipApplicationDocument) {
  return {
    id: row.id,
    applicationId: row.applicationId,
    documentType: row.documentType,
    originalFilename: row.originalFilename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    uploadedBy: row.uploadedBy,
    uploadedAt: row.uploadedAt.toISOString(),
    verificationStatus: row.verificationStatus,
    reviewerId: row.reviewerId,
    rejectionReason: row.rejectionReason,
    reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
  };
}

export class ScholarshipDocumentService {
  private defaultVirusScan: VirusScanHook | undefined;

  constructor(private readonly deps: ScholarshipDocumentServiceDeps) {}

  private virusScan(): VirusScanHook {
    if (this.deps.virusScan) return this.deps.virusScan;
    this.defaultVirusScan ??= malwareScanHook(createMalwareScannerFromEnv());
    return this.defaultVirusScan;
  }

  async upload(input: {
    tenantId: string;
    application: ScholarshipApplicationEntity;
    actor: ScholarshipActor;
    documentType: string;
    filename: string;
    declaredMime: string | undefined;
    bytes: Buffer;
  }) {
    const documentType = input.documentType.trim().toLowerCase();
    if (!DOCUMENT_TYPE_PATTERN.test(documentType)) {
      throw new ValidationError('Document type is invalid', [
        {
          field: 'documentType',
          rule: 'pattern',
          message: 'Use a short lowercase type such as income_certificate',
        },
      ]);
    }
    // PRC-M355: per-application caps before the bytes reach storage.
    const limits = scholarshipDocumentLimits();
    if (limits.maxDocBytes < DOCUMENT_MAX_BYTES && input.bytes.length > limits.maxDocBytes) {
      throw new AppError(
        `Document exceeds the ${limits.maxDocBytes}-byte limit`,
        'DOCUMENT_TOO_LARGE',
        413,
      );
    }
    const existing = await this.deps.documents.listActive(input.tenantId, input.application.id);
    const held = existing.filter((row) => row.verificationStatus !== 'REJECTED').length;
    if (held >= limits.maxDocsPerApplication) {
      throw new AppError(
        `An application can hold at most ${limits.maxDocsPerApplication} documents`,
        'DOCUMENT_LIMIT_REACHED',
        409,
      );
    }
    const mimeType = assertDocumentBytes(input.bytes, input.declaredMime);
    const originalFilename = sanitizeFilename(input.filename);
    await this.virusScan()({
      bytes: input.bytes,
      mimeType,
      fileName: originalFilename,
    });
    const id = uuidv4();
    const objectKey = `scholarships/${input.application.id}/documents/${id}`;
    const storedKey = await this.deps.blobs.put(objectKey, input.bytes, mimeType, input.tenantId);
    const sha256 = sha256Hex(input.bytes);
    try {
      const row = await this.deps.documents.insert(
        {
          id,
          tenantId: input.tenantId,
          applicationId: input.application.id,
          documentType,
          objectKey: storedKey,
          originalFilename,
          mimeType,
          sizeBytes: input.bytes.length,
          sha256,
          uploadedBy: input.actor.userId || 'unknown',
        },
        this.audit(input.actor, input.tenantId, id, 'CREATE', {
          action: 'upload',
          applicationId: input.application.id,
          documentType,
          mimeType,
          sizeBytes: input.bytes.length,
          sha256,
        }),
      );
      return publicDocument(row);
    } catch (error) {
      await this.deps.blobs.delete(storedKey, input.tenantId).catch(() => undefined);
      throw error;
    }
  }

  async list(tenantId: string, applicationId: string) {
    const rows = await this.deps.documents.listActive(tenantId, applicationId);
    return rows.map(publicDocument);
  }

  activeTypes(tenantId: string, applicationId: string): Promise<string[]> {
    return this.deps.documents
      .listActive(tenantId, applicationId)
      .then((rows) =>
        rows.filter((row) => row.verificationStatus !== 'REJECTED').map((row) => row.documentType),
      );
  }

  async downloadDescriptor(
    tenantId: string,
    documentId: string,
    options: { expiresInSeconds?: number; userId?: string } = {},
  ) {
    const row = await this.requireRow(tenantId, documentId);
    const ttl = options.expiresInSeconds ?? this.deps.signedUrlTtlSeconds ?? 120;
    const signed = signDocumentDownloadToken({
      tenantId,
      documentId: row.id,
      sub: options.userId ?? '',
      expiresInSeconds: ttl,
    });
    let url = `/api/v1/scholarships/document-downloads?token=${encodeURIComponent(signed.token)}`;
    if (this.deps.blobs.getSignedUrl) {
      const providerUrl = await this.deps.blobs.getSignedUrl(row.objectKey, tenantId, ttl);
      if (providerUrl) url = providerUrl;
    }
    return {
      url,
      expiresAt: signed.expiresAt,
      mimeType: row.mimeType,
      originalFilename: row.originalFilename,
      token: signed.token,
    };
  }

  async readBytes(tenantId: string, documentId: string) {
    const row = await this.requireRow(tenantId, documentId);
    let bytes: Buffer | null;
    try {
      bytes = await this.deps.blobs.get(row.objectKey, tenantId);
    } catch (cause) {
      // PRC-M356: storage outage is a 503, not "file no longer available".
      const error = new AppError(
        'Document storage is temporarily unavailable. Try again shortly.',
        'SERVICE_UNAVAILABLE',
        503,
      );
      (error as AppError & { cause?: unknown }).cause = cause;
      throw error;
    }
    if (!bytes) {
      throw new NotFoundError('Document file is no longer available');
    }
    return { bytes, mimeType: row.mimeType, originalFilename: row.originalFilename, row };
  }

  async remove(
    tenantId: string,
    documentId: string,
    actor: ScholarshipActor,
    application: Pick<ScholarshipApplicationEntity, 'id' | 'status'>,
  ) {
    const row = await this.requireRow(tenantId, documentId);
    if (row.applicationId !== application.id) throw new NotFoundError('Document not found');
    // PRC-M356: evidence on a submitted/decided application is retained.
    if (DOCUMENT_LOCKED_STATUSES.includes(application.status)) {
      throw new ConflictError(
        `Documents cannot be removed once the application is ${application.status.replace('_', ' ')}`,
      );
    }
    const deleted = await this.deps.documents.softDelete(
      tenantId,
      documentId,
      this.audit(actor, tenantId, documentId, 'DELETE', {
        action: 'delete',
        applicationId: row.applicationId,
        documentType: row.documentType,
      }),
    );
    if (!deleted) throw new NotFoundError('Document not found');
    // PRC-M356: the blob is retained; the soft-deleted row keeps object_key so a
    // retention job can purge it after the retention window.
    return publicDocument(deleted);
  }

  /**
   * PRC-M539: `application` is the route's `:id`. A document that belongs to
   * another application (even in the same tenant) is reported as not found.
   */
  async verify(
    tenantId: string,
    documentId: string,
    actor: ScholarshipActor,
    application: Pick<ScholarshipApplicationEntity, 'id'>,
  ) {
    return this.decide(tenantId, documentId, actor, application, 'VERIFIED', null);
  }

  async reject(
    tenantId: string,
    documentId: string,
    actor: ScholarshipActor,
    application: Pick<ScholarshipApplicationEntity, 'id'>,
    reason: string,
  ) {
    const trimmed = reason.trim();
    if (!trimmed) {
      throw new ValidationError('A rejection reason is required', [
        { field: 'reason', rule: 'required', message: 'Say why this document is rejected' },
      ]);
    }
    return this.decide(tenantId, documentId, actor, application, 'REJECTED', trimmed);
  }

  private async decide(
    tenantId: string,
    documentId: string,
    actor: ScholarshipActor,
    application: Pick<ScholarshipApplicationEntity, 'id'>,
    status: 'VERIFIED' | 'REJECTED',
    reason: string | null,
  ) {
    const row = await this.requireRow(tenantId, documentId);
    if (row.applicationId !== application.id) throw new NotFoundError('Document not found');
    if (row.verificationStatus !== 'PENDING') {
      throw new BusinessRuleError(
        `Document is already ${row.verificationStatus}. Only pending documents can be reviewed.`,
      );
    }
    const updated = await this.deps.documents.setVerification(
      tenantId,
      documentId,
      {
        verificationStatus: status,
        reviewerId: actor.userId || 'unknown',
        rejectionReason: reason,
      },
      this.audit(actor, tenantId, documentId, 'UPDATE', {
        action: status === 'VERIFIED' ? 'verify' : 'reject',
        applicationId: row.applicationId,
        documentType: row.documentType,
        verificationStatus: status,
        rejectionReason: reason,
      }),
    );
    if (!updated) throw new NotFoundError('Document not found');
    return publicDocument(updated);
  }

  /**
   * PRC-M353: record who viewed/downloaded applicant documents (minors'
   * financial/identity data). Fails closed: if the access log cannot be
   * written the caller must not serve the data.
   */
  async recordAccess(input: {
    tenantId: string;
    actor: Pick<ScholarshipActor, 'userId' | 'userName' | 'ipAddress'>;
    action: 'list' | 'download_link' | 'content' | 'token_download';
    applicationId: string | null;
    documentId: string | null;
    purpose?: string;
    /** Extra non-sensitive context (request id, jti, user agent). */
    details?: Record<string, unknown>;
  }): Promise<void> {
    await this.deps.documents.recordAccess({
      tenantId: input.tenantId,
      entityId: input.documentId ?? input.applicationId ?? 'unknown',
      entityType: SCHOLARSHIP_DOCUMENT_ACCESS_ENTITY,
      operation: 'CREATE',
      userId: input.actor.userId || 'unknown',
      userName: input.actor.userName,
      ipAddress: input.actor.ipAddress,
      metadata: {
        ...input.details,
        action: input.action,
        applicationId: input.applicationId,
        documentId: input.documentId,
        purpose: input.purpose ?? 'scholarship_review',
      },
    });
  }

  /**
   * PRC-L344 + PRC-M353: the single durable access record for a redeemed download link. It is
   * the same hash-chained access log as list/link/content, carrying the link's jti and the
   * presenting session so a replay investigation can tie the row to one token. Throws when the
   * row cannot be written; the caller must then refuse to serve the bytes.
   */
  async recordTokenDownload(
    event: ScholarshipDocumentDownloadAuditEvent,
    context: { applicationId: string; userName: string },
  ): Promise<void> {
    await this.recordAccess({
      tenantId: event.tenantId,
      actor: {
        userId: event.userId || event.sessionUserId || 'download-link',
        userName: context.userName,
        ipAddress: event.ipAddress,
      },
      action: 'token_download',
      applicationId: context.applicationId,
      documentId: event.documentId,
      details: {
        event: 'scholarship.document.downloaded',
        jti: event.jti,
        linkUserId: event.userId,
        sessionUserId: event.sessionUserId,
        userAgent: event.userAgent,
        requestId: event.requestId,
      },
    });
  }

  private async requireRow(tenantId: string, documentId: string) {
    const row = await this.deps.documents.findById(tenantId, documentId);
    if (!row) throw new NotFoundError('Document not found');
    return row;
  }

  /**
   * PRC-M215 (DR35): erase this tenant's documents whose retention date has
   * passed (8 years from upload by default). The stored object is deleted
   * first, then the row with an audited DELETE; if the object delete fails
   * the row stays (with its key) and the next sweep retries it.
   */
  async purgeExpiredDocuments(tenantId: string, now = new Date()) {
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const rows = await this.deps.documents.listPastRetention(tenantId, today, DOCUMENT_PURGE_BATCH);
    let purged = 0;
    const failures: Array<{ documentId: string; error: string }> = [];
    for (const row of rows) {
      try {
        await this.deps.blobs.delete(row.objectKey, tenantId);
      } catch (error) {
        failures.push({
          documentId: row.id,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      const erased = await this.deps.documents.purge(tenantId, row.id, {
        tenantId,
        entityId: row.id,
        operation: 'DELETE',
        userId: 'system:scholarship-document-retention',
        userName: 'Scholarship document retention',
        ipAddress: 'internal',
        metadata: {
          action: 'retention_erase',
          applicationId: row.applicationId,
          documentType: row.documentType,
          retentionUntil: row.retentionUntil?.toISOString().slice(0, 10) ?? null,
        },
      });
      if (erased) purged += 1;
    }
    return { purged, failures };
  }

  /** PRC-M215: one sweep over every tenant; a failing tenant does not stop the rest. */
  async runRetentionSweep(now = new Date()) {
    const tenants = await this.deps.documents.listTenantIdsForRetention();
    let purged = 0;
    const failures: Array<{ tenantId: string; documentId?: string; error: string }> = [];
    for (const tenantId of tenants) {
      try {
        const result = await this.purgeExpiredDocuments(tenantId, now);
        purged += result.purged;
        failures.push(...result.failures.map((failure) => ({ tenantId, ...failure })));
      } catch (error) {
        failures.push({ tenantId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { tenants: tenants.length, purged, failures };
  }

  private audit(
    actor: ScholarshipActor,
    tenantId: string,
    entityId: string,
    operation: ScholarshipDocumentAudit['operation'],
    metadata: Record<string, unknown>,
  ): ScholarshipDocumentAudit {
    return {
      tenantId,
      entityId,
      operation,
      userId: actor.userId || 'unknown',
      userName: actor.userName,
      ipAddress: actor.ipAddress,
      metadata,
    };
  }
}

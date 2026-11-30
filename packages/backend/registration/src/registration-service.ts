/**
 * Registration Service
 *
 * Business logic for public registration portal operations.
 *
 * Requirements:
 * - 16.1: Public-facing forms with configurable fields per institution type
 * - 16.2: Document upload with file type and size validation
 * - 16.3: Assign tracking number and route to target institution
 * - 16.4: Display institution locations on map with filtering
 * - 16.5: Multi-language interface with session-persisted language selection
 * - 16.6: Check application status by tracking number without authentication
 */
import { createHash, randomInt } from 'node:crypto';

import {
  AppError,
  BusinessRuleError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from '@proctira/common';
import type { PaginationOptions, PaginatedResult, FieldError } from '@proctira/common';
import { isProductionNodeEnv } from '@proctira/common/node-env';
import { v4 as uuidv4 } from 'uuid';

import {
  InMemoryAdmissionsCrmStore,
  type AdmissionsCrmStore,
  type WaitlistEntry,
} from './admissions-crm-store.js';
import { sniffDocumentContent } from './document-content-validation.js';
import {
  dateOfBirthErrors,
  isRealIsoDate,
  matchesConfiguredPattern,
  parseTimestamp,
} from './input-validation.js';
import type { ListPage } from './pagination.js';
import type { RegistrationDocumentStorage } from './registration-document-storage.js';
import type {
  InstitutionFilterOptions,
  RegistrationRepository,
  InstitutionLocationFilter,
  NewRegistrationEntity,
  SchoolFinderFilter,
  SchoolFinderResultRow,
  RegistrationStatus,
} from './registration-repository.js';
import type {
  SubmitRegistrationInput,
  InstitutionLocation,
  FormConfiguration,
  DocumentUpload,
  RegistrationStatusResponse,
  RegistrationSubmissionResponse,
  SchoolFinderQuery,
} from './schemas.js';
import { ALLOWED_FILE_TYPES, MAX_FILE_SIZE_BYTES, TRACKING_NUMBER_PREFIX } from './schemas.js';
import { assertTenantReferences, type TenantReferenceChecker } from './tenant-references.js';

/**
 * Generates a unique tracking number in the format REG-XXXXXXXX
 * where X is an uppercase alphanumeric character.
 * Uses CSPRNG (node:crypto randomInt) for public identifier entropy.
 */
/**
 * Allowed staff-driven application status transitions. `approved` and
 * `rejected` are terminal decisions; same-status writes are refused so a
 * decision cannot be silently re-applied.
 */
export const APPLICATION_STATUS_TRANSITIONS: Readonly<
  Record<RegistrationStatus, readonly RegistrationStatus[]>
> = {
  pending: ['under_review', 'waitlisted', 'rejected'],
  under_review: ['waitlisted', 'approved', 'rejected'],
  waitlisted: ['under_review', 'approved', 'rejected'],
  approved: [],
  rejected: [],
};

export function isAllowedApplicationTransition(
  from: RegistrationStatus,
  to: RegistrationStatus,
): boolean {
  return APPLICATION_STATUS_TRANSITIONS[from]?.includes(to) ?? false;
}

export function generateTrackingNumber(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let code = '';
  for (let i = 0; i < 8; i++) {
    code += chars.charAt(randomInt(chars.length));
  }
  return `${TRACKING_NUMBER_PREFIX}-${code}`;
}

/**
 * Validates uploaded documents against file type and size constraints.
 * Requirement 16.2: File type and size validation.
 */
export function validateDocuments(documents: DocumentUpload[]): FieldError[] {
  const errors: FieldError[] = [];

  for (let i = 0; i < documents.length; i++) {
    const doc = documents[i]!;

    // Validate file type
    if (!ALLOWED_FILE_TYPES.includes(doc.fileType as (typeof ALLOWED_FILE_TYPES)[number])) {
      errors.push({
        field: `documents[${i}].fileType`,
        rule: 'fileType',
        message: `File type '${doc.fileType}' is not allowed. Allowed types: ${ALLOWED_FILE_TYPES.join(', ')}`,
      });
    }

    // Validate file size
    if (doc.fileSize > MAX_FILE_SIZE_BYTES) {
      errors.push({
        field: `documents[${i}].fileSize`,
        rule: 'maxFileSize',
        message: `File size ${doc.fileSize} bytes exceeds maximum allowed size of ${MAX_FILE_SIZE_BYTES} bytes (5MB)`,
      });
    }

    // Validate file size is positive
    if (doc.fileSize <= 0) {
      errors.push({
        field: `documents[${i}].fileSize`,
        rule: 'minFileSize',
        message: 'File size must be greater than 0',
      });
    }
  }

  return errors;
}

/**
 * NEW-g4_apps_auth-006: when a document carries content, verify the bytes match
 * the declared MIME type (magic bytes) and the real size is within limits. A
 * declared image/png that is empty, text, or a mismatched type is rejected.
 */
export function validateDocumentContents(documents: DocumentUpload[]): FieldError[] {
  const errors: FieldError[] = [];
  for (let i = 0; i < documents.length; i++) {
    const doc = documents[i]!;
    // PRC-M330: every document (required or optional) must carry its bytes so
    // it is sniffed, scanned and stored; metadata alone is never accepted.
    if (doc.content === undefined || doc.content.length === 0) {
      errors.push({
        field: `documents[${i}].content`,
        rule: 'fileRequired',
        message: `Document '${doc.fileName}' must include the uploaded file`,
      });
      continue;
    }
    const result = sniffDocumentContent(doc.content, doc.fileType);
    if (!result.ok) {
      errors.push({
        field: `documents[${i}].content`,
        rule: 'fileContent',
        message: result.reason ?? 'Uploaded file failed content validation',
      });
    }
  }
  return errors;
}

/**
 * NEW-g4_apps_auth-006: a required (mandatory) document must carry an actual
 * stored file. Previously the required-document rule was satisfied by metadata
 * alone (a filename with no bytes), so a minor's identity document could appear
 * uploaded without any file. Here a configured required file field must have a
 * document whose `content` is present.
 */
export function validateRequiredDocumentFiles(
  documents: DocumentUpload[],
  formConfig: FormConfiguration,
): FieldError[] {
  const errors: FieldError[] = [];
  const requiredFileFields = formConfig.fields.filter(
    (field) => field.type === 'file' && field.required,
  );
  for (const field of requiredFileFields) {
    const match = documents.find((doc) => doc.documentType === field.id);
    // Absence of the document entirely is already reported by
    // validateConfiguredDocuments; here we require real bytes when present.
    if (match && (match.content === undefined || match.content.length === 0)) {
      errors.push({
        field: `documents.${field.id}`,
        rule: 'fileRequired',
        message: `Document '${field.label}' must include an uploaded file`,
      });
    }
  }
  return errors;
}

/** Strip path separators / control chars from a client-supplied file name. */
export function sanitizeFileName(fileName: string): string {
  // eslint-disable-next-line no-control-regex -- intentionally strip C0 control chars
  const base = fileName.replace(/[/\\]/g, '_').replace(/[\u0000-\u001f]/g, '');
  const trimmed = base.trim().slice(0, 128);
  return trimmed.length > 0 ? trimmed : 'file';
}

/**
 * Validates custom field values against form configuration.
 * Requirement 16.1: Configurable fields per institution type.
 */
export function validateCustomFields(
  customFields: Array<{ fieldId: string; value: string | number | boolean | null }>,
  formConfig: FormConfiguration,
): FieldError[] {
  const errors: FieldError[] = [];
  const seenFieldIds = new Set<string>();
  for (const field of customFields) {
    if (seenFieldIds.has(field.fieldId)) {
      errors.push({
        field: `customFields.${field.fieldId}`,
        rule: 'duplicateField',
        message: `Field '${field.fieldId}' must be provided only once`,
      });
    }
    seenFieldIds.add(field.fieldId);
  }

  // Check required non-file fields are present. File requirements are matched
  // against documentType by validateConfiguredDocuments().
  for (const fieldDef of formConfig.fields) {
    if (fieldDef.type === 'file') continue;
    if (fieldDef.required) {
      const provided = customFields.find((f) => f.fieldId === fieldDef.id);
      if (!provided || provided.value === null || provided.value === '') {
        errors.push({
          field: `customFields.${fieldDef.id}`,
          rule: 'required',
          message: `Field '${fieldDef.label}' is required`,
        });
      }
    }
  }

  // Validate provided field values
  for (const field of customFields) {
    const fieldDef = formConfig.fields.find(
      (definition) => definition.id === field.fieldId && definition.type !== 'file',
    );
    if (!fieldDef) {
      errors.push({
        field: `customFields.${field.fieldId}`,
        rule: 'unknownField',
        message: `Unknown field '${field.fieldId}'`,
      });
      continue;
    }

    if (field.value === null || field.value === '') continue;

    // PRC-M333: value type must match the configured field type.
    const typeError = customFieldTypeError(fieldDef.type, field.value);
    if (typeError) {
      errors.push({
        field: `customFields.${field.fieldId}`,
        rule: 'type',
        message: `Field '${fieldDef.label}' ${typeError}`,
      });
      continue;
    }

    // Type-specific validation
    if (fieldDef.type === 'select' && fieldDef.options) {
      const validValues = fieldDef.options.map((o) => o.value);
      if (!validValues.includes(String(field.value))) {
        errors.push({
          field: `customFields.${field.fieldId}`,
          rule: 'invalidOption',
          message: `Invalid option '${field.value}' for field '${fieldDef.label}'`,
        });
      }
    }

    if (fieldDef.validation) {
      const val = field.value;
      if (typeof val === 'string') {
        if (fieldDef.validation.minLength && val.length < fieldDef.validation.minLength) {
          errors.push({
            field: `customFields.${field.fieldId}`,
            rule: 'minLength',
            message: `Field '${fieldDef.label}' must be at least ${fieldDef.validation.minLength} characters`,
          });
        }
        if (fieldDef.validation.maxLength && val.length > fieldDef.validation.maxLength) {
          errors.push({
            field: `customFields.${field.fieldId}`,
            rule: 'maxLength',
            message: `Field '${fieldDef.label}' must be at most ${fieldDef.validation.maxLength} characters`,
          });
        }
        // PRC-M333: honour the configured pattern (anchored; invalid regex fails closed).
        if (
          fieldDef.validation.pattern &&
          !matchesConfiguredPattern(val, fieldDef.validation.pattern)
        ) {
          errors.push({
            field: `customFields.${field.fieldId}`,
            rule: 'pattern',
            message: `Field '${fieldDef.label}' has an invalid format`,
          });
        }
      }
      if (typeof val === 'number') {
        if (fieldDef.validation.min !== undefined && val < fieldDef.validation.min) {
          errors.push({
            field: `customFields.${field.fieldId}`,
            rule: 'min',
            message: `Field '${fieldDef.label}' must be at least ${fieldDef.validation.min}`,
          });
        }
        if (fieldDef.validation.max !== undefined && val > fieldDef.validation.max) {
          errors.push({
            field: `customFields.${field.fieldId}`,
            rule: 'max',
            message: `Field '${fieldDef.label}' must be at most ${fieldDef.validation.max}`,
          });
        }
      }
    }
  }

  return errors;
}

/** PRC-M333: returns a message when `value` does not fit the configured field type. */
function customFieldTypeError(type: string, value: string | number | boolean): string | null {
  switch (type) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? null : 'must be a number';
    case 'checkbox':
      return typeof value === 'boolean' ? null : 'must be true or false';
    case 'date':
      return typeof value === 'string' && isRealIsoDate(value)
        ? null
        : 'must be a real date (YYYY-MM-DD)';
    case 'text':
    case 'textarea':
    case 'select':
      return typeof value === 'string' ? null : 'must be text';
    default:
      return null;
  }
}

/** Match configured file fields to submitted documentType values. */
export function validateConfiguredDocuments(
  documents: DocumentUpload[],
  formConfig: FormConfiguration,
): FieldError[] {
  const errors: FieldError[] = [];
  const configuredFiles = formConfig.fields.filter((field) => field.type === 'file');
  const configuredIds = new Set(configuredFiles.map((field) => field.id));
  const seen = new Set<string>();

  for (const document of documents) {
    if (seen.has(document.documentType)) {
      errors.push({
        field: `documents.${document.documentType}`,
        rule: 'duplicateDocument',
        message: `Document '${document.documentType}' must be provided only once`,
      });
    }
    seen.add(document.documentType);
    if (!configuredIds.has(document.documentType)) {
      errors.push({
        field: `documents.${document.documentType}`,
        rule: 'unknownDocument',
        message: `Document '${document.documentType}' is not requested by this application form`,
      });
    }
  }

  for (const field of configuredFiles) {
    if (field.required && !seen.has(field.id)) {
      errors.push({
        field: `documents.${field.id}`,
        rule: 'required',
        message: `Document '${field.label}' is required`,
      });
    }
  }
  return errors;
}

/** Stable material-payload digest used by durable idempotency conflict checks. */
export function computeSubmissionPayloadHash(input: SubmitRegistrationInput): string {
  const customFields = [...(input.customFields ?? [])]
    .map((field) => ({ fieldId: field.fieldId, value: field.value }))
    .sort((a, b) => a.fieldId.localeCompare(b.fieldId));
  const documents = [...(input.documents ?? [])]
    .map((document) => ({
      fileName: document.fileName,
      fileType: document.fileType,
      fileSize: document.fileSize,
      documentType: document.documentType,
      contentSha256:
        document.content === undefined
          ? null
          : createHash('sha256').update(document.content).digest('hex'),
    }))
    .sort((a, b) =>
      `${a.documentType}\u0000${a.fileName}`.localeCompare(`${b.documentType}\u0000${b.fileName}`),
    );

  const canonical = {
    institutionId: input.institutionId,
    formConfigurationId: input.formConfigurationId,
    formConfigurationVersion: input.formConfigurationVersion,
    firstName: input.firstName,
    lastName: input.lastName,
    dateOfBirth: input.dateOfBirth,
    gender: input.gender,
    guardianName: input.guardianName,
    guardianPhone: input.guardianPhone,
    guardianEmail: input.guardianEmail ?? null,
    customFields,
    documents,
    preferredLanguage: input.preferredLanguage ?? null,
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Registration service handling public registration portal operations.
 */
/**
 * PRC-L224: a submission key reused with an edited payload. The 409 body names
 * the application already stored under that key (additive
 * `existingApplication`), so the client can tell the applicant their edits were
 * not sent and point them at the earlier application instead of silently
 * failing or creating a duplicate. Only the key holder (the browser that made
 * the first attempt) can trigger it; the tracking number alone reveals no PII
 * (status lookups also need the date of birth), matching what a replay returns.
 */
export class SubmissionKeyReusedError extends AppError {
  constructor(
    readonly trackingNumber: string,
    readonly submittedAt: string,
  ) {
    super(
      'This submission key was already used for a different application payload.',
      'IDEMPOTENCY_KEY_REUSED',
      409,
    );
  }

  override toJSON() {
    return {
      ...super.toJSON(),
      existingApplication: { trackingNumber: this.trackingNumber, submittedAt: this.submittedAt },
    };
  }
}

export class RegistrationService {
  private readonly crm: AdmissionsCrmStore;
  private readonly documentStorage?: RegistrationDocumentStorage;
  /** AD-T1: interview-slot institution must belong to the caller's tenant. */
  private readonly references?: TenantReferenceChecker;

  constructor(
    private readonly repository: RegistrationRepository,
    crmStore?: AdmissionsCrmStore,
    documentStorage?: RegistrationDocumentStorage,
    references?: TenantReferenceChecker,
  ) {
    this.crm = crmStore ?? new InMemoryAdmissionsCrmStore();
    this.documentStorage = documentStorage;
    this.references = references;
  }

  /**
   * Submit a new registration application.
   *
   * Validates:
   * - Target institution exists and is active
   * - Documents pass file type and size validation
   * - Custom fields match form configuration for institution type
   * - Assigns a unique tracking number
   *
   * Requirements: 16.1, 16.2, 16.3
   *
   * @throws NotFoundError if institution not found
   * @throws BusinessRuleError if institution is inactive
   * @throws ValidationError if documents or custom fields fail validation
   */
  async submitRegistration(
    tenantId: string,
    input: SubmitRegistrationInput,
    submissionKey: string,
  ): Promise<RegistrationSubmissionResponse & { replayed: boolean }> {
    const institution = await this.repository.findInstitution(tenantId, input.institutionId);
    if (!institution) {
      throw new NotFoundError('Selected institution is unavailable');
    }
    if (institution.status !== 'ACTIVE') {
      throw new BusinessRuleError('Cannot submit registration to an inactive institution');
    }

    let formConfig: FormConfiguration | null;
    try {
      formConfig = await this.repository.getFormConfiguration(
        tenantId,
        input.institutionId,
        input.formConfigurationId,
      );
    } catch {
      throw new AppError(
        'Registration form configuration is temporarily unavailable',
        'FORM_CONFIGURATION_UNAVAILABLE',
        503,
      );
    }
    if (!formConfig) {
      throw new AppError(
        'The selected registration form is no longer available. Reload the application before submitting.',
        'FORM_CONFIGURATION_NOT_FOUND',
        409,
      );
    }
    if (formConfig.version !== input.formConfigurationVersion) {
      throw new AppError(
        'The registration form version changed. Reload the application before submitting.',
        'FORM_CONFIGURATION_VERSION_CONFLICT',
        409,
      );
    }

    const documents = input.documents ?? [];
    const fieldErrors = [
      ...dateOfBirthErrors(input.dateOfBirth),
      ...validateDocuments(documents),
      ...validateConfiguredDocuments(documents, formConfig),
      ...validateDocumentContents(documents),
      ...validateRequiredDocumentFiles(documents, formConfig),
      ...validateCustomFields(input.customFields ?? [], formConfig),
    ];
    if (fieldErrors.length > 0) {
      throw new ValidationError('Registration form validation failed', fieldErrors);
    }

    // NEW-g4_apps_auth-006: persist the actual uploaded bytes via the shared
    // storage abstraction and record the object key on the document. Metadata
    // alone can no longer satisfy a required-document rule (see
    // validateRequiredDocumentFiles). When any document carries content but no
    // durable storage is configured, fail closed in production rather than
    // silently dropping the bytes.
    const storedDocuments = await this.persistDocuments(tenantId, documents);

    const entity: NewRegistrationEntity = {
      id: uuidv4(),
      tenantId,
      trackingNumber: generateTrackingNumber(),
      institutionId: input.institutionId,
      status: 'pending',
      firstName: input.firstName,
      lastName: input.lastName,
      dateOfBirth: input.dateOfBirth,
      gender: input.gender,
      guardianName: input.guardianName,
      guardianPhone: input.guardianPhone,
      guardianEmail: input.guardianEmail ?? null,
      customFields: input.customFields ?? [],
      documents: storedDocuments,
      preferredLanguage: input.preferredLanguage ?? null,
      remarks: null,
      formConfigurationId: formConfig.id,
      formConfigurationVersion: formConfig.version,
      submissionKey,
      submissionPayloadHash: computeSubmissionPayloadHash(input),
    };

    const created = await this.repository.createIdempotent(entity);
    if (created.outcome === 'payload_conflict') {
      throw new SubmissionKeyReusedError(
        created.registration.trackingNumber,
        created.registration.submittedAt.toISOString(),
      );
    }
    if (created.outcome === 'context_unavailable') {
      throw new ConflictError(
        'The selected institution or registration form is no longer available. Reload before submitting.',
      );
    }

    const registration = created.registration;
    return {
      id: registration.id,
      trackingNumber: registration.trackingNumber,
      status: registration.status,
      institutionId: registration.institutionId,
      submittedAt: registration.submittedAt.toISOString(),
      message: `Registration submitted successfully. Your tracking number is ${registration.trackingNumber}`,
      replayed: created.outcome === 'replayed',
    };
  }

  /**
   * NEW-g4_apps_auth-006: store each document's actual bytes via the shared
   * storage abstraction and return the persisted document records with
   * `storagePath` populated. Size is taken from the real decoded bytes.
   *
   * Fail-closed: a document carrying content but no configured storage is
   * rejected in production (503) instead of silently storing metadata only;
   * outside production the content is accepted without a durable key so local
   * dev/tests do not require object storage.
   */
  private async persistDocuments(
    tenantId: string,
    documents: DocumentUpload[],
  ): Promise<NewRegistrationEntity['documents']> {
    const stored: NewRegistrationEntity['documents'] = [];
    for (const document of documents) {
      const base: NewRegistrationEntity['documents'][number] = {
        fileName: document.fileName,
        fileType: document.fileType,
        fileSize: document.fileSize,
        documentType: document.documentType,
      };
      if (document.content === undefined) {
        stored.push(base);
        continue;
      }
      const bytes = Buffer.from(document.content, 'base64');
      // Record the true byte length rather than the client-declared size.
      base.fileSize = bytes.byteLength;
      if (!this.documentStorage) {
        if (isProductionNodeEnv(process.env['NODE_ENV'])) {
          throw new AppError(
            'Document uploads are temporarily unavailable; please try again shortly.',
            'DOCUMENT_STORAGE_UNAVAILABLE',
            503,
          );
        }
        // Non-production: accept the upload without a durable key.
        stored.push(base);
        continue;
      }
      const key = `registration/${document.documentType}/${uuidv4()}-${sanitizeFileName(
        document.fileName,
      )}`;
      const storagePath = await this.documentStorage.putDocument({
        tenantId,
        key,
        bytes,
        contentType: document.fileType,
      });
      stored.push({ ...base, storagePath });
    }
    return stored;
  }

  /**
   * Check registration status by tracking number.
   * Requirement 16.6: No authentication required.
   *
   * @throws NotFoundError if tracking number not found
   */
  async checkStatus(
    trackingNumber: string,
    dateOfBirth?: string,
    tenantId?: string,
  ): Promise<RegistrationStatusResponse> {
    const registration = await this.repository.findByTrackingNumber(trackingNumber, tenantId);
    if (!registration) {
      throw new NotFoundError(`Registration with tracking number '${trackingNumber}' not found`);
    }

    // Require DOB match so tracking numbers alone cannot disclose applicant PII.
    // Missing or mismatched DOB returns the same NotFoundError (no oracle).
    if (!dateOfBirth || dateOfBirth !== registration.dateOfBirth) {
      throw new NotFoundError(`Registration with tracking number '${trackingNumber}' not found`);
    }

    const [waitlist, bookings] = await Promise.all([
      this.crm.listWaitlist(registration.tenantId, registration.institutionId),
      this.crm.listBookingsForApplication(registration.tenantId, registration.id),
    ]);

    return {
      trackingNumber: registration.trackingNumber,
      status: registration.status,
      institutionName: registration.institutionName,
      // PRC-M331: anonymous lookup discloses only the first-name initial and no
      // staff free-text remarks.
      applicantName: `${registration.firstName.trim().charAt(0).toUpperCase()}.`,
      submittedAt: registration.submittedAt.toISOString(),
      updatedAt: registration.updatedAt.toISOString(),
      waitlistPosition:
        waitlist.find((row) => row.applicationId === registration.id)?.position ?? undefined,
      interviewBookings: bookings
        .filter((row) => row.status === 'booked')
        .map((row) => ({
          id: row.id,
          slotId: row.slotId,
          status: row.status,
        })),
    };
  }

  /**
   * Get institution locations for map display with filtering.
   * Requirement 16.4: Interactive map with area/type/grade filtering.
   */
  /** PRC-M051/M056: public directory filter options from real institution data. */
  async getInstitutionFilterOptions(tenantId: string): Promise<InstitutionFilterOptions> {
    return this.repository.getInstitutionFilterOptions(tenantId);
  }

  async getInstitutionLocations(
    tenantId: string,
    filter: InstitutionLocationFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<InstitutionLocation>> {
    return this.repository.getInstitutionLocations(tenantId, filter, pagination);
  }

  /**
   * Get the latest published form configuration for an institution UUID.
   * Repository/configuration outages fail closed instead of becoming an empty form.
   */
  async getFormConfiguration(
    tenantId: string,
    institutionId: string,
  ): Promise<(FormConfiguration & { institutionName: string }) | null> {
    try {
      const institution = await this.repository.findInstitution(tenantId, institutionId);
      if (!institution || institution.status !== 'ACTIVE') return null;
      const config = await this.repository.getFormConfiguration(tenantId, institutionId);
      // PRC-M056: return the school name with the form so the apply heading
      // needs no directory scan.
      return config ? { ...config, institutionName: institution.name } : null;
    } catch {
      throw new AppError(
        'Registration form configuration is temporarily unavailable',
        'FORM_CONFIGURATION_UNAVAILABLE',
        503,
      );
    }
  }

  /**
   * Run a School Finder query.
   *
   * Requirement 16.9: search by geolocation (lat/lon + radius) plus
   * filters by area, type, and grade. Returns paginated results sorted
   * by distance when `near` is provided, alphabetical otherwise.
   *
   * Cross-field validation Typebox cannot express:
   *   • If any of `latitude`, `longitude`, `radiusKm` is set, all three
   *     must be set. The service converts the Typebox-validated query
   *     into the typed filter object the repository expects.
   *
   * @throws ValidationError if the geolocation triple is incomplete.
   */
  async searchSchools(
    tenantId: string,
    query: SchoolFinderQuery,
  ): Promise<{
    data: SchoolFinderResultRow[];
    meta: {
      page: number;
      pageSize: number;
      totalItems: number;
      totalPages: number;
      origin?: { latitude: number; longitude: number; radiusKm: number };
    };
  }> {
    const hasLat = query.latitude !== undefined;
    const hasLon = query.longitude !== undefined;
    const hasRadius = query.radiusKm !== undefined;

    const geoCount = [hasLat, hasLon, hasRadius].filter(Boolean).length;
    if (geoCount !== 0 && geoCount !== 3) {
      throw new ValidationError('Incomplete geolocation block', [
        {
          field: 'latitude/longitude/radiusKm',
          rule: 'allOrNothing',
          message:
            'When using geolocation, all of latitude, longitude, and radiusKm must be provided',
        },
      ]);
    }

    const filter: SchoolFinderFilter = {};
    if (geoCount === 3) {
      filter.origin = {
        latitude: query.latitude!,
        longitude: query.longitude!,
        radiusKm: query.radiusKm!,
      };
    }
    if (query.areaIds && query.areaIds.length > 0) filter.areaIds = query.areaIds;
    if (query.schoolTypes && query.schoolTypes.length > 0) filter.schoolTypes = query.schoolTypes;
    if (query.gradeLevels && query.gradeLevels.length > 0) filter.gradeLevels = query.gradeLevels;
    if (query.search && query.search.trim().length > 0) filter.search = query.search.trim();

    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;

    const result = await this.repository.searchSchools(tenantId, filter, {
      page,
      pageSize,
    });

    return {
      data: result.data,
      meta: {
        ...result.meta,
        ...(filter.origin ? { origin: filter.origin } : {}),
      },
    };
  }

  /** Staff CRM: list applications for a tenant. */
  async listApplications(tenantId: string, page?: ListPage) {
    return this.repository.listByTenant(tenantId, page);
  }

  /**
   * Staff CRM: update application status. Setting `waitlisted` also enqueues
   * a waitlist entry for the application's institution.
   */
  async updateApplicationStatus(
    tenantId: string,
    applicationId: string,
    status: RegistrationStatus,
    remarks?: string,
  ) {
    const application = await this.repository.findById(applicationId, tenantId);
    if (!application || application.tenantId !== tenantId) {
      throw new NotFoundError(`Application with id '${applicationId}' not found`);
    }

    if (!isAllowedApplicationTransition(application.status, status)) {
      // PRC-M334: invalid transition is a state conflict (409).
      throw new ConflictError(
        `Application status cannot change from '${application.status}' to '${status}'`,
      );
    }
    // PRC-M334: optimistic write — only applies if nobody changed the status
    // since we validated the transition.
    const updated = await this.repository.updateStatus(
      applicationId,
      status,
      remarks,
      tenantId,
      application.status,
    );
    if (!updated) {
      throw new ConflictError(
        `Application '${applicationId}' status changed concurrently; reload and retry`,
      );
    }

    // PRC-M329: leaving `waitlisted` (approved/rejected/under_review) removes the
    // queue entry so the applicant can never be promoted afterwards.
    if (application.status === 'waitlisted' && status !== 'waitlisted') {
      await this.crm.removeWaitlistEntry(tenantId, applicationId);
    }
    let waitlistEntry: WaitlistEntry | null = null;
    if (status === 'waitlisted') {
      waitlistEntry = await this.crm.enqueueWaitlist({
        tenantId,
        applicationId,
        institutionId: application.institutionId,
        notes: remarks ?? null,
      });
    }

    return { application: updated, waitlistEntry };
  }

  async listWaitlist(tenantId: string, institutionId?: string) {
    return this.crm.listWaitlist(tenantId, institutionId);
  }

  async createInterviewSlot(
    tenantId: string,
    input: {
      institutionId: string;
      startsAt: string;
      endsAt: string;
      capacity?: number;
      location?: string | null;
    },
  ) {
    // PRC-M333: reject unparseable timestamps (NaN comparisons are always false).
    const startsAt = parseTimestamp(input.startsAt);
    const endsAt = parseTimestamp(input.endsAt);
    if (!startsAt || !endsAt) {
      throw new ValidationError('Invalid interview slot time', [
        ...(!startsAt
          ? [{ field: 'startsAt', rule: 'format', message: 'startsAt must be an ISO timestamp' }]
          : []),
        ...(!endsAt
          ? [{ field: 'endsAt', rule: 'format', message: 'endsAt must be an ISO timestamp' }]
          : []),
      ]);
    }
    if (endsAt <= startsAt) {
      throw new BusinessRuleError('Interview slot end must be after start');
    }
    await assertTenantReferences(this.references, tenantId, {
      institutionId: input.institutionId,
    });
    return this.crm.createSlot({ tenantId, ...input });
  }

  async listInterviewSlots(tenantId: string, institutionId?: string) {
    return this.crm.listSlots(tenantId, institutionId);
  }

  async bookInterview(tenantId: string, input: { slotId: string; applicationId: string }) {
    const application = await this.repository.findById(input.applicationId, tenantId);
    if (!application || application.tenantId !== tenantId) {
      throw new NotFoundError(`Application with id '${input.applicationId}' not found`);
    }

    const slot = await this.crm.findSlot(input.slotId, tenantId);
    if (!slot || slot.status !== 'open') {
      throw new NotFoundError(`Interview slot with id '${input.slotId}' not found`);
    }

    // PRC-M334: existing-booking check and capacity check happen atomically in
    // the store (slot row locked FOR UPDATE), not check-then-act here.
    return this.crm.bookSlot({
      tenantId,
      slotId: slot.id,
      applicationId: input.applicationId,
    });
  }
}

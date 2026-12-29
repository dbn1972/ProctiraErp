/**
 * In-process domain plugins (monolith mode).
 *
 * The platform's intended topology runs the backend domain logic *inside* the
 * gateway as Fastify plugins (see docker-compose header). This module registers
 * those domain plugins under the `/api/v1` version prefix and returns the proxy
 * prefixes it supersedes, so the service-router skips them (only proxying
 * domains that are deployed as separate services).
 *
 * Persistence status (current schema):
 *  - student / institution / staff (incl. assignments) / attendance /
 *    assessment / examination: Prisma-backed (Postgres + RLS) via their
 *    create*Repository factories when DATABASE_URL is set, else in-memory.
 *  - health: raw SQL + `pg` when DATABASE_URL is set (no Prisma) for counselling
 *    (002), profile/screening PHI (012), special-needs (017), nurse incidents (046);
 *    else in-memory hybrid fallback.
 *  - notifications: in-memory delivery records; prefs/devices use raw SQL +
 *    `pg` when DATABASE_URL is set (db/sql/005_notifications_schema.sql).
 *  - transport: raw SQL + `pg` when DATABASE_URL is set
 *    (db/sql/006_transport_schema.sql + 045_transport_ops_schema.sql); else in-memory.
 *  - communication / hostel / library / parent-portal / fees: raw SQL + `pg` when DATABASE_URL is set
 *    (db/sql/007–011_*.sql); else in-memory.
 *  - scholarships: raw SQL + `pg` when DATABASE_URL is set (db/sql/016_scholarships_schema.sql);
 *    else in-memory (+ demo seed).
 *  - registration / admissions: raw SQL + `pg` when DATABASE_URL is set
 *    (db/sql/014_admissions_crm_schema.sql + 034 enquiry/merit/offer); else in-memory.
 *  - timetable (bell schedules / periods / meetings / substitutions): raw SQL
 *    + `pg` when DATABASE_URL is set (db/sql/003_sis_timetable_schedule_schema.sql);
 *    else in-memory.
 *  - gradebook (entries / GPA / report cards / transcripts / board exports):
 *    raw SQL + `pg` when DATABASE_URL is set (003 + 004 indexes); else in-memory.
 *  - insights / platform-admin: UI aggregates; PG-backed when DATABASE_URL
 *    (020_insights_ui_schema.sql). G-909 mounts `@proctira/backend-report`
 *    for real catalogue exports; insights keeps board summary + data-warehouse.
 *  - assessment report-card repos via createReportCard*Repository() — raw pg
 *    `024` when DATABASE_URL is set, else in-memory. Durable HTML also via
 *    gradebook `/gradebook/report-cards`.
 *
 * Adding/upgrading a domain is a single entry in DOMAIN_REGISTRARS.
 */
import {
  assessmentPlugin,
  createAssessmentItemRepository,
  createAssessmentResultRepository,
  createGradingSchemeRepository,
  createInstitutionBrandingRepository,
  createOutcomeRepository,
  createReportCardJobRepository,
  createReportCardPublisherFromEnv,
  createReportCardTemplateRepository,
  createTeacherCommentRepository,
} from '@proctira/backend-assessment';
import {
  attendancePlugin,
  createAttendanceRepository,
  createAttendanceSettingsStore,
} from '@proctira/backend-attendance';
import { appendAuditEntryOnClient, toCreateAuditLogInput } from '@proctira/backend-audit';
import {
  communicationPlugin,
  createCommunicationRepository,
  createDeliveryAdapterFromEnv,
  type CircularAuditEvent,
} from '@proctira/backend-communication';
import { createCurriculumStore, curriculumPlugin } from '@proctira/backend-curriculum';
import {
  createDeveloperPortalRepository,
  createWebhookDeliveryPublisherFromEnv,
  createWebhookReplayStoreFromEnv,
  developerPortalPlugin,
  ensureDeveloperPortalPersistence,
  parseWebhookFanOutEvents,
  type RedisLikeForReplay,
} from '@proctira/backend-developer-portal';
import {
  createPipelineRepository,
  etlPlugin,
  OutboxAdminNotifier,
  OutboxPipelineEventPublisher,
} from '@proctira/backend-etl';
import {
  createDocumentRepository,
  createDocumentOutboxFromEnv,
  createExamOpsStore,
  createExaminationRepository,
  createResultRepository,
  examinationPlugin,
  SimplePdfGenerator,
} from '@proctira/backend-examination';
import {
  buildSystemMoneyAuditSink,
  createFeesRepository,
  FeesService,
  feesPlugin,
  majorUnitsToCents,
  resolveRazorpayWebhookConfig,
} from '@proctira/backend-fees';
import {
  createGradebookRepository,
  gradebookPlugin,
  isGradebookSectionMembership,
  type GradebookAuditEntry,
} from '@proctira/backend-gradebook';
import {
  assertPhiEnvelopeConfigured,
  createHealthRepository,
  createPhiKmsClientFromEnv,
  ensurePhiEnvelopeProvider,
  healthPlugin,
} from '@proctira/backend-health';
import { createHostelRepository, hostelPlugin } from '@proctira/backend-hostel';
import {
  createAreaHierarchyDb,
  createInstitutionRepository,
  institutionPlugin,
  type RolloverExtras,
  type RolloverSummary,
} from '@proctira/backend-institution';
import {
  createLibraryRepository,
  isPgLibraryEnabled,
  libraryPlugin,
} from '@proctira/backend-library';
import {
  createLmsRepository,
  LmsService,
  lmsPlugin,
  type LmsClassRoster,
  type LmsLearnerMembership,
  type LmsRepository,
} from '@proctira/backend-lms';
import {
  createNotificationDeliveryPublisherFromEnv,
  createNotificationRuleConsumer,
  createNotificationStack,
  notificationPlugin,
  ruleEventAllowListFromEnv,
} from '@proctira/backend-notification';
import {
  createAcademicVisibilityStore,
  createParentPortalRepository,
  parentPortalPlugin,
} from '@proctira/backend-parent-portal';
import {
  createCommunicationRetentionScheduler,
  createConsentRetentionScheduler,
  createPrivacyQueuePublishersFromEnv,
  createWebhookPayloadRetentionScheduler,
  createPrivacyRepository,
  PgDomainSubjectAnonymizer,
  PgTenantWipeExecutor,
  PrivacyService,
  privacyPlugin,
  readFinanceHealthErasureMode,
  CompositeCorrectionApplier,
  createStudentCorrectionApplier,
  createStaffCorrectionApplier,
} from '@proctira/backend-privacy';
import type { PrivacyTxnAuditPort } from '@proctira/backend-privacy';
import {
  AdmissionsPipelineService,
  createAdmissionsCrmStore,
  createAdmissionsPipelineStore,
  createRegistrationDocumentStorage,
  createRegistrationRepository,
  createRegistrationSessionStore,
  registrationPlugin,
  type PublicTenantResolver,
} from '@proctira/backend-registration';
import { reportCataloguePlugin } from '@proctira/backend-report';
import {
  createScholarshipDocumentStore,
  createScholarshipFeeOutbox,
  createScholarshipRepository,
  isPgScholarshipEnabled,
  linkedStudentIdsForParent,
  scholarshipPlugin,
  parentScholarshipPlugin,
  type RedisLikeForDownloadReplay,
  type ScholarshipRepository,
} from '@proctira/backend-scholarship';
import {
  createAssignmentRepository,
  createStaffRepository,
  staffPlugin,
  type StaffTxnAuditPort,
} from '@proctira/backend-staff';
import {
  bindAttendanceHeatmapSource,
  createStudentImportQueueFromEnv,
  createPgTeacherStudentScope,
  createStudentRepository,
  studentPlugin,
} from '@proctira/backend-student';
import type { StudentTxnAuditPort } from '@proctira/backend-student';
import type { RolesTxnAuditPort } from '@proctira/backend-tenant';
import {
  createTimetableRepository,
  createTimetableOpsStore,
  type TimetableRepository,
  TimetableService,
  timetablePlugin,
} from '@proctira/backend-timetable';
import { createTransportRepository, transportPlugin } from '@proctira/backend-transport';
import {
  createEscalationPublisherFromEnv,
  createWorkflowRepositories,
  WorkflowService,
  workflowPlugin,
} from '@proctira/backend-workflow';
import { BusinessRuleError, ConflictError, NotFoundError } from '@proctira/common';
import { getSharedPgPool, withPgTenant, type PgQueryable } from '@proctira/database';
import { createStorageAdapter } from '@proctira/storage';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import {
  createAbsenceAlertConsumer,
  createAbsenceAlertPublisher,
  pgAbsenceAlertSources,
  type AbsenceAlertBus,
} from './absence-alerts.js';
import {
  formatAdmissionNumber,
  loadAdmissionsTimeZone,
  offerFeeAmountCents,
  tenantLocalDate,
} from './admissions-offer-policy.js';
import { createAssessmentPortalBinding } from './assessment-portal-binding.js';
import { createAttendanceHolidayLookup } from './attendance-holiday-lookup.js';
import { createStaffRecipientPort } from './circular-staff-recipients.js';
import type { GatewayConfig } from './config.js';
import { shouldSeedDemoData } from './demo-seed-policy.js';
import {
  domainAuditSink,
  etlAuditSink,
  institutionStatusTxnAuditPort,
  reportCatalogueAuditPort,
} from './domain-audit-sink.js';
import { healthUiPlugin } from './health-ui-plugin.js';
import { createHealthUiSeed } from './health-ui-seed.js';
import { insightsUiPlugin } from './insights-ui-plugin.js';
import { registerInstitutionDirectoryRoutes } from './institution-directory.js';
import { registerInstitutionOverviewRoutes } from './institution-overview.js';
import type { MutationEventBus } from './mutation-events.js';
import { platformAdminUiPlugin } from './platform-admin-ui-plugin.js';
import { buildStorageAdapterConfig, readStorageEnv } from './plugins/storage-health.js';
import { createRecipientContactsFromEnv } from './recipient-contacts.js';
import { seedScholarshipDemoData } from './scholarship-demo-seed.js';
import { createScholarshipDisbursementLookup } from './scholarship-disbursement-lookup.js';
import { createScholarshipDownloadReplayGuard } from './scholarship-download-controls.js';
import { registerStudentPickerRoutes } from './student-picker.js';
import { sharedTeachingScopeDirectory } from './teaching-scope.js';
import { tenantAdminPlugin } from './tenant-admin-plugin.js';
import { invalidateTenantCustomRoles } from './tenant-custom-roles.js';
import { createTenantTimeZoneResolver, pgTenantTimeZoneSources } from './tenant-timezone.js';
import { registerTimetableStaffNamesRoutes } from './timetable-staff-names.js';
import { createWebhookSigningSecretsFromEnv } from './webhook-signing-secrets-wiring.js';
import { EngineBackedWorkflowUiStore } from './workflow-ui-engine-store.js';
import { workflowUiPlugin } from './workflow-ui-plugin.js';

/** Single shared privacy repository for hold gates + /privacy HTTP (W1-SEC-06). */
const sharedPrivacyRepository = createPrivacyRepository();

/**
 * G-924: `/workflows` (UI aggregates) and `/workflow-engine` share one set of
 * repositories so the redesign UI and the engine see the same definitions,
 * instances and approvals.
 */
let workflowRepositoriesCache: ReturnType<typeof createWorkflowRepositories> | null = null;
function workflowRepositories(): ReturnType<typeof createWorkflowRepositories> {
  workflowRepositoriesCache ??= createWorkflowRepositories();
  return workflowRepositoriesCache;
}

/**
 * PRC-H020: the fees netting routes verify disbursements against the repository
 * mounted by the scholarship registrar (same instance in in-memory mode).
 */
/**
 * PRC-L320: one Timetable/LMS service instance per gateway app, shared by the
 * mounted domain plugin and the institution rollover clone hooks (keyed on the
 * per-app dependencies object so separate test apps never share state).
 */
const sharedDomainServices = new WeakMap<
  DomainPluginDependencies,
  {
    timetable?: { service: TimetableService; repository: TimetableRepository };
    lms?: { service: LmsService; repository: LmsRepository };
  }
>();
function sharedServicesFor(dependencies: DomainPluginDependencies) {
  let entry = sharedDomainServices.get(dependencies);
  if (!entry) {
    entry = {};
    sharedDomainServices.set(dependencies, entry);
  }
  return entry;
}
export function sharedTimetableService(dependencies: DomainPluginDependencies): {
  service: TimetableService;
  repository: TimetableRepository;
} {
  const entry = sharedServicesFor(dependencies);
  if (!entry.timetable) {
    const repository = createTimetableRepository();
    entry.timetable = {
      repository,
      service: new TimetableService(repository, createTimetableOpsStore(), {
        // PRC-M101: a meeting/substitution may only use staff with an active
        // assignment at the meeting's institution (same tenant).
        staffBelongsToInstitution: (tenantId, staffId, institutionId) =>
          sharedAssignmentRepository().hasActiveAssignmentAt(staffId, tenantId, institutionId),
        // PRC-L373: persist timetable audits to the durable audit_log_entries chain when a
        // shared pool exists; no DATABASE_URL keeps the in-memory-only behaviour.
        auditPool: getSharedPgPool() ?? undefined,
      }),
    };
  }
  return entry.timetable;
}
export function sharedLmsService(dependencies: DomainPluginDependencies): {
  service: LmsService;
  repository: LmsRepository;
} {
  const entry = sharedServicesFor(dependencies);
  if (!entry.lms) {
    const repository = createLmsRepository();
    entry.lms = {
      repository,
      // PRC-M527: grades, rubric scores, deletes, publish/close and file downloads are audited.
      service: new LmsService(repository, {
        auditSink: domainAuditSink('lms'),
        // PRC-M299: learners submit, upload and post only where they are ENROLLED
        // (section_enrollments / enrollments). No pool: production refuses learner writes.
        learnerMembership: lmsLearnerMembership(),
        // PRC-M302: class analytics reads the real section roster from the SIS.
        classRoster: lmsClassRoster(),
      }),
    };
  }
  return entry.lms;
}
/**
 * PRC-L318: claim-first rollover ledger hooks over `academic_rollover_runs`.
 * The claim is a single INSERT … ON CONFLICT so exactly one concurrent
 * same-key request wins; a previously `failed` row may be re-claimed.
 */
export function createRolloverClaimHooks(
  pool: NonNullable<ReturnType<typeof getSharedPgPool>>,
): Pick<RolloverExtras, 'claimRolloverRun' | 'finishRolloverRun'> {
  return {
    claimRolloverRun: (input) =>
      withPgTenant(pool, input.tenantId, async (client) => {
        const claimed = await client.query(
          `INSERT INTO academic_rollover_runs (
             id, tenant_id, source_period_id, target_period_id, actor_id,
             dry_run, idempotency_key, request, summary, status
           ) VALUES (
             gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, $4,
             false, $5, $6::jsonb, '{}'::jsonb, 'running'
           )
           ON CONFLICT (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL
           DO UPDATE SET status = 'running',
                         actor_id = EXCLUDED.actor_id,
                         source_period_id = EXCLUDED.source_period_id,
                         target_period_id = EXCLUDED.target_period_id,
                         request = EXCLUDED.request
             WHERE academic_rollover_runs.status = 'failed'
           RETURNING id`,
          [
            input.tenantId,
            input.sourcePeriodId,
            input.targetPeriodId,
            input.actorId,
            input.idempotencyKey,
            JSON.stringify(input.request),
          ],
        );
        const claimedRow = claimed.rows[0] as { id: string } | undefined;
        if (claimedRow) return { state: 'claimed' as const, runId: claimedRow.id };
        const existing = await client.query(
          `SELECT status, summary FROM academic_rollover_runs
            WHERE tenant_id = $1::uuid AND idempotency_key = $2
            LIMIT 1`,
          [input.tenantId, input.idempotencyKey],
        );
        const row = existing.rows[0] as { status: string; summary: RolloverSummary } | undefined;
        return row?.status === 'completed'
          ? { state: 'completed' as const, summary: row.summary }
          : { state: 'running' as const };
      }),
    finishRolloverRun: async (input) => {
      await withPgTenant(pool, input.tenantId, async (client) => {
        await client.query(
          `UPDATE academic_rollover_runs
              SET status = $3,
                  summary = COALESCE($4::jsonb, summary)
            WHERE id = $1::uuid AND tenant_id = $2::uuid`,
          [
            input.runId,
            input.tenantId,
            input.status,
            input.summary ? JSON.stringify(input.summary) : null,
          ],
        );
      });
    },
  };
}
let mountedScholarshipRepository: ScholarshipRepository | null = null;
function scholarshipRepositoryForFees(): ScholarshipRepository {
  mountedScholarshipRepository ??= createScholarshipRepository();
  return mountedScholarshipRepository;
}
/**
 * PRC-M101: one staff-assignment repository per process, shared by the staff
 * routes and the timetable staff-membership check (the in-memory fallback must
 * see the same rows the staff routes wrote).
 */
let assignmentRepositorySingleton: ReturnType<typeof createAssignmentRepository> | undefined;
let admissionsStoresSingleton:
  | {
      crmStore: ReturnType<typeof createAdmissionsCrmStore>;
      pipelineStore: ReturnType<typeof createAdmissionsPipelineStore>;
    }
  | undefined;
/**
 * PRC-L142: one admissions pipeline store and one CRM store per gateway process, shared by
 * the registration (staff) and parent-portal (guardian offers) mounts.
 */
export function sharedAdmissionsStores(): NonNullable<typeof admissionsStoresSingleton> {
  admissionsStoresSingleton ??= {
    crmStore: createAdmissionsCrmStore(),
    pipelineStore: createAdmissionsPipelineStore(),
  };
  return admissionsStoresSingleton;
}

/** PRC-M299: LMS learner enrolment port over the shared teaching-scope directory. */
function lmsLearnerMembership(): LmsLearnerMembership | null {
  const directory = sharedTeachingScopeDirectory();
  return directory
    ? {
        inSection: (tenantId, userId, sectionId) =>
          directory.learnerInSection(tenantId, userId, sectionId),
        inInstitution: (tenantId, userId, institutionId) =>
          directory.learnerInInstitution(tenantId, userId, institutionId),
        // PRC-L331: learner records key on the SIS student id, not the JWT sub.
        studentIdsForLearner: (tenantId, userId) =>
          directory.studentIdsForLearner(tenantId, userId),
      }
    : null;
}
/** PRC-M302: LMS class-analytics roster port over the shared teaching-scope directory. */
function lmsClassRoster(): LmsClassRoster | null {
  const directory = sharedTeachingScopeDirectory();
  return directory
    ? {
        sectionRoster: (tenantId, sectionId, allowedInstitutionIds) =>
          directory.sectionRoster(tenantId, sectionId, allowedInstitutionIds),
      }
    : null;
}

function sharedAssignmentRepository(): ReturnType<typeof createAssignmentRepository> {
  assignmentRepositorySingleton ??= createAssignmentRepository();
  return assignmentRepositorySingleton;
}
/** Trusted dependencies composed once by the gateway root. */
export interface DomainPluginDependencies {
  publicTenantResolver: PublicTenantResolver;
  /** PRC-M600: committed-mutation events emitted by the root app (optional in tests). */
  mutationEvents?: MutationEventBus;
  /** X2 (D-UFG-04): attendance "marked absent today" alerts (optional in tests). */
  absenceAlerts?: AbsenceAlertBus;
}

/** A registrar mounts one domain's plugin and declares the proxy prefixes it supersedes. */
interface DomainRegistrar {
  /** Logical name (for logging). */
  name: string;
  /** Proxy prefix(es) this domain serves in-process — excluded from the router. */
  proxyPrefixes: string[];
  /** Mounts the domain plugin onto an `/api/v1`-scoped instance. */
  register: (
    scope: FastifyInstance,
    config: GatewayConfig,
    dependencies: DomainPluginDependencies,
  ) => Promise<void>;
}

/** Shared admissions offer fee + enrol hooks (staff accept + parent A2 accept). */
type AdmissionsStudentProfileInput = {
  tenantId: string;
  applicationId: string;
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  gender: string;
  guardianName: string;
  guardianPhone: string;
  guardianEmail: string | null;
};

/**
 * Materialize the applicant as a student master before creating a fee invoice.
 * A student record may legitimately predate enrollment; using applicationId as
 * the stable student id keeps the offer invoice and eventual enrollment bound
 * to the same person under the strict student foreign key.
 */
async function ensureAdmissionsStudentProfile(input: AdmissionsStudentProfileInput) {
  const repository = createStudentRepository();
  const existing = await repository.findById(input.applicationId, input.tenantId);
  if (existing) return existing;

  const guardianParts = input.guardianName.trim().split(/\s+/);
  const guardianFirst = guardianParts[0] ?? input.guardianName;
  const guardianLast = guardianParts.slice(1).join(' ') || guardianFirst;
  try {
    return await repository.create({
      id: input.applicationId,
      tenantId: input.tenantId,
      firstName: input.firstName,
      lastName: input.lastName,
      dateOfBirth: input.dateOfBirth,
      gender: input.gender,
      nationalId: null,
      nationality: null,
      contacts: [],
      guardians: [
        {
          id: input.applicationId,
          firstName: guardianFirst,
          lastName: guardianLast,
          relationship: 'guardian',
          contactPhone: input.guardianPhone,
          contactEmail: input.guardianEmail ?? undefined,
        },
      ],
      identityDocuments: [],
      customData: {
        admissionsApplicationId: input.applicationId,
        admissionsStatus: 'offered',
      },
    });
  } catch (error) {
    // Concurrent/retried offer sends converge on the application-derived id.
    const raced = await repository.findById(input.applicationId, input.tenantId);
    if (raced) return raced;
    throw error;
  }
}

/**
 * PRC-M018: without Postgres there is no advisory lock, so serialise
 * create-or-find per (tenant, application) in-process; concurrent offer calls
 * then observe the first invoice instead of each creating one.
 */
const offerInvoiceLocks = new Map<string, Promise<unknown>>();
async function withOfferInvoiceLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prior = offerInvoiceLocks.get(key) ?? Promise.resolve();
  const run = prior.catch(() => undefined).then(fn);
  offerInvoiceLocks.set(key, run);
  try {
    return await run;
  } finally {
    if (offerInvoiceLocks.get(key) === run) offerInvoiceLocks.delete(key);
  }
}

export function createOfferFeeInvoiceHook() {
  return async (
    input: AdmissionsStudentProfileInput & {
      offerId: string;
      feeAmount: number;
      feeCurrency: string;
    },
  ) => {
    const student = await ensureAdmissionsStudentProfile(input);
    const fees = new FeesService(createFeesRepository());
    const createOrFind = async () => {
      // PRC-L002: shared cents conversion rejects sub-cent / negative / non-finite amounts.
      const amountCents = offerFeeAmountCents(input.feeAmount);
      const currency = input.feeCurrency || 'INR';
      const existing = (await fees.listInvoicesForStudentIds(input.tenantId, [student.id])).find(
        (invoice) =>
          invoice.createdBy === 'admissions-offer' &&
          invoice.description === `Admission application ${input.applicationId}` &&
          invoice.status === 'open' &&
          invoice.amountCents === amountCents &&
          invoice.currency === currency,
      );
      if (existing) return { invoiceId: existing.id };

      const invoice = await fees.createInvoice(input.tenantId, 'admissions-offer', {
        studentId: student.id,
        title: `Admission offer fee — ${input.firstName} ${input.lastName}`,
        description: `Admission application ${input.applicationId}`,
        amountCents,
        currency,
      });
      return { invoiceId: invoice.id };
    };

    const pool = getSharedPgPool();
    if (!pool) {
      return withOfferInvoiceLock(
        `${input.tenantId}:admissions-offer:${input.applicationId}`,
        createOrFind,
      );
    }
    const lockClient = await pool.connect();
    try {
      await lockClient.query(`SELECT pg_advisory_lock(hashtext($1), hashtext($2))`, [
        input.tenantId,
        `admissions-offer:${input.applicationId}`,
      ]);
      return await createOrFind();
    } finally {
      await lockClient
        .query(`SELECT pg_advisory_unlock(hashtext($1), hashtext($2))`, [
          input.tenantId,
          `admissions-offer:${input.applicationId}`,
        ])
        .catch(() => undefined);
      lockClient.release();
    }
  };
}

/** PRC-M266: persist gradebook audit events to audit_log_entries when Postgres is configured. */
function gradebookAuditSink() {
  const pool = getSharedPgPool();
  if (!pool) return null;
  return async (entry: GradebookAuditEntry) => {
    await withPgTenant(pool, entry.tenantId, async (client) => {
      await appendAuditEntryOnClient(
        client,
        toCreateAuditLogInput({
          tenantId: entry.tenantId,
          entityType: entry.entityType,
          entityId: entry.entityId,
          operation: 'CREATE',
          userId: entry.actorId ?? 'unknown',
          userName: entry.actorId ?? 'unknown',
          ipAddress: 'unknown',
          afterValues: entry.details,
          metadata: {
            regulated: `gradebook.${entry.action}`,
            action: entry.action,
            gradebookAuditId: entry.id,
          },
          timestamp: new Date(entry.at),
        }),
      );
    });
  };
}

/**
 * PRC-M533: resolves the audit actor (userId/userName/ipAddress) for the parent-portal plugin's
 * same-transaction domain audit from the verified JWT on the request, matching how
 * fees-plugin.ts's getActorId/getActorDisplayName/request.ip pull the actor at the HTTP layer
 * (G-102 — never trust a client header). A request with no `sub` claim yields userId '' here;
 * every one of the 6 call sites this feeds requires an authenticated actor upstream (routes.ts's
 * requireActorId throws 401 first), so an empty userId is never actually persisted in practice.
 */
function parentPortalAuditActor(request: FastifyRequest): {
  userId: string;
  userName: string;
  ipAddress: string;
} {
  const user = (
    request as FastifyRequest & {
      user?: { sub?: string; displayName?: string; email?: string };
    }
  ).user;
  return {
    userId: user?.sub ?? '',
    userName: user?.displayName ?? user?.email ?? user?.sub ?? '',
    ipAddress: request.ip,
  };
}

/**
 * Owner decision (PR #548): admin-recorded (on-behalf) circular
 * acknowledgements are written to the hash-chained `audit_log_entries` with
 * the acting staff member, recipient, circular and reason. Null without a
 * shared Pg pool (in-memory dev) — the package keeps its in-process log.
 */
function circularAuditSink() {
  const pool = getSharedPgPool();
  if (!pool) return null;
  return async (event: CircularAuditEvent) => {
    await withPgTenant(pool, event.tenantId, async (client) => {
      await appendAuditEntryOnClient(
        client,
        toCreateAuditLogInput({
          tenantId: event.tenantId,
          entityType: 'circular_ack',
          entityId: event.resourceId,
          operation: 'UPDATE',
          userId: event.actorId,
          userName: event.actorId,
          ipAddress: 'unknown',
          afterValues: {
            circularId: event.resourceId,
            recipientId: event.recipientId,
            recordedBy: event.actorId,
            reason: event.reason,
            onBehalf: true,
          },
          metadata: {
            regulated: `communication.${event.action}`,
            action: event.action,
          },
          timestamp: event.at,
        }),
      );
    });
  };
}

/**
 * PRC-C002: decide whether an admission offer may be accepted, given the offer-fee invoice's
 * current status. A client-supplied paymentRef is NOT evidence of settlement — previously any
 * non-empty string caused a fabricated sandbox payment, letting a guardian accept without
 * paying. The invoice must already be genuinely paid (verified PSP/webhook settlement or a
 * staff-recorded receipt on the fee ledger). Extracted as a pure function so the decision is
 * directly unit-tested (see domain-plugins.test.ts) rather than only via an injected fake.
 */
export function assertOfferFeeInvoicePaid(invoiceStatus: string): void {
  if (invoiceStatus === 'paid') return;
  throw new BusinessRuleError(
    'Offer fee invoice must be paid through a verified payment before enrolment',
  );
}

/**
 * PRC-M327: the invoice used to accept an offer must be the server-raised
 * admissions invoice for that application, for exactly the offer fee.
 */
export function assertOfferFeeInvoiceMatchesOffer(
  invoice: {
    createdBy?: string | null;
    description?: string | null;
    amountCents: number;
    currency: string;
  },
  offer: { applicationId: string; expectedAmount: number; expectedCurrency: string },
): void {
  if (
    invoice.createdBy !== 'admissions-offer' ||
    invoice.description !== `Admission application ${offer.applicationId}` ||
    invoice.amountCents !== offerFeeAmountCents(offer.expectedAmount) ||
    invoice.currency !== (offer.expectedCurrency || 'INR')
  ) {
    throw new BusinessRuleError('Offer fee invoice does not match this offer');
  }
}
type OfferFeeInvoiceReader = Pick<FeesService, 'getInvoice'>;

const defaultOfferFeeInvoiceReader = (): OfferFeeInvoiceReader =>
  new FeesService(createFeesRepository());

export function assertOfferFeePaidHook(
  createReader: () => OfferFeeInvoiceReader = defaultOfferFeeInvoiceReader,
) {
  // PRC-H079 / PRC-C002: read-only verification. Payment is recorded only by the verified
  // PSP webhook / callback path; a client paymentRef is never payment proof. The reader is
  // read-only by type (getInvoice only), so this hook cannot record a payment.
  return async (input: {
    tenantId: string;
    invoiceId: string;
    applicationId: string;
    offerId: string;
    expectedAmount: number;
    expectedCurrency: string;
    paymentRef?: string | null;
  }) => {
    // paymentRef is intentionally ignored: it is not evidence of settlement.
    const invoice = await createReader().getInvoice(input.tenantId, input.invoiceId);
    // PRC-M327: the invoice must be the admissions invoice for THIS application
    // and match the offer fee exactly (no swapping in a cheaper/foreign invoice).
    assertOfferFeeInvoiceMatchesOffer(invoice, input);
    assertOfferFeeInvoicePaid(invoice.status);
  };
}

/**
 * PRC-H079: a staff-supplied offerFeeInvoiceId at offer creation must be this application's
 * own admissions offer-fee invoice (same identity markers as createOfferFeeInvoiceHook,
 * including the offer's amount and currency) and not void/written off. Unknown or foreign
 * invoices (getInvoice 404 under tenant RLS) or an invalid fee amount -> false.
 */
export function verifyOfferFeeInvoiceOwnershipHook(
  createReader: () => OfferFeeInvoiceReader = defaultOfferFeeInvoiceReader,
) {
  return async (input: {
    tenantId: string;
    applicationId: string;
    invoiceId: string;
    feeAmount: number;
    feeCurrency: string;
  }): Promise<boolean> => {
    let invoice: Awaited<ReturnType<OfferFeeInvoiceReader['getInvoice']>>;
    let amountCents: number;
    try {
      amountCents = offerFeeAmountCents(input.feeAmount);
      invoice = await createReader().getInvoice(input.tenantId, input.invoiceId);
    } catch {
      return false;
    }
    return (
      invoice.tenantId === input.tenantId &&
      invoice.createdBy === 'admissions-offer' &&
      invoice.description === `Admission application ${input.applicationId}` &&
      invoice.amountCents === amountCents &&
      invoice.currency === (input.feeCurrency || 'INR') &&
      invoice.status !== 'void' &&
      invoice.status !== 'written_off'
    );
  };
}

type OfferFeePaymentRefReader = Pick<FeesService, 'isRecordedPaymentRef'>;

/**
 * PRC-M535: a guardian paymentRef must name a succeeded payment recorded on the
 * offer's fee invoice in this tenant (payment id, PSP event key or receipt
 * number). Read-only; an unknown/foreign invoice (404 under tenant RLS) -> false.
 * PSP-side verification of the reference is not done here.
 */
export function verifyOfferFeePaymentRefHook(
  createReader: () => OfferFeePaymentRefReader = () => new FeesService(createFeesRepository()),
) {
  return async (input: {
    tenantId: string;
    invoiceId: string;
    paymentRef: string;
  }): Promise<boolean> => {
    try {
      return await createReader().isRecordedPaymentRef(
        input.tenantId,
        input.invoiceId,
        input.paymentRef,
      );
    } catch (error) {
      if (error instanceof NotFoundError) return false;
      throw error;
    }
  };
}

/**
 * PRC-M016 (DR35 retention schedule): an applicant who is not admitted keeps
 * their student master (with guardian PII) for 12 months after the offer
 * closes, then it is erased under dual control.
 */
export const ADMISSIONS_NOT_ADMITTED_RETENTION_MONTHS = 12;

export function admissionsRetainUntil(closedAt: Date): Date {
  const until = new Date(closedAt.getTime());
  until.setUTCMonth(until.getUTCMonth() + ADMISSIONS_NOT_ADMITTED_RETENTION_MONTHS);
  return until;
}

export function reconcileAdmissionsOfferResourcesHook(now: () => Date = () => new Date()) {
  return async (input: {
    tenantId: string;
    applicationId: string;
    invoiceId: string | null;
    status: 'declined' | 'expired';
  }) => {
    if (input.invoiceId) {
      const fees = new FeesService(createFeesRepository());
      const invoice = await fees.getInvoice(input.tenantId, input.invoiceId);
      const netCollected = await fees.getNetCollectedCents(input.tenantId, invoice.id);
      if (netCollected > 0) {
        throw new BusinessRuleError(
          `Admission offer has ${netCollected} cents of collected cash to refund before it can be ${input.status}`,
        );
      }
      if (invoice.status !== 'void') {
        await fees.voidInvoice(input.tenantId, invoice.id);
      }
    }

    const repository = createStudentRepository();
    const student = await repository.findById(input.applicationId, input.tenantId);
    if (student) {
      // PRC-M016: record when the offer closed and the DR35 erase-after date on the
      // applicant master, so the retention sweep can find lapsed applicants.
      const closedAt = now();
      await repository.update(student.id, input.tenantId, {
        customData: {
          ...student.customData,
          admissionsApplicationId: input.applicationId,
          admissionsStatus: input.status,
          admissionsClosedAt: closedAt.toISOString(),
          admissionsRetainUntil: admissionsRetainUntil(closedAt).toISOString(),
        },
      });
    }
  };
}

async function createAdmissionsEnrollment(
  input: AdmissionsStudentProfileInput & {
    institutionId: string;
    gradeId: string;
    classId?: string | null;
    academicPeriodId: string;
  },
): Promise<{ studentId: string; enrollmentId: string }> {
  const student = await ensureAdmissionsStudentProfile(input);
  const pool = getSharedPgPool();
  if (!pool) {
    throw new BusinessRuleError('Admissions enrollment requires PostgreSQL class placement');
  }

  try {
    return await withPgTenant(pool, input.tenantId, async (client) => {
      const classResult = await client.query(
        `SELECT c.id, c.capacity
           FROM classes c
           JOIN institutions i
             ON i.id = c.institution_id
            AND i.tenant_id = c.tenant_id
          WHERE c.tenant_id = $1::uuid
            AND c.institution_id = $2::uuid
            AND c.grade_id = $3::uuid
            AND c.academic_period_id = $4::uuid
            AND c.deleted_at IS NULL
            AND i.deleted_at IS NULL
            AND lower(i.status) = 'active'
            AND ($5::uuid IS NULL OR c.id = $5::uuid)
          ORDER BY c.created_at, c.id
          LIMIT 2
          FOR UPDATE OF c`,
        [
          input.tenantId,
          input.institutionId,
          input.gradeId,
          input.academicPeriodId,
          input.classId ?? null,
        ],
      );
      const classes = classResult.rows as Array<{ id: string; capacity: number | null }>;
      if (classes.length === 0) {
        throw new BusinessRuleError(
          'Admissions enrollment requires a valid class for the selected institution, grade, and period',
        );
      }
      if (classes.length > 1) {
        throw new BusinessRuleError(
          'Admissions enrollment requires classId when multiple placements are available',
        );
      }
      const selected = classes[0]!;
      const existingEnrollment = await client.query(
        `SELECT id, institution_id, grade_id, class_id
           FROM enrollments
          WHERE tenant_id = $1::uuid
            AND student_id = $2::uuid
            AND academic_period_id = $3::uuid
            AND status = 'ENROLLED'::enrollment_status
          LIMIT 1`,
        [input.tenantId, student.id, input.academicPeriodId],
      );
      const existing = existingEnrollment.rows[0] as
        | { id: string; institution_id: string; grade_id: string; class_id: string | null }
        | undefined;
      if (existing) {
        if (
          existing.institution_id === input.institutionId &&
          existing.grade_id === input.gradeId &&
          existing.class_id === selected.id
        ) {
          return { studentId: student.id, enrollmentId: String(existing.id) };
        }
        throw new ConflictError(
          'Student already has an active enrollment in a different class for this academic period',
        );
      }

      const capacity = await client.query(
        `SELECT count(*)::int AS enrolled
           FROM enrollments
          WHERE tenant_id = $1::uuid
            AND class_id = $2::uuid
            AND academic_period_id = $3::uuid
            AND status = 'ENROLLED'::enrollment_status`,
        [input.tenantId, selected.id, input.academicPeriodId],
      );
      if (
        selected.capacity != null &&
        Number((capacity.rows[0] as { enrolled: number }).enrolled) >= Number(selected.capacity)
      ) {
        throw new ConflictError('Selected class has no remaining enrollment capacity');
      }

      const counter = await client.query(
        `INSERT INTO student_admission_counters (tenant_id, last_value, updated_at)
         VALUES ($1::uuid, 1, now())
         ON CONFLICT (tenant_id) DO UPDATE
           SET last_value = student_admission_counters.last_value + 1,
               updated_at = now()
         RETURNING last_value`,
        [input.tenantId],
      );
      const seq = Number((counter.rows[0] as { last_value: number }).last_value);
      // PRC-L002: admission-number year and enrolment date follow the tenant's local calendar.
      const timeZone = await loadAdmissionsTimeZone(client, input.tenantId);
      const acceptedAt = new Date();
      const admissionNo = formatAdmissionNumber(acceptedAt, timeZone, seq);
      await client.query(
        `UPDATE students
            SET admission_number = $3::text,
                custom_data = COALESCE(custom_data, '{}'::jsonb) ||
                  jsonb_build_object(
                    'admissionNo', $3::text,
                    'admissionNumber', $3::text,
                    'admissionsApplicationId', $2::text,
                    'admissionsStatus', 'enrolled'
                  ),
                updated_at = now()
          WHERE id = $2::uuid AND tenant_id = $1::uuid`,
        [input.tenantId, student.id, admissionNo],
      );

      const enrolledAt = tenantLocalDate(acceptedAt, timeZone);
      await client.query(`SELECT set_config('app.enrollment_history_reason', $1, true)`, [
        'Admission offer accepted',
      ]);
      await client.query(`SELECT set_config('app.enrollment_history_effective_date', $1, true)`, [
        enrolledAt,
      ]);
      const enrollment = await client.query(
        `INSERT INTO enrollments (
           id, tenant_id, student_id, institution_id, grade_id, class_id,
           academic_period_id, status, enrolled_at
         ) VALUES (
           gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid,
           $6::uuid, 'ENROLLED'::enrollment_status, $7::date
         )
         RETURNING id`,
        [
          input.tenantId,
          student.id,
          input.institutionId,
          input.gradeId,
          selected.id,
          input.academicPeriodId,
          enrolledAt,
        ],
      );
      return {
        studentId: student.id,
        enrollmentId: String((enrollment.rows[0] as { id: string }).id),
      };
    });
  } catch (error) {
    if ((error as { code?: string }).code === '23505') {
      throw new ConflictError('Student already has an active enrollment for this academic period');
    }
    throw error;
  }
}

function createAdmissionsEnrolOnAccept() {
  return (
    input: AdmissionsStudentProfileInput & {
      institutionId: string;
      gradeId: string;
      classId?: string | null;
      academicPeriodId: string;
    },
  ) => createAdmissionsEnrollment(input);
}

/**
 * Domains served in-process. Domains NOT listed fall through to the
 * service-router, which proxies them to a standalone service (via SERVICE_ROUTES).
 */
const DOMAIN_REGISTRARS: DomainRegistrar[] = [
  {
    name: 'student',
    proxyPrefixes: ['/students', '/enrollments', '/transfers'],
    register: async (scope) => {
      // Prisma (+ optional Redis cache) when DATABASE_URL is set, else in-memory.
      // Reads RLS-safely via withTenantTransaction using the request's tenantId.
      // G-701: studentPlugin also mounts /enrollments and /students/import
      // (Pg enrollment repository on db/sql/001 + 021 when DATABASE_URL set).
      // G-914 360 routes share the /students prefix (photo, id-card, siblings,
      // consents, discipline, attendance-heatmap).
      // W2-JOB-06: durable import queue when QUEUE_BACKEND / RABBITMQ_URL set.
      // PRC-M013: when a shared Pg pool is available, give the student repository
      // a same-transaction audit port so a student PII mutation (update/delete)
      // writes its durable hash-chained audit row inside the mutation transaction
      // (via @proctira/backend-audit's appendAuditEntryOnClient on the mutation's
      // own client). A forced audit failure rolls the student change back, so no
      // unaudited durable student PII mutation can exist. Mirrors the staff
      // StaffTxnAuditPort / tenant-admin RolesTxnAuditPort.
      const studentTxnAuditPort: StudentTxnAuditPort | undefined = getSharedPgPool()
        ? {
            appendAuditInTxn: async (client, event) => {
              await appendAuditEntryOnClient(
                client as unknown as PgQueryable,
                toCreateAuditLogInput({
                  tenantId: event.tenantId,
                  entityType: event.entityType,
                  entityId: event.entityId,
                  operation: event.operation,
                  // PRC-L205: real caller; 'system'/0.0.0.0 only outside a request.
                  userId: event.actorId ?? 'system',
                  userName: event.actorId ?? 'system',
                  ipAddress: event.ipAddress ?? '0.0.0.0',
                  beforeValues: event.beforeValues,
                  afterValues: event.afterValues,
                  metadata: event.requestId
                    ? { ...event.metadata, requestId: event.requestId }
                    : event.metadata,
                }),
              );
            },
          }
        : undefined;
      const repository = createStudentRepository({ txnAuditPort: studentTxnAuditPort });
      const importHandle = await createStudentImportQueueFromEnv();
      if (importHandle) {
        scope.addHook('onClose', async () => {
          await importHandle.disconnect();
        });
      }
      // W1-SEC-06: legal-hold gate on student soft-delete / merge — shared store
      // with /privacy plugin + tenant lifecycle delete guard.
      const privacyService = new PrivacyService(sharedPrivacyRepository);
      // PRC-C010/C011: bind portal readers to the students they may see — guardians/parents to
      // their linked children (parent-portal child-link table, same source as fees/gradebook),
      // and a student to their own JWT subject. Without this, portal roles are denied.
      const studentParentRepo = createParentPortalRepository();
      await scope.register(studentPlugin, {
        repository,
        importQueue: importHandle?.importQueue,
        // PRC-H092: in-process consumer (dedicated connection) for queued imports.
        importWorkerQueue: importHandle?.createConsumerAdapter(),
        prefix: '/students',
        assertDestructiveDeleteAllowed: ({ tenantId, subjectId }) =>
          privacyService.assertDestructiveDeleteAllowed(tenantId, subjectId),
        studentBinding: {
          listReadableStudentIds: async (tenantId, actorUserId) => {
            // Guardians/parents → their linked children. A student's own-record read is served
            // by the student portal (JWT sub) and is tracked as a follow-up; the child-link
            // table is the authoritative ownership source here.
            const links = await studentParentRepo.listChildLinksForParent(tenantId, actorUserId);
            return links.map((link) => link.studentId);
          },
        },
        // PRC-M121: teachers see discipline only for students in sections they teach. Without a
        // database there is no section data, so teacher-only roles are denied (fail closed).
        teacherStudentScope: (() => {
          const pool = getSharedPgPool();
          return pool ? createPgTeacherStudentScope(pool) : undefined;
        })(),
        // AIT-T10-006: id-card PDF exports are read-audited in audit_log_entries.
        studentAccessAuditSink: domainAuditSink('student'),
      });
    },
  },
  {
    name: 'institution',
    // G-901: academics sub-domains (academic periods / grades / classes /
    // subjects / infrastructure) are served by the same plugin.
    proxyPrefixes: [
      '/institutions',
      '/areas',
      '/academic-periods',
      '/grades',
      '/classes',
      '/subjects',
      '/institution-subjects',
      '/infrastructure',
    ],
    register: async (scope, _config, dependencies) => {
      // Prisma (Postgres + RLS) when DATABASE_URL is set, else in-memory.
      // G-901: academics = Prisma (+ raw-pg infrastructure on db/sql/027) when
      // DATABASE_URL is set, else in-memory Prisma look-alike.
      const feesForRollover = new FeesService(createFeesRepository());
      // PRC-L320: timetable/LMS clone hooks are wired directly (no catch-and-zero
      // fallback) and reuse the SAME service instances the timetable/LMS domain
      // plugins mount, rather than constructing private copies.
      const timetableForRollover = sharedTimetableService(dependencies).service;
      const lmsForRollover = sharedLmsService(dependencies).service;
      const copyTimetable = (
        tenantId: string,
        _actorId: string,
        sourcePeriodId: string,
        targetPeriodId: string,
        options?: { dryRun?: boolean },
      ) =>
        timetableForRollover.cloneForAcademicPeriod(
          tenantId,
          sourcePeriodId,
          targetPeriodId,
          options,
        );
      const copyLmsAssignments = (
        tenantId: string,
        actorId: string,
        sourcePeriodId: string,
        targetPeriodId: string,
        options?: { dryRun?: boolean },
      ) =>
        lmsForRollover.cloneAssignmentsForPeriod(
          tenantId,
          actorId,
          sourcePeriodId,
          targetPeriodId,
          options,
        );
      const pgPool = getSharedPgPool();
      // PRC-L326 (owner decision 2026-11-21, fail-closed): deactivate/reactivate audit
      // rows are appended in the status-change transaction when a shared pool exists.
      const institutionTxnAuditPort = institutionStatusTxnAuditPort();
      await scope.register(institutionPlugin, {
        repository: createInstitutionRepository({ txnAuditPort: institutionTxnAuditPort }),
        // PRC-L323: deactivation is refused (409) while staff hold active assignments
        // at the school; staff_assignments is owned by the staff domain (Charter §32).
        countActiveStaffAssignments: (tenantId, institutionId) =>
          sharedAssignmentRepository().countActiveAtInstitution(tenantId, institutionId),
        areaHierarchyDb: createAreaHierarchyDb(),
        prefix: '/institutions',
        academics: true,
        rolloverExtras: {
          copyFeeStructures: (tenantId, actorId, sourcePeriodId, targetPeriodId, options) =>
            feesForRollover.cloneStructuresForPeriod(
              tenantId,
              actorId,
              sourcePeriodId,
              targetPeriodId,
              options,
            ),
          copyTimetable,
          copyLmsAssignments,
          // PRC-L318: replayed real runs return the stored summary (dry-runs use a
          // namespaced key, so they never consume the real run's key).
          findCompletedRolloverRun: pgPool
            ? async ({ tenantId, idempotencyKey }) =>
                withPgTenant(pgPool, tenantId, async (client) => {
                  const { rows } = await client.query(
                    `SELECT summary FROM academic_rollover_runs
                      WHERE tenant_id = $1::uuid AND idempotency_key = $2
                        AND dry_run = false AND status = 'completed'
                      LIMIT 1`,
                    [tenantId, idempotencyKey],
                  );
                  const row = rows[0] as { summary?: RolloverSummary } | undefined;
                  return row?.summary ?? null;
                })
            : undefined,
          // PRC-L318: claim-first ledger (insert `running` before executing, then
          // complete/fail). Needs the `running` status in the ledger CHECK, so it
          // is opt-in until that migration is applied everywhere.
          ...(pgPool && process.env['ROLLOVER_LEDGER_CLAIM_FIRST'] === 'true'
            ? createRolloverClaimHooks(pgPool)
            : {}),
          recordRolloverRun: pgPool
            ? async (input) => {
                await withPgTenant(pgPool, input.tenantId, async (client) => {
                  await client.query(
                    `INSERT INTO academic_rollover_runs (
                       id, tenant_id, source_period_id, target_period_id, actor_id,
                       dry_run, idempotency_key, request, summary, status
                     ) VALUES (
                       gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, $4,
                       $5, $6, $7::jsonb, $8::jsonb, $9
                     )
                     ON CONFLICT (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL
                     DO NOTHING`,
                    [
                      input.tenantId,
                      input.sourcePeriodId,
                      input.targetPeriodId,
                      input.actorId,
                      input.dryRun,
                      input.idempotencyKey,
                      JSON.stringify(input.request),
                      JSON.stringify(input.summary),
                      input.status,
                    ],
                  );
                });
              }
            : undefined,
        },
      });
      registerInstitutionDirectoryRoutes(scope);
      registerInstitutionOverviewRoutes(scope);
    },
  },
  {
    name: 'staff',
    proxyPrefixes: ['/staff'],
    register: async (scope) => {
      // Prisma (Postgres + RLS) when DATABASE_URL is set, else in-memory —
      // for both staff profiles and assignments.
      // PRC-M013: when a shared Pg pool is available, give the staff repository a
      // same-transaction audit port so a staff PII mutation (update/offboard/
      // delete) writes its durable hash-chained audit row inside the mutation
      // transaction (via @proctira/backend-audit's appendAuditEntryOnClient on
      // the mutation's own client). A forced audit failure rolls the staff
      // change back, so no unaudited durable staff mutation can exist. Mirrors
      // the PRC-L264 tenant-admin RolesTxnAuditPort.
      const staffTxnAuditPort: StaffTxnAuditPort | undefined = getSharedPgPool()
        ? {
            appendAuditInTxn: async (client, event) => {
              await appendAuditEntryOnClient(
                client as unknown as PgQueryable,
                toCreateAuditLogInput({
                  tenantId: event.tenantId,
                  entityType: event.entityType,
                  entityId: event.entityId,
                  operation: event.operation,
                  // PRC-L205: real caller; 'system'/0.0.0.0 only outside a request.
                  userId: event.actorId ?? 'system',
                  userName: event.actorId ?? 'system',
                  ipAddress: event.ipAddress ?? '0.0.0.0',
                  beforeValues: event.beforeValues,
                  afterValues: event.afterValues,
                  metadata: event.requestId
                    ? { ...event.metadata, requestId: event.requestId }
                    : event.metadata,
                }),
              );
            },
          }
        : undefined;
      await scope.register(staffPlugin, {
        repository: createStaffRepository({ txnAuditPort: staffTxnAuditPort }),
        assignmentRepository: sharedAssignmentRepository(),
        // PRC-M544: payroll runs, contracts, salary, leave decisions, offboarding, verification.
        // PRC-M013: staff update/offboard/delete are now audited in-transaction by
        // the repository; the service skips this post-hoc sink for those (only the
        // in-memory path without a port still uses it).
        auditSink: domainAuditSink('staff'),
        prefix: '/staff',
      });
    },
  },
  {
    name: 'attendance',
    proxyPrefixes: ['/attendance'],
    register: async (scope, _config, dependencies) => {
      // Prisma (Postgres + RLS) when DATABASE_URL is set, else in-memory.
      // PRC-H041: device OUT punches are classified in the tenant timezone
      // (default Asia/Kolkata) so IST dismissals are PRESENT, not EARLY_DEPARTURE.
      const attendanceTimeZone = createTenantTimeZoneResolver({
        sources: pgTenantTimeZoneSources(),
      });
      const attendanceRepository = createAttendanceRepository();
      // PRC-M496 settings; X2: the same store gives the absence-alert publisher the tenant's
      // opt-in template (`absenceAlertSmsTemplateId`, null = off).
      const attendanceSettingsStore = createAttendanceSettingsStore();
      const absenceAlertBus = dependencies.absenceAlerts;
      await scope.register(attendancePlugin, {
        repository: attendanceRepository,
        settingsStore: attendanceSettingsStore,
        // X2 (D-UFG-04): ABSENT-today marks publish to the absence-alert bus, off the write path.
        eventPublisher: absenceAlertBus
          ? createAbsenceAlertPublisher({
              bus: absenceAlertBus,
              settings: attendanceSettingsStore,
              log: {
                warn: (obj, msg) => scope.log.warn(obj, msg),
                info: (obj, msg) => scope.log.info(obj, msg),
              },
            })
          : undefined,
        // F2: a new absence-alert template must be an SMS template of the tenant (the check is
        // registered on the bus by the notification scope; without it nothing is accepted).
        ...(absenceAlertBus
          ? {
              validateAbsenceAlertTemplate: (tenantId: string, templateId: string) =>
                absenceAlertBus.isSmsTemplate(tenantId, templateId),
            }
          : {}),
        // PRC-M172 (Charter §32): teacher-only roles must own the class (active
        // staff_assignments row, staff.user_id link) to write its attendance.
        // staff_assignments/staff are owned by the staff service, so the lookup is injected
        // from the shared staff-assignment repository (same pattern as gradebook's
        // staffHasActiveAssignmentAt) rather than queried from inside attendance. Without a
        // membership lookup, production-like envs fail closed (503).
        classMembership: (tenantId, classId, principalIds) =>
          sharedAssignmentRepository().listActiveStaffIdsForClass(tenantId, classId, principalIds),
        punchConfig: {
          resolveTimeZone: (tenantId) => attendanceTimeZone(tenantId),
        },
        // PRC-M496: reuse the SAME resolver instance as punchConfig above
        // for date-validation "today" comparisons, rather than constructing
        // a second one.
        timeZone: (tenantId) => attendanceTimeZone(tenantId),
        // PRC-M173: leave approval skips EXCUSED writes on holiday/break calendar days.
        holidayLookup: createAttendanceHolidayLookup(getSharedPgPool()),
        prefix: '/attendance',
      });
      type HeatmapDay = { date: string; status: string };
      type HeatmapBinder = (source: {
        listStudentAttendanceInRange: (
          tenantId: string,
          studentId: string,
          startDate: string,
          endDate: string,
        ) => Promise<HeatmapDay[]>;
      }) => void;
      const bindHeatmap = bindAttendanceHeatmapSource as unknown as HeatmapBinder;
      const attendance = scope.attendanceService as unknown as {
        listStudentAttendanceInRange: (
          tenantId: string,
          studentId: string,
          startDate: string,
          endDate: string,
        ) => Promise<Array<{ date: string; status: unknown }>>;
      };
      bindHeatmap({
        listStudentAttendanceInRange: async (tenantId, studentId, startDate, endDate) => {
          const rows = await attendance.listStudentAttendanceInRange(
            tenantId,
            studentId,
            startDate,
            endDate,
          );
          return rows.map((row) => ({ date: row.date, status: String(row.status) }));
        },
      });
    },
  },
  {
    name: 'examination',
    proxyPrefixes: ['/examinations'],
    register: async (scope) => {
      // Prisma (Postgres + RLS) when DATABASE_URL is set, else in-memory.
      const examOpsStore = createExamOpsStore();
      // W2-JOB-04: transactional outbox + relay when QUEUE_BACKEND / RABBITMQ_URL set.
      const documentOutboxHandle = await createDocumentOutboxFromEnv();
      if (documentOutboxHandle) {
        scope.addHook('onClose', async () => {
          await documentOutboxHandle.disconnect();
        });
      }
      await scope.register(examinationPlugin, {
        repository: createExaminationRepository(),
        resultRepository: createResultRepository(),
        documentRepository: createDocumentRepository({}, examOpsStore),
        // G-902: document routes (/documents/generate, /documents/jobs) only
        // register when a PdfGenerator is supplied.
        pdfGenerator: new SimplePdfGenerator(),
        outboxStore: documentOutboxHandle?.outboxStore,
        examOpsStore,
        prefix: '/examinations',
        // PRC-L104: exam calendar-date rules run in the tenant's configured timezone.
        timeZone: createTenantTimeZoneResolver({ sources: pgTenantTimeZoneSources() }),
      });
    },
  },
  {
    name: 'assessment',
    // The assessment plugin mounts under its own native prefixes
    // (/grading-schemes, /assessment-items, /outcomes, /results, ...), so the
    // legacy '/assessments' proxy is superseded and excluded.
    proxyPrefixes: ['/assessments'],
    register: async (scope) => {
      // Prisma (Postgres + RLS) when DATABASE_URL is set, else in-memory.
      // G-210: report-card factories use pg `024` when DATABASE_URL is set.
      // Durable board HTML report cards also live at `/gradebook/report-cards`.
      // W2-JOB-02: durable queue publisher when QUEUE_BACKEND / RABBITMQ_URL set.
      const reportCardQueueHandle = await createReportCardPublisherFromEnv();
      const assessmentParentRepo = createParentPortalRepository();
      if (reportCardQueueHandle) {
        scope.addHook('onClose', async () => {
          await reportCardQueueHandle.disconnect();
        });
      }
      await scope.register(assessmentPlugin, {
        gradingSchemeRepository: createGradingSchemeRepository(),
        assessmentItemRepository: createAssessmentItemRepository(),
        outcomeRepository: createOutcomeRepository(),
        resultRepository: createAssessmentResultRepository(),
        reportCardTemplateRepository: createReportCardTemplateRepository(),
        teacherCommentRepository: createTeacherCommentRepository(),
        institutionBrandingRepository: createInstitutionBrandingRepository(),
        reportCardJobRepository: createReportCardJobRepository(),
        taskQueuePublisher: reportCardQueueHandle?.publisher,
        // PRC-H039: in-process consumer so queued jobs reach 'completed'.
        reportCardWorkerQueue: reportCardQueueHandle?.createConsumerAdapter(),
        // PRC-M495: score before/after, scheme/item changes, report-card generate/download.
        auditSink: domainAuditSink('assessment'),
        // PRC-M160 / PRC-L274: teacher-only roles write only for subjects they teach and read
        // a student's assessment data only when they teach that student (staff.user_id ->
        // section_meetings / sections -> section_enrollments). No pool: production fails closed.
        teachingScope: sharedTeachingScopeDirectory(),
        // PRC-L274: families download only their own cards — guardians/parents through the
        // parent portal's custody-filtered children (active link + household custody, no
        // blocks_all_access restriction), a student through their own student record.
        portalBinding: createAssessmentPortalBinding(
          assessmentParentRepo,
          async (tenantId, learnerUserId) =>
            (await sharedTeachingScopeDirectory()?.studentIdsForLearner(tenantId, learnerUserId)) ??
            [],
        ),
      });
    },
  },
  {
    name: 'timetable',
    proxyPrefixes: ['/timetable'],
    register: async (scope, _config, dependencies) => {
      // Raw pg against 003_sis_timetable_schedule_schema.sql when DATABASE_URL
      // is set; in-memory otherwise. No Prisma on this path.
      // PRC-L320: mount the shared instance (also used by institution rollover).
      const shared = sharedTimetableService(dependencies);
      await scope.register(timetablePlugin, {
        repository: shared.repository,
        // PRC-M101 staff-institution check is wired into the shared service.
        service: shared.service,
        prefix: '/timetable',
      });
      // AIT-T12-008: id + names of the school's staff for the grid (teachers have no staff grant).
      registerTimetableStaffNamesRoutes(scope);
    },
  },
  {
    name: 'gradebook',
    proxyPrefixes: ['/gradebook'],
    register: async (scope) => {
      // Raw pg against 003/004 gradebook tables when DATABASE_URL is set;
      // in-memory otherwise. No Prisma on this path.
      // PRC-C006: bind portal readers (guardian/parent) to their linked children so portal
      // gradebook reads are self-scoped, not fail-closed. Uses the same child-link source as
      // the fees parentBinding. A student reading their own grades is served via the guardian
      // link table when present; direct student-self resolution is a tracked follow-up.
      const gradebookParentRepo = createParentPortalRepository();
      const gradebookRepository = createGradebookRepository();
      await scope.register(gradebookPlugin, {
        repository: gradebookRepository,
        // PRC-H066: grade writes are scoped to the section. Teacher-only roles must be the
        // section's primary/meeting teacher (staff.user_id link) AND hold an active
        // staff_assignments row at the section's school (same source as the PRC-M101 timetable
        // check); every entry/submit needs the student enrolled in the section. Without a
        // membership lookup, production-like envs fail closed (503).
        sectionMembership: isGradebookSectionMembership(gradebookRepository)
          ? gradebookRepository
          : null,
        staffHasActiveAssignmentAt: (tenantId, staffId, institutionId) =>
          sharedAssignmentRepository().hasActiveAssignmentAt(staffId, tenantId, institutionId),
        prefix: '/gradebook',
        // PRC-M266: transcript / board-export / report-card audit events go to the shared,
        // hash-chained audit log (durable across restarts). No pool -> in-process only (dev).
        auditSink: gradebookAuditSink(),
        studentBinding: {
          listReadableStudentIds: async (tenantId, actorUserId) => {
            const links = await gradebookParentRepo.listChildLinksForParent(tenantId, actorUserId);
            return links.map((link) => link.studentId);
          },
        },
      });
    },
  },
  {
    name: 'curriculum',
    proxyPrefixes: ['/curriculum'],
    register: async (scope) => {
      // Raw pg against 033_curriculum_schema.sql when DATABASE_URL is set;
      // in-memory otherwise. No Prisma on this path.
      await scope.register(curriculumPlugin, {
        store: createCurriculumStore(),
        prefix: '/curriculum',
        // PRC-M194: teacher-only roles write units / lesson plans / coverage / outcomes only
        // for subjects they teach (active section_meetings.subject_id). No pool: production
        // fails closed.
        teachingScope: sharedTeachingScopeDirectory(),
      });
    },
  },
  {
    name: 'lms',
    proxyPrefixes: ['/lms'],
    register: async (scope, _config, dependencies) => {
      // G-801/G-802/G-915: Pg when DATABASE_URL (026 + 038); else in-memory.
      // PRC-L320: mount the shared instance (also used by institution rollover).
      const shared = sharedLmsService(dependencies);
      await scope.register(lmsPlugin, {
        repository: shared.repository,
        service: shared.service,
        prefix: '/lms',
      });
    },
  },
  {
    name: 'scholarship',
    proxyPrefixes: ['/scholarships'],
    register: async (scope) => {
      // Pg when DATABASE_URL (db/sql/016_scholarships_schema.sql); else in-memory.
      const repository = createScholarshipRepository();
      mountedScholarshipRepository = repository;
      // G-705: demo rows only when explicitly requested or in dev/test without
      // a database; never seed into a production Postgres.
      if (shouldSeedDemoData()) {
        await seedScholarshipDemoData(repository);
      }
      const feesForScholarships = new FeesService(createFeesRepository());
      const documentStore = isPgScholarshipEnabled() ? createScholarshipDocumentStore() : undefined;
      const resolveLinkedStudentIds = isPgScholarshipEnabled()
        ? linkedStudentIdsForParent
        : undefined;
      // PRC-L344: single-use download links are enforced through shared Redis (REDIS_URL) so
      // they hold across replicas. Every served download writes one hash-chained access row
      // through the scholarship document store (PRC-M353) before any bytes are sent.
      let downloadReplayRedis: RedisLikeForDownloadReplay | undefined;
      const scholarshipRedisUrl = process.env['REDIS_URL']?.trim();
      if (scholarshipRedisUrl) {
        const { default: Redis } = await import('ioredis');
        const redis = new Redis(scholarshipRedisUrl, {
          maxRetriesPerRequest: 3,
          lazyConnect: true,
        });
        downloadReplayRedis = redis;
        scope.addHook('onClose', async () => {
          await redis.quit();
        });
      }
      const downloadReplayGuard = createScholarshipDownloadReplayGuard({
        redis: downloadReplayRedis,
        NODE_ENV: process.env['NODE_ENV'],
      });
      await scope.register(scholarshipPlugin, {
        downloadReplayGuard,
        repository,
        prefix: '/scholarships',
        documentStore,
        resolveLinkedStudentIds,
        // PRC-H030: with Postgres, applicants must be real students of the tenant.
        applicantExists: isPgScholarshipEnabled()
          ? async (tenantId: string, studentId: string) =>
              (await createStudentRepository().findById(studentId, tenantId)) !== null
          : undefined,
        serviceOptions: {
          // PRC-M348: eligibility.maxAge is checked against the student record's date of birth.
          applicantDateOfBirth: isPgScholarshipEnabled()
            ? async (tenantId: string, studentId: string) =>
                (await createStudentRepository().findById(studentId, tenantId))?.dateOfBirth ?? null
            : undefined,
          // PRC-H084: status + outbox row in one txn; hooks delivered/retried from the outbox.
          feeOutbox: createScholarshipFeeOutbox(),
          // PRC-M349: application windows open and close on the school's (tenant) calendar day.
          timeZone: createTenantTimeZoneResolver({ sources: pgTenantTimeZoneSources() }),
          onDisbursementPaid: async (input) => {
            // W2-FIN-08: prefer reconciled amountCents from scholarship domain.
            const amountCents = input.amountCents ?? majorUnitsToCents(input.amount);
            if (amountCents <= 0) return;
            await feesForScholarships.applyScholarshipNetting(
              input.tenantId,
              'scholarship-netting',
              {
                studentId: input.applicantId,
                disbursementId: input.disbursementId,
                amountCents,
                currency: input.currency,
              },
              // PRC-L306: netting audit is written inside the netting money transaction.
              buildSystemMoneyAuditSink(input.tenantId, {
                userId: 'scholarship-netting',
                source: 'scholarship.disbursement.paid',
              }),
            );
          },
          onDisbursementReversed: async (input) => {
            await feesForScholarships.reverseScholarshipNetting(
              input.tenantId,
              'scholarship-netting',
              { disbursementId: input.disbursementId },
              buildSystemMoneyAuditSink(input.tenantId, {
                userId: 'scholarship-netting',
                source: 'scholarship.disbursement.reversed',
              }),
            );
          },
        },
      });
      await scope.register(parentScholarshipPlugin, {
        repository,
        prefix: '/parent-portal/scholarships',
        documentStore,
        resolveLinkedStudentIds,
        downloadReplayGuard,
      });
    },
  },
  {
    name: 'health',
    proxyPrefixes: ['/health'],
    register: async (scope) => {
      // Postgres counselling + PHI + special-needs + nurse incidents when
      // DATABASE_URL is set (raw pg — SQL 002 + 012 + 017 + 046); else memory.
      // UI aggregates merge seed + live counselling writes for list sync.
      // W1-SEC-04 / G-711: production requires KMS envelope (or explicit stub/opt-out).
      // Inject AWS KMS (or ALLOW_PHI_KMS_STUB local-stub) — createPhiEnvelopeProvider
      // fail-closes when PHI_ENVELOPE_PROVIDER=kms without a client.
      assertPhiEnvelopeConfigured();
      const phiKmsClient = await createPhiKmsClientFromEnv();
      await ensurePhiEnvelopeProvider(process.env, { kmsClient: phiKmsClient });
      const repository = createHealthRepository();
      await scope.register(healthUiPlugin, {
        // G-705: production serves only live repository rows; the demo seed is
        // limited to dev/test or explicit SEED_DEMO_DATA=1.
        seed: shouldSeedDemoData()
          ? createHealthUiSeed()
          : { records: [], specialNeeds: [], counselling: [], screenings: [] },
        repository,
      });
      await scope.register(healthPlugin, {
        repository,
        prefix: '/health',
      });
    },
  },
  {
    name: 'insights',
    proxyPrefixes: ['/reports', '/data-warehouse'],
    register: async (scope) => {
      // Board rollup + DW indicators/import/map (G-209 / G-809). Catalogue
      // generate / schedules / dashboards are backend-report (G-909).
      await scope.register(insightsUiPlugin);
    },
  },
  {
    name: 'report',
    proxyPrefixes: ['/reports'],
    register: async (scope) => {
      // UAT-SEC-001 / PRC-L340: generate, download, download-denied and schedule events go
      // to the keyed audit_log_entries chain (no-op only without a shared pool).
      await scope.register(reportCataloguePlugin, {
        audit: reportCatalogueAuditPort(),
        // PRC-L145: schedule hours and monthly days are the school's (tenant) local ones.
        timeZone: createTenantTimeZoneResolver({ sources: pgTenantTimeZoneSources() }),
      });
    },
  },
  {
    name: 'etl',
    proxyPrefixes: ['/pipelines'],
    register: async (scope) => {
      // Wave 10 Option C — unpark ETL. PG document store when DATABASE_URL (046).
      const repository = createPipelineRepository();
      // PRC-L098: with a queue configured, pipeline events and retries-exhausted
      // alerts go through the transactional outbox + relay instead of process memory.
      const outboxHandle = await createDocumentOutboxFromEnv();
      if (outboxHandle) {
        scope.addHook('onClose', async () => {
          await outboxHandle.disconnect();
        });
      }
      // PRC-L302: pipeline mutations and settled runs write durable keyed-chain audit rows.
      const auditSink = etlAuditSink();
      await scope.register(etlPlugin, {
        repository,
        config: {
          defaultRetryPolicy: { maxRetries: 3, backoffMs: 1000 },
          ...(auditSink ? { auditSink } : {}),
          ...(outboxHandle
            ? {
                eventPublisher: new OutboxPipelineEventPublisher(outboxHandle.outboxStore),
                adminNotifier: new OutboxAdminNotifier(outboxHandle.outboxStore),
              }
            : {}),
        },
        prefix: '/pipelines',
      });
    },
  },
  {
    name: 'platform-admin',
    proxyPrefixes: [
      '/tenants',
      '/plugins',
      '/break-glass',
      '/plans',
      '/themes',
      '/platform',
      '/audit',
    ],
    register: async (scope) => {
      // Prefer live gateway responses for Platform Admin Console clients.
      await scope.register(platformAdminUiPlugin);
    },
  },
  {
    name: 'workflow',
    proxyPrefixes: ['/workflows'],
    register: async (scope) => {
      // Redesign UI aggregates (definitions / instances / approvals) keep the
      // `/workflows/*` shapes App Router pages expect, but since G-924 they are
      // served by the real engine (same repositories as `/workflow-engine`), so
      // there is one workflow store and one audited transition path.
      const { repository, persistence } = workflowRepositories();
      await scope.register(workflowUiPlugin, {
        store: new EngineBackedWorkflowUiStore(
          repository,
          new WorkflowService(repository),
          persistence === 'postgres' ? 'postgres' : 'memory',
        ),
      });
    },
  },
  {
    name: 'workflow-engine',
    proxyPrefixes: ['/workflow-engine'],
    register: async (scope) => {
      // G-715: real @proctira/backend-workflow engine (definitions, instances,
      // transitions + audit, cases). Pg on db/sql/025 when DATABASE_URL is set.
      // P1-WF: durable escalation publisher when QUEUE_BACKEND / RABBITMQ_URL set.
      const { repository, caseRepository } = workflowRepositories();
      const escalationHandle = await createEscalationPublisherFromEnv();
      if (escalationHandle) {
        scope.addHook('onClose', async () => {
          await escalationHandle.disconnect();
        });
      }
      await scope.register(workflowPlugin, {
        repository,
        caseRepository,
        escalationPublisher: escalationHandle?.publisher,
        // PRC-H110: in-process escalation consumer (dedicated connection).
        escalationWorkerQueue: escalationHandle?.createConsumerAdapter(),
        prefix: '/workflow-engine',
      });
    },
  },
  {
    name: 'tenant-admin',
    proxyPrefixes: ['/tenant', '/scim'],
    register: async (scope) => {
      // G-910: tenant-scoped roles/users/settings for the web /admin console.
      // Postgres (control_plane_documents, RLS) when DATABASE_URL, else in-memory.
      // PRC-L264: when a shared Pg pool is available, give the roles repository a
      // same-transaction audit port so the high-risk role/user audit row is
      // written inside the mutation transaction (via @proctira/backend-audit's
      // appendAuditEntryOnClient on the repository's client). This replaces the
      // removed browser-emitted audit and closes the post-hoc atomicity gap.
      const tenantAdminTxnAuditPort: RolesTxnAuditPort | undefined = getSharedPgPool()
        ? {
            appendAuditInTxn: async (client, event) => {
              await appendAuditEntryOnClient(
                client as unknown as PgQueryable,
                toCreateAuditLogInput({
                  tenantId: event.tenantId,
                  entityType: event.entityType,
                  entityId: event.entityId,
                  operation: event.operation,
                  // PRC-L205: real caller; 'system'/0.0.0.0 only outside a request.
                  userId: event.actorId ?? 'system',
                  userName: event.actorId ?? 'system',
                  ipAddress: event.ipAddress ?? '0.0.0.0',
                  beforeValues: event.beforeValues,
                  afterValues: event.afterValues,
                  metadata: event.requestId
                    ? { ...event.metadata, requestId: event.requestId }
                    : event.metadata,
                }),
              );
            },
          }
        : undefined;
      await scope.register(tenantAdminPlugin, {
        prefix: '/tenant',
        txnAuditPort: tenantAdminTxnAuditPort,
        onAudit: async (event) => {
          // PRC-H101: a role edit must change gateway allow/deny promptly. Drop the
          // cached custom roles for this tenant so the next request reloads them.
          if (event.entityType === 'role') invalidateTenantCustomRoles(event.tenantId);
          // PRC-L264: when the durable audit row was already written in the
          // mutation transaction (Postgres repository), do NOT write a second
          // post-hoc row — only the side effect above runs. The post-hoc
          // durable write stays for the in-memory path.
          if (event.metadata?.auditPersistedInTxn) return;
          const auditService = (
            scope as unknown as {
              auditService?: { recordAudit: (input: Record<string, unknown>) => Promise<unknown> };
            }
          ).auditService;
          // PRC-M466: a missing sink is a failed write, not a silent no-op.
          if (!auditService) throw new Error('auditService is not registered');
          await auditService.recordAudit({
            tenantId: event.tenantId,
            entityType: event.entityType,
            entityId: event.entityId,
            operation: event.operation,
            // PRC-L205: real caller from the tenant admin request context; 'system' / 0.0.0.0
            // only for events raised outside an authenticated request.
            userId: event.actorId ?? 'system',
            userName: event.actorId ?? 'system',
            ipAddress: event.ipAddress ?? '0.0.0.0',
            beforeValues: event.beforeValues,
            afterValues: event.afterValues,
            metadata: event.requestId
              ? { ...event.metadata, requestId: event.requestId }
              : event.metadata,
          });
        },
      });
    },
  },
  {
    name: 'notification',
    proxyPrefixes: ['/notifications'],
    register: async (scope, _config, dependencies) => {
      // In-memory notification records + prefs/devices (PG when DATABASE_URL).
      // W2-JOB-01: durable delivery publisher when QUEUE_BACKEND / RABBITMQ_URL set.
      const { repository, prefsStore } = createNotificationStack();
      const deliveryHandle = await createNotificationDeliveryPublisherFromEnv();
      if (deliveryHandle) {
        scope.addHook('onClose', async () => {
          await deliveryHandle.disconnect();
        });
      }
      await scope.register(notificationPlugin, {
        repository,
        prefsStore,
        // PR A T1.8: live email/SMS address resolved contacts, never the user id.
        // UAT X2: phone from the staff / guardian contact phone on file (E.164 or none).
        contactResolver: createRecipientContactsFromEnv(process.env, {
          warn: (obj, msg) => scope.log.warn(obj, msg),
        }).contactResolver,
        queuePublisher: deliveryHandle?.publisher,
        // g7_platform-003: dedicated consumer adapter so the plugin starts the retry/delivery
        // worker (onReady/onClose). Without this, published retries are never consumed.
        deliveryWorkerQueue: deliveryHandle?.createConsumerAdapter(),
        // PRC-M310: quiet-hours HH:MM are the school's wall-clock times.
        timeZone: createTenantTimeZoneResolver({ sources: pgTenantTimeZoneSources() }),
        prefix: '/notifications',
      });
      // PRC-M600: the rule engine runs only for events on NOTIFICATION_RULE_EVENTS
      // (owner-approved list; empty by default, so nothing new is sent).
      const allowedRuleEvents = ruleEventAllowListFromEnv(process.env);
      if (dependencies.mutationEvents && allowedRuleEvents.size > 0) {
        const ruleConsumer = createNotificationRuleConsumer({
          service: scope.notificationService,
          allowedEvents: allowedRuleEvents,
          logger: { warn: (obj, msg) => scope.log.warn(obj, msg) },
        });
        dependencies.mutationEvents.subscribe((event) => ruleConsumer.handle(event));
      }
      // X2 (D-UFG-04): absence-alert SMS to the student's actively linked guardians. The
      // guardian's attendance-SMS opt-out and quiet hours apply inside send (PRC-M310); the
      // phone comes from the contact resolver above (E.164, fail-closed, never logged).
      if (dependencies.absenceAlerts) {
        const absenceAlertConsumer = createAbsenceAlertConsumer({
          send: (tenantId, input) => scope.notificationService.send(tenantId, input),
          sources: pgAbsenceAlertSources(),
          // F1: one SMS per student per day (ABSENT, PRESENT, ABSENT sends once).
          sentMarkers: dependencies.absenceAlerts.sentMarkers,
          log: {
            warn: (obj, msg) => scope.log.warn(obj, msg),
            info: (obj, msg) => scope.log.info(obj, msg),
          },
        });
        dependencies.absenceAlerts.subscribe((alert) => absenceAlertConsumer(alert));
        // F2: PUT /attendance/settings accepts only an SMS template of the same tenant
        // (the template lookup is tenant-scoped, so a foreign id is not found).
        dependencies.absenceAlerts.setTemplateCheck(async (tenantId, templateId) => {
          try {
            return (
              (await scope.notificationService.getTemplate(tenantId, templateId)).channel === 'sms'
            );
          } catch (error) {
            if (error instanceof NotFoundError) return false;
            throw error;
          }
        });
      }
    },
  },
  {
    name: 'transport',
    proxyPrefixes: ['/transport'],
    register: async (scope) => {
      // Pg when DATABASE_URL (db/sql/006 + 045_transport_ops_schema.sql); else in-memory.
      // G-920: GPS ingest + live map, trip attendance, alerts, fees via FeesService (G-903).
      const repository = createTransportRepository();
      const feesService = new FeesService(createFeesRepository());
      await scope.register(transportPlugin, {
        repository,
        feesService: {
          createFeeStructure: (tenantId, actorId, input) =>
            feesService.createFeeStructure(tenantId, actorId, input),
          createInvoice: (tenantId, actorId, input) =>
            feesService.createInvoice(tenantId, actorId, input),
          bulkInvoiceClass: (tenantId, actorId, input) =>
            feesService.bulkInvoiceClass(tenantId, actorId, input),
        },
        // PRC-M440: alert schedule HH:MM and the default trip date use the school's timezone.
        timeZone: createTenantTimeZoneResolver({ sources: pgTenantTimeZoneSources() }),
        prefix: '/transport',
      });
    },
  },
  {
    name: 'communication',
    proxyPrefixes: ['/communication'],
    register: async (scope) => {
      // Pg when DATABASE_URL (db/sql/007_communication_schema.sql); else in-memory.
      // G-604: sandbox delivery adapter + local audit trail on send/dispatch.
      const repository = createCommunicationRepository();
      const commsParentRepo = createParentPortalRepository();
      await scope.register(communicationPlugin, {
        repository,
        deliveryAdapter: createDeliveryAdapterFromEnv(),
        prefix: '/communication',
        // Owner decision (PR #548): durable audit for admin on-behalf acks.
        circularAuditSink: circularAuditSink(),
        // PRC-M190 (DR42): circular `roles` audiences expand to staff users only.
        staffRecipients: createStaffRecipientPort(),
        // PRC-M188: guardians may acknowledge circulars only for linked students.
        recipientBinding: {
          listLinkedRecipientIds: async (tenantId, actorId) => {
            const links = await commsParentRepo.listChildLinksForParent(tenantId, actorId);
            return links.map((link) => link.studentId);
          },
        },
      });
    },
  },
  {
    name: 'hostel',
    proxyPrefixes: ['/hostel'],
    register: async (scope) => {
      // Pg when DATABASE_URL (db/sql/008 + 040_hostel_ops_schema.sql); else in-memory.
      // G-921: allocation invoices post to fees ledger via shared FeesService.
      const repository = createHostelRepository();
      const feesService = new FeesService(createFeesRepository());
      await scope.register(hostelPlugin, {
        repository,
        feesLedger: {
          postAllocationInvoice: async (tenantId, actorId, input) => {
            const invoice = await feesService.createInvoice(tenantId, actorId, {
              studentId: input.studentId,
              title: input.title,
              description: input.description,
              amountCents: input.amountCents,
              currency: input.currency,
            });
            return {
              id: invoice.id,
              studentId: invoice.studentId,
              title: invoice.title,
              amountCents: invoice.amountCents,
              currency: invoice.currency,
              status: invoice.status,
            };
          },
        },
        // PRC-L317: bed assignments, leave decisions, gate passes, visitors, fee structures.
        auditSink: domainAuditSink('hostel'),
        prefix: '/hostel',
      });
      // AIT-T12-006: minimal resident picker read for the warden (no student grant, H-D2).
      registerStudentPickerRoutes(scope, 'hostel');
    },
  },
  {
    name: 'fees',
    proxyPrefixes: ['/fees'],
    register: async (scope) => {
      // Pg when DATABASE_URL (db/sql/010 + 011_fees_finance_schema.sql + 031); else in-memory.
      // Payment adapter from env (sandbox unless fees run live with Razorpay config).
      // PR A T1.7: the signed Razorpay webhook is mounted only when fees run live with
      // the full Razorpay config (resolveRazorpayWebhookConfig); otherwise no route.
      // Registered before library so fines can share createFeesRepository().
      const repository = createFeesRepository();
      const parentRepo = createParentPortalRepository();
      const razorpayWebhook = resolveRazorpayWebhookConfig(process.env);
      await scope.register(feesPlugin, {
        repository,
        prefix: '/fees',
        ...(razorpayWebhook ? { razorpayWebhook } : {}),
        // AIT-T06-004/005: dues and overdue follow the school's (tenant) calendar day.
        timeZone: createTenantTimeZoneResolver({ sources: pgTenantTimeZoneSources() }),
        scholarshipDisbursements: createScholarshipDisbursementLookup(scholarshipRepositoryForFees),
        parentBinding: {
          listLinkedStudentIds: async (tenantId, parentUserId) => {
            const links = await parentRepo.listChildLinksForParent(tenantId, parentUserId);
            return links.map((link) => link.studentId);
          },
          isLinked: (tenantId, parentUserId, studentId) =>
            parentRepo.hasActiveLink(tenantId, parentUserId, studentId),
        },
      });
      // AIT-T12-004: minimal student picker read for the bursar (no student grant, F-D3).
      registerStudentPickerRoutes(scope, 'fees');
    },
  },
  {
    name: 'library',
    proxyPrefixes: ['/library'],
    register: async (scope) => {
      // Pg when DATABASE_URL (db/sql/009 + 039_library_ops_schema.sql); else in-memory.
      // G-603: fines post to fees ledger via shared createFeesRepository().
      const repository = createLibraryRepository();
      const feesService = new FeesService(createFeesRepository());
      // G-916: parent/guardian OPAC reads of loans/holds are bound to linked children;
      // students are pinned to their own students row. Staff principals are unaffected.
      const libraryParentRepo = createParentPortalRepository();
      // AIT-T11-008: loans/holds are keyed by students.id, so a student's JWT subject is
      // resolved through the PRC-H075 identity link the student portal uses.
      const libraryStudentIdentity = createAcademicVisibilityStore();
      await scope.register(libraryPlugin, {
        repository,
        patronBinding: {
          isLinked: (tenantId, parentUserId, studentId) =>
            libraryParentRepo.hasActiveLink(tenantId, parentUserId, studentId),
          resolveOwnStudentId: (tenantId, subject) =>
            libraryStudentIdentity.resolveStudentId(tenantId, subject),
        },
        feesLedger: {
          postFineInvoice: async (tenantId, actorId, input) => {
            const invoice = await feesService.createInvoice(tenantId, actorId, {
              studentId: input.studentId,
              title: input.title,
              description: input.description,
              amountCents: input.amountCents,
              currency: input.currency,
              dueAt: input.dueAt,
            });
            return {
              id: invoice.id,
              studentId: invoice.studentId,
              title: invoice.title,
              amountCents: invoice.amountCents,
              currency: invoice.currency,
              status: invoice.status,
            };
          },
          // PRC-H025: marking a library fine paid settles its fee-ledger invoice
          // so the student's dues clear. Idempotency key makes a repeat mark-paid
          // a safe replay rather than a double payment.
          settleFineInvoice: async (tenantId, actorId, input) => {
            const { invoice, idempotent } = await feesService.recordPayment(tenantId, actorId, {
              invoiceId: input.invoiceId,
              amountCents: input.amountCents,
              reference: input.reference,
              idempotencyKey: `library-fine-settle:${input.invoiceId}`,
            });
            return { invoiceId: invoice.id, status: invoice.status, alreadySettled: idempotent };
          },
        },
        // PRC-L129 (DR39): 3 / 10 item loan limits (DEFAULT_LOAN_LIMITS); with Postgres the
        // borrowing student must be a student of the tenant before a copy is claimed.
        serviceOptions: {
          studentExists: isPgLibraryEnabled()
            ? async (tenantId: string, studentId: string) =>
                (await createStudentRepository().findById(studentId, tenantId)) !== null
            : undefined,
        },
      });
      // AIT-T12-005: minimal borrower picker read for the librarian (no student grant).
      registerStudentPickerRoutes(scope, 'library');
    },
  },
  {
    name: 'parent-portal',
    proxyPrefixes: ['/parent-portal', '/student-portal'],
    register: async (scope) => {
      const repository = createParentPortalRepository();
      // A2: same pipeline store + fee/enrol hooks as staff admissions so parent
      // accept enrols against durable offers (PG when DATABASE_URL).
      // PRC-L142: the same pipeline + CRM store instances as the registration mount, so
      // in-memory (no DATABASE_URL) parents see the offers staff make.
      const shared = sharedAdmissionsStores();
      const pipelineService = new AdmissionsPipelineService(
        shared.pipelineStore,
        createRegistrationRepository(),
        createAdmissionsEnrolOnAccept(),
        createOfferFeeInvoiceHook(),
        assertOfferFeePaidHook(),
        shared.crmStore,
        reconcileAdmissionsOfferResourcesHook(),
        verifyOfferFeeInvoiceOwnershipHook(),
        undefined,
        verifyOfferFeePaymentRefHook(),
      );
      await scope.register(parentPortalPlugin, {
        repository,
        feesService: new FeesService(createFeesRepository()),
        admissionsOffers: {
          listGuardianOffers: (tenantId, guardianEmail) =>
            pipelineService.listGuardianOffers(tenantId, guardianEmail),
          acceptOfferForGuardian: (tenantId, offerId, guardianEmail, input) =>
            pipelineService.acceptOfferForGuardian(tenantId, offerId, guardianEmail, input),
        },
        prefix: '/parent-portal',
        studentPrefix: '/student-portal',
        // PRC-M533: same-transaction domain audit actor for the 6 regulated parent-portal
        // mutation call sites (consent decide/withdraw/supersede, link create, invoice void,
        // payment record — the non-fees-ledger fallback branches only). Mirrors how
        // fees-plugin.ts's buildPaymentAuditBinder/buildMoneyAuditSink pull the actor from the
        // Fastify request, wired here at the gateway registration site per this FEAT's step 6.
        auditActor: parentPortalAuditActor,
      });
    },
  },
  {
    name: 'registration',
    proxyPrefixes: ['/registrations', '/admissions'],
    register: async (scope, _config, dependencies) => {
      // Pg when DATABASE_URL (014 waitlist/interview + 034 enquiry/merit/offer); else in-memory.
      const repository = createRegistrationRepository();
      const { crmStore, pipelineStore } = sharedAdmissionsStores();
      // W1-SEC-05: Redis when REDIS_URL (shared across replicas); else in-memory
      // only when assertInMemoryFallbackAllowed permits (never production).
      const sessionStore = createRegistrationSessionStore();
      // NEW-g4_apps_auth-006: durable object storage for admission document
      // bytes (S3/MinIO via @proctira/storage) when configured. When unset the
      // registration service fails closed in production for uploads with
      // content (503) and only accepts metadata-less uploads outside production.
      const storageAdapterConfig = buildStorageAdapterConfig(readStorageEnv());
      const documentStorage = storageAdapterConfig
        ? createRegistrationDocumentStorage(createStorageAdapter(storageAdapterConfig))
        : undefined;
      await scope.register(registrationPlugin, {
        repository,
        sessionStore,
        crmStore,
        pipelineStore,
        documentStorage,
        prefix: '/registrations',
        admissionsPrefix: '/admissions',
        publicTenantResolver: dependencies.publicTenantResolver,
        createOfferFeeInvoice: createOfferFeeInvoiceHook(),
        assertOfferFeePaid: assertOfferFeePaidHook(),
        reconcileOfferResources: reconcileAdmissionsOfferResourcesHook(),
        verifyOfferFeeInvoiceOwnership: verifyOfferFeeInvoiceOwnershipHook(),
        enrolOnAccept: createAdmissionsEnrolOnAccept(),
      });
    },
  },
  {
    name: 'developer',
    proxyPrefixes: ['/developer'],
    register: async (scope) => {
      // G-607 / W1-ARCH-01: AuthZ via gateway RBAC. When DATABASE_URL is set every
      // developer-portal surface is Postgres-backed (HybridDeveloperPortalRepository):
      // API keys (055), accounts/webhooks/deliveries (089), submissions/listings (132),
      // sandboxes/ratings/docs/analytics (134). Without it, production refuses the
      // memory fallback (fail-closed); memory is dev/test only (PRC-L097).
      // W2-JOB-07: durable webhook delivery publisher when QUEUE_BACKEND / RABBITMQ_URL set.
      // W1-SEC-08: inject webhook nonce replay store (Redis when REDIS_URL set) so
      // POST /developer/webhooks/verify is fail-closed for skew + replay.
      await ensureDeveloperPortalPersistence();
      // PRC-M211: envelope-encrypted signing secrets (113) — mandatory signing, fail closed.
      const webhookSigningSecrets = await createWebhookSigningSecretsFromEnv(process.env, {
        warn: (message) => scope.log.warn(message),
      });
      const webhookDelivery = await createWebhookDeliveryPublisherFromEnv();
      if (webhookDelivery) {
        scope.addHook('onClose', async () => {
          await webhookDelivery.disconnect();
        });
      }

      let webhookReplayRedis: RedisLikeForReplay | undefined;
      const redisUrl = process.env['REDIS_URL']?.trim();
      if (redisUrl) {
        const { default: Redis } = await import('ioredis');
        const redis = new Redis(redisUrl, {
          maxRetriesPerRequest: 3,
          lazyConnect: true,
        });
        webhookReplayRedis = redis;
        scope.addHook('onClose', async () => {
          await redis.quit();
        });
      }
      const webhookReplayStore = createWebhookReplayStoreFromEnv({
        NODE_ENV: process.env['NODE_ENV'],
        redis: webhookReplayRedis,
      });

      await scope.register(developerPortalPlugin, {
        repository: createDeveloperPortalRepository(),
        deliveryPublisher: webhookDelivery?.publisher,
        // PRC-H046: in-process delivery consumer + opt-in event fan-out
        // (WEBHOOK_FANOUT_EVENTS=student.enrolled,... ; empty → no fan-out).
        deliveryWorkerQueue: webhookDelivery?.createConsumerAdapter(),
        fanOutEvents: webhookDelivery
          ? parseWebhookFanOutEvents(process.env['WEBHOOK_FANOUT_EVENTS'])
          : [],
        createFanOutQueue: webhookDelivery
          ? () => webhookDelivery.createConsumerAdapter()
          : undefined,
        replayStore: webhookReplayStore,
        signingSecretResolver: webhookSigningSecrets,
        prefix: '/developer',
      });
    },
  },
  {
    name: 'privacy',
    proxyPrefixes: ['/privacy'],
    register: async (scope) => {
      // W1-ARCH-05 / W1-SEC-06: compose privacy HTTP. Shared createPrivacyRepository()
      // with student/tenant destructive gates (Pg when DATABASE_URL; else shared memory).
      // Durable anonymization/offboard publishers when QUEUE_BACKEND / RABBITMQ_URL set.
      const queueHandle = await createPrivacyQueuePublishersFromEnv();
      if (queueHandle) {
        scope.addHook('onClose', async () => {
          await queueHandle.disconnect();
        });
      }
      // PRC-H077: real per-domain anonymizers + tenant wipe on Postgres. Without
      // a pool, erasure/offboard stay 'not implemented' (501) — never faked.
      const privacyPool = getSharedPgPool();
      const financeHealthMode = readFinanceHealthErasureMode();
      // PRC-M013 (Topic 5 Option A — PII export / privacy): erasure state
      // transitions write their audit row in the SAME transaction as the state
      // change (via @proctira/backend-audit's appendAuditEntryOnClient on the
      // mutation's own client). A forced audit failure rolls the transition
      // back, so no unaudited durable erasure-lifecycle mutation can exist.
      // Mirrors the staff/student/tenant-admin txn-audit ports.
      const privacyTxnAuditPort: PrivacyTxnAuditPort | undefined = privacyPool
        ? {
            appendAuditInTxn: async (client, event) => {
              await appendAuditEntryOnClient(
                client as unknown as PgQueryable,
                toCreateAuditLogInput({
                  tenantId: event.tenantId,
                  entityType: event.entityType,
                  entityId: event.entityId,
                  operation: event.operation,
                  // PRC-L205: real caller; 'system'/0.0.0.0 only outside a request.
                  userId: event.actorId ?? 'system',
                  userName: event.actorId ?? 'system',
                  ipAddress: event.ipAddress ?? '0.0.0.0',
                  beforeValues: event.beforeValues,
                  afterValues: event.afterValues,
                  metadata: event.requestId
                    ? { ...event.metadata, requestId: event.requestId }
                    : event.metadata,
                }),
              );
            },
          }
        : undefined;
      // PRC-M013: the /privacy HTTP path uses a repository that carries the
      // txn-audit port so erasure transitions audit atomically; the shared
      // destructive-delete gate keeps the port-less repository.
      const privacyHttpRepository = privacyTxnAuditPort
        ? createPrivacyRepository({ txnAuditPort: privacyTxnAuditPort })
        : sharedPrivacyRepository;
      await scope.register(privacyPlugin, {
        repository: privacyHttpRepository,
        prefix: '/privacy',
        ...(privacyPool
          ? {
              anonymizer: new PgDomainSubjectAnonymizer(privacyPool, { financeHealthMode }),
              tenantWipeExecutor: new PgTenantWipeExecutor(privacyPool, { financeHealthMode }),
              // NEW-g7_platform-006: wire the correction applier so approved DSAR rectifications
              // actually write to the owning domain. Fail-closed per domain: a subject type with
              // no applier exposes no correctable fields and is rejected before any write.
              correctionApplier: new CompositeCorrectionApplier({
                student: createStudentCorrectionApplier(privacyPool),
                staff: createStaffCorrectionApplier(privacyPool),
                employee: createStaffCorrectionApplier(privacyPool),
                teacher: createStaffCorrectionApplier(privacyPool),
              }),
            }
          : {}),
        // PRC-M323: privacy lifecycle writes land in the platform audit trail.
        audit: {
          record: async (event) => {
            const auditService = (
              scope as unknown as {
                auditService?: {
                  recordAudit: (input: Record<string, unknown>) => Promise<unknown>;
                };
              }
            ).auditService;
            if (!auditService) {
              scope.log.warn(
                { entityType: event.entityType, entityId: event.entityId },
                'privacy audit event dropped: auditService not registered',
              );
              return;
            }
            await auditService.recordAudit({ ...event });
          },
        },
        anonymizationPublisher: queueHandle?.anonymizationPublisher,
        offboardPublisher: queueHandle?.offboardPublisher,
        // PRC-H078: in-process consumers (dedicated connections) for both job types.
        anonymizationWorkerQueue: queueHandle?.createConsumerAdapter(),
        offboardWorkerQueue: queueHandle?.createConsumerAdapter(),
      });
      // AIT-T10-008: D5 communication-log retention (COMMUNICATION_RETENTION_MONTHS, default
      // 18), daily; opt out with COMMUNICATION_RETENTION_SCHEDULER=0 as for audit retention.
      if (
        privacyPool &&
        process.env.COMMUNICATION_RETENTION_SCHEDULER !== '0' &&
        process.env.NODE_ENV !== 'test'
      ) {
        const communicationRetention = createCommunicationRetentionScheduler({
          pool: privacyPool,
          intervalMs: Number(process.env.COMMUNICATION_RETENTION_INTERVAL_MS) || undefined,
          logger: scope.log,
        });
        scope.addHook('onReady', async () => communicationRetention.start());
        scope.addHook('onClose', async () => communicationRetention.stop());
      }
      // AIT-T10-009: D5 consent-record retention (CONSENT_RETENTION_YEARS after the
      // relationship ends, default 3), daily; opt out with CONSENT_RETENTION_SCHEDULER=0.
      if (
        privacyPool &&
        process.env.CONSENT_RETENTION_SCHEDULER !== '0' &&
        process.env.NODE_ENV !== 'test'
      ) {
        const consentRetention = createConsentRetentionScheduler({
          pool: privacyPool,
          intervalMs: Number(process.env.CONSENT_RETENTION_INTERVAL_MS) || undefined,
          logger: scope.log,
        });
        scope.addHook('onReady', async () => consentRetention.start());
        scope.addHook('onClose', async () => consentRetention.stop());
      }
      // PRC-M212: webhook delivery payloads are cleared after WEBHOOK_PAYLOAD_RETENTION_DAYS
      // (default 90; delivery metadata kept), daily; opt out with
      // WEBHOOK_PAYLOAD_RETENTION_SCHEDULER=0.
      if (
        privacyPool &&
        process.env.WEBHOOK_PAYLOAD_RETENTION_SCHEDULER !== '0' &&
        process.env.NODE_ENV !== 'test'
      ) {
        const webhookPayloadRetention = createWebhookPayloadRetentionScheduler({
          pool: privacyPool,
          intervalMs: Number(process.env.WEBHOOK_PAYLOAD_RETENTION_INTERVAL_MS) || undefined,
          logger: scope.log,
        });
        scope.addHook('onReady', async () => webhookPayloadRetention.start());
        scope.addHook('onClose', async () => webhookPayloadRetention.stop());
      }
    },
  },
];

/**
 * Logical names of in-process domain registrars (G-003 mount matrix).
 * Keep in sync with `mount-matrix.ts` / `docs/audits/GATEWAY_MOUNT_MATRIX.md`.
 */
export const DOMAIN_REGISTRAR_NAMES: readonly string[] = DOMAIN_REGISTRARS.map(
  (domain) => domain.name,
);

/**
 * W1-ARCH-06 — live composition snapshot (name + proxy prefixes) from the
 * executable registrar table. Prefer this over scraping `domain-plugins.ts`.
 */
export interface DomainRegistrarComposition {
  readonly name: string;
  readonly proxyPrefixes: readonly string[];
}

export const DOMAIN_REGISTRAR_COMPOSITION: readonly DomainRegistrarComposition[] =
  DOMAIN_REGISTRARS.map((domain) => ({
    name: domain.name,
    proxyPrefixes: domain.proxyPrefixes,
  }));

/**
 * Registers all in-process domain plugins and returns the proxy prefixes
 * handled, so the caller can exclude them from the proxy router.
 */
export async function registerDomainPlugins(
  app: FastifyInstance,
  config: GatewayConfig,
  versionPrefix = '/api/v1',
  dependencies: DomainPluginDependencies,
): Promise<string[]> {
  const handled: string[] = [];

  for (const domain of DOMAIN_REGISTRARS) {
    // Encapsulate each domain under the version prefix so its routes resolve at
    // `/api/v1<prefix>` while inheriting the root auth + tenant hooks.
    await app.register(
      async (scope) => {
        await domain.register(scope, config, dependencies);
      },
      { prefix: versionPrefix },
    );
    handled.push(...domain.proxyPrefixes);
    app.log.info({ domain: domain.name }, 'Registered in-process domain plugin');
  }

  return handled;
}

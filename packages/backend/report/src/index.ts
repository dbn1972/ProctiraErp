/**
 * @proctira/backend-report - report catalogue service (G-909).
 *
 * The gateway mounts `reportCataloguePlugin`: catalogue CSV/XLSX/PDF artefacts,
 * cadence schedules with an in-process scheduler, and role dashboards.
 *
 * PRC-L488 (topic 15, owner-approved 2026-10-27): the legacy report engine
 * (reportPlugin, ReportService, registerReportRoutes, the in-memory job
 * repository and its standalone lab server) had no gateway consumer and was
 * retired.
 */

export { reportCataloguePlugin } from './catalogue-plugin.js';
export type { ReportCataloguePluginOptions } from './catalogue-plugin.js';
export { CatalogueService } from './catalogue-service.js';
export { createReportStore, resetSharedReportStoreForTests } from './create-report-store.js';
export { InMemoryReportStore } from './report-store.js';
export {
  InMemoryReportBlobStore,
  ReportBlobReadError,
  createReportBlobStore,
  createS3ReportBlobStore,
} from './blob-store.js';
export type { ReportBlobStore, ReportBlobStoreLog, S3BlobStoreAdapter } from './blob-store.js';
export { computeNextRunAt, createReportScheduler } from './scheduler.js';
export { REPORT_CATALOGUE, resolveReportKey } from './catalogue.js';
export type { CatalogueReportKey, CatalogueReportFormat, CatalogueEntry } from './catalogue.js';
export { registerCatalogueRoutes } from './catalogue-routes.js';
export { sha256Hex } from './generators.js';
// PR-B7: the payroll returns (backend-staff) reuse the formula-guarded writers.
export { csvSafeText, escapeCsv } from './generators.js';
export { buildXlsx } from './xlsx-writer.js';
export {
  createReportDownloadToken,
  isReportDownloadSigningKeyMissingError,
  prepareReportDownloadSigningAtStartup,
  REPORT_DOWNLOAD_SIGNING_KEY_MISSING_MESSAGE,
  ReportDownloadSigningKeyMissingError,
  resetDevReportDownloadSigningForTests,
  verifyReportDownloadToken,
} from './signed-download.js';
export { buildRoleDashboard, inferDashboardRole } from './dashboards.js';
export type { DashboardRole, RoleDashboard } from './dashboards.js';

export {
  EmailScheduleDelivery,
  InMemoryScheduleDelivery,
  NoopScheduleDelivery,
  ScheduleDeliveryError,
} from './schedule-delivery.js';
export type {
  EmailScheduleDeliveryOptions,
  ScheduleDeliveryOutcome,
  ScheduleDeliveryPort,
  ScheduleDeliveryRequest,
  ScheduleEmailSender,
} from './schedule-delivery.js';
export { REPORT_SCHEDULE_LEASE_MS, REPORT_SCHEDULE_RETRY_MS } from './catalogue-service.js';

// PRC-L340: report audit event emission (field names, not PHI values).
export { NoopReportAuditPort, RecordingReportAuditPort } from './report-audit.js';
export type { ReportAuditAction, ReportAuditEvent, ReportAuditPort } from './report-audit.js';

// Statutory program PR-A: statutory report registry, access and labels.
export {
  getStatutoryDefinition,
  isStatutoryReportKey,
  listStatutoryDefinitions,
  STATUTORY_REPORTS,
} from './statutory/registry.js';
export { canAccessStatutoryReport, entitledStatutoryKeys } from './statutory/access.js';
export {
  formatStatusLabel,
  NEEDS_CA_LABEL,
  UNVERIFIED_FORMAT_LABEL,
} from './statutory/format-source.js';
export type { FormatSource, FormatStatus } from './statutory/format-source.js';
export { STATUTORY_REPORT_KEYS } from './statutory/types.js';
export type {
  StatutoryDefinition,
  StatutoryOutput,
  StatutoryReportKey,
} from './statutory/types.js';
export { registerStatutoryRoutes } from './statutory/routes.js';

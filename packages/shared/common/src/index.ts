/**
 * @proctira/common - Shared types, interfaces, constants, schemas, and exceptions
 * for the ProctiraERP Unified Platform.
 */

// Interfaces
export type {
  PaginationOptions,
  PaginatedResult,
  FieldError,
  ApiError,
} from './interfaces/index.js';

// Schemas
export { FieldErrorSchema, ApiErrorSchema } from './schemas/index.js';
export type { FieldErrorType, ApiErrorType } from './schemas/index.js';

// Constants & Enums
export {
  EntityStatus,
  ErrorCode,
  EnrollmentStatus,
  AttendanceStatus,
  WorkflowStateType,
  PAGINATION_DEFAULTS,
  ERROR_CODE_REGISTRY,
  getErrorCodeDefinition,
  applyDeprecationHeaders,
  defaultSunsetDate,
} from './constants/index.js';
export type { ErrorCodeDefinition, DeprecationPolicy } from './constants/index.js';

// Exceptions
export {
  AppError,
  ValidationError,
  ConflictError,
  NotFoundError,
  BusinessRuleError,
  ForbiddenError,
  UnauthenticatedError,
} from './exceptions/index.js';

// PRC-H004: canonical school-scope rule (gateway hook + per-handler record checks)
export {
  BOARD_TENANT_ADMIN_ROLE_IDS,
  assertInstitutionInScope,
  isBoardOrTenantAdminPrincipal,
  isSchoolBoundPrincipal,
  principalInstitutions,
  principalRoleIds,
} from './institution-scope.js';
export type { InstitutionScopePrincipal } from './institution-scope.js';
// G-104 / PRC-M395: canonical platform-admin role ids (gateway + domain packages)
export { PLATFORM_ADMIN_ROLE_IDS, hasPlatformAdminRole } from './platform-admin-roles.js';
// D36: reserved platform audit tenant (db/sql/360, 361)
export {
  PLATFORM_AUDIT_TENANT_ID,
  PLATFORM_TENANT_CLAIM,
  isPlatformAuditTenantId,
  isPlatformPrincipalTenant,
  auditTenantIdForClaim,
} from './platform-audit-tenant.js';
// Utilities
export { CircuitBreaker, CircuitState, CircuitBreakerError } from './circuit-breaker.js';
export type { CircuitBreakerOptions } from './circuit-breaker.js';

export {
  majorUnitsToCents,
  centsToMajorUnits,
  assertMajorMatchesCents,
  pgIntegerCents,
  pgOptionalIntegerCents,
  pgNumericMajorToCents,
  majorUnitsNumberFromCents,
} from './money/cents.js';
export type { MajorUnitsToCentsOptions } from './money/cents.js';

// Decision D1: canonical currency model (ISO-4217 + integer minor units, default INR,
// per-COUNTRY resolution seeded India→INR; no per-tenant currency).
export {
  DEFAULT_CURRENCY,
  assertIso4217Code,
  currencyForCountry,
  isIso4217Code,
} from './money/currency.js';

// W1-ARCH-08: fail-closed production provider mode (sandbox opt-in only)
export {
  readProviderModeEnv,
  resolveProviderDeliveryMode,
  isSandboxProvidersExplicitlyAllowed,
  providerModeVariableForDomain,
} from './provider-mode-policy.js';
export type { ProviderDeliveryMode, ProviderModeEnv } from './provider-mode-policy.js';
// PR A T1.1: provider API base-URL overrides (UAT emulators), fail closed in production
export {
  isProviderEmulatorOverride,
  ProviderBaseUrlOverrideRefused,
  resolveProviderApiBaseUrl,
} from './provider-base-url-policy.js';

// PRC-L579: shared NODE_ENV interpretation for fail-closed guards
export { isProductionLike, isProductionNodeEnv, normalizeNodeEnv } from './node-env.js';

// W1-ARCH-07: ordered SIGINT/SIGTERM shutdown (HTTP → resources → exit)
export {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  registerGracefulShutdown,
  resolveShutdownTimeoutMs,
  runShutdownSteps,
} from './graceful-shutdown.js';
export type {
  GracefulShutdownHandle,
  GracefulShutdownLogger,
  RegisterGracefulShutdownOptions,
  ShutdownStep,
} from './graceful-shutdown.js';

// Topic 12 / PRC-M008: the one attendance-rate formula (day level, LATE attended, EXCUSED out)
export {
  attendanceDayCredit,
  attendanceDayRollupSql,
  attendanceDayTotals,
  attendanceMarkCredit,
  attendanceMarkCreditSql,
  attendanceRateFromMarks,
  attendanceRatePercent,
} from './attendance-rate.js';
export type { AttendanceDayTotals, AttendanceMark } from './attendance-rate.js';
// Server-only SSRF-safe fetch lives at `@proctira/common/safe-fetch` (imports node:dns);
// keep it out of this entry so browser bundles (apps/web) never pull Node builtins.

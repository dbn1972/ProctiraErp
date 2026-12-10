/**
 * @proctira/backend-install - Install/Bootstrap Service
 *
 * Manages first-run configuration and adapter validation for the
 * ProctiraERP Unified Platform. Provides a step-by-step configuration
 * flow (CDN → Database → Storage → Cache → Queue) with connectivity
 * testing and all-or-nothing bootstrap semantics.
 *
 * Features:
 * - Fastify plugin with REST routes for bootstrap configuration
 * - Step-by-step ordered configuration flow
 * - Adapter validation and connectivity testing
 * - All-or-nothing bootstrap (prevents partial invalid initialization)
 * - Bootstrap run persistence (install_bootstrap_runs table)
 * - Health check aggregation for all configured adapters
 *
 * Charter: Section 17 (First-Run Configuration)
 */

// Core service
export { InstallServiceImpl } from './install-service';
export type {
  InstallServiceDependencies,
  ConnectivityTester,
  InstallAuditSink,
} from './install-service';
export { DEFAULT_CONNECTIVITY_TIMEOUT_MS } from './install-service';

// Fastify plugin
export { installPlugin } from './install-plugin';
export type { InstallPluginOptions } from './install-plugin';

// Security helpers
export {
  INSTALL_TOKEN_HEADER,
  MIN_INSTALL_TOKEN_LENGTH,
  createInstallTokenFailureLimiter,
  enforceInstallToken,
  installTokenMatches,
  requireInstallToken,
  resolveInstallToken,
  statusForInstallResult,
} from './install-security';
export type { InstallTokenFailureLimiter, InstallTokenGateOptions } from './install-security';

// PRC-L568: SSRF endpoint policy
export {
  createEndpointPolicy,
  isAlwaysBlockedAddress,
  parseAllowedEndpointHosts,
} from './endpoint-policy';
export type { EndpointPolicy, EndpointPolicyOptions, ResolveHost } from './endpoint-policy';
// Store
export {
  InMemoryBootstrapStore,
  DatabaseBootstrapStore,
  createPgBootstrapStore,
} from './bootstrap-store';
// PRC-M626: adapter secret redaction
export { REDACTED, redactAdapterConfigs } from './secret-redaction';
export type { InstallSecretSink } from './secret-redaction';
export type { BootstrapStore } from './bootstrap-store';

// Validators
export {
  CdnValidator,
  DatabaseValidator,
  StorageValidator,
  CacheValidator,
  QueueValidator,
} from './adapter-validators';
export type { AdapterValidator } from './adapter-validators';

// Types
export type {
  InstallService,
  BootstrapStatus,
  BootstrapResult,
  ValidationResult,
  AggregatedHealth,
  AdapterHealth,
  AdapterStatus,
  BootstrapStep,
  BootstrapRunRecord,
  InstallAuditEvent,
  InstallRequestContext,
  CdnConfigInput,
  DatabaseConfigInput,
  StorageConfigInput,
  CacheConfigInput,
  QueueConfigInput,
} from './types';

export {
  BOOTSTRAP_STEPS,
  CdnConfigSchema,
  DatabaseConfigSchema,
  StorageConfigSchema,
  CacheConfigSchema,
  QueueConfigSchema,
} from './types';

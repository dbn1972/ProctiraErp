/**
 * Plugin sandbox contract types: the resource quota and execution context a
 * sandboxed plugin receives.
 *
 * Moved here from the retired `@proctira/backend-plugin` package (topic 15 and
 * PRC-M604, owner decision 2026-11-21). The sandbox runtime was deleted with
 * the package; only these SDK-facing types were kept.
 */

/**
 * Resource quota configuration for a sandboxed plugin execution.
 */
export interface ResourceQuota {
  /** Maximum memory in bytes (default: 64MB) */
  maxMemoryBytes: number;
  /** Maximum CPU time in milliseconds (default: 5000ms) */
  maxCpuTimeMs: number;
  /** Maximum execution wall-clock time in milliseconds (default: 30000ms) */
  maxWallTimeMs: number;
  /** Allowed network hosts (empty = no network access) */
  allowedNetworkHosts: string[];
  /** Maximum number of network requests per execution (default: 10) */
  maxNetworkRequests: number;
}

/**
 * Execution context passed to the sandboxed plugin code.
 * Provides tenant-scoped data access and approved APIs.
 */
export interface SandboxExecutionContext {
  /** The tenant ID this execution is scoped to */
  tenantId: string;
  /** The plugin ID being executed */
  pluginId: string;
  /** The install ID for this tenant */
  installId: string;
  /** Permissions granted to this plugin */
  grantedPermissions: string[];
  /** Configuration provided by the tenant */
  configuration: Record<string, unknown>;
  /** Correlation ID for tracing */
  correlationId: string;
}

/**
 * Plugin manifest schema: the contract between a plugin and the platform.
 *
 * Moved here from the retired `@proctira/backend-plugin` package (topic 15 and
 * PRC-M604, owner decision 2026-11-21). Only the contract the SDK uses was
 * kept; the plugin service, routes, repositories, extension-point registry
 * and sandbox runtime were deleted with the package.
 */
import { Type, type Static } from '@sinclair/typebox';

// ─── Plugin Manifest Schema ───────────────────────────────────────────────────

/**
 * Semver pattern: major.minor.patch with optional pre-release
 */
const SemverSchema = Type.String({
  pattern: '^\\d+\\.\\d+\\.\\d+(-[a-zA-Z0-9.]+)?$',
  description: 'Semantic version (e.g., 1.0.0, 2.1.0-beta.1)',
});

/**
 * Semver range pattern for compatibility (e.g., ">=1.0.0 <2.0.0", "^1.2.0", "~1.0.0")
 */
const SemverRangeSchema = Type.String({
  minLength: 1,
  maxLength: 100,
  description: 'Semver range for product version compatibility',
});

/**
 * Tenant scope behavior: isolated (per-tenant data) or shared (cross-tenant)
 */
export const TenantScopeBehaviorSchema = Type.Union([
  Type.Literal('isolated'),
  Type.Literal('shared'),
]);

/**
 * Plugin manifest as declared by the plugin author.
 * This is the core contract between a plugin and the platform.
 */
export const PluginManifestSchema = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 128, pattern: '^[a-z0-9-]+$' }),
  owner: Type.String({ minLength: 1, maxLength: 255 }),
  version: SemverSchema,
  supportedProductVersions: SemverRangeSchema,
  requiredPermissions: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { minItems: 0 }),
  requiredExtensionPoints: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
    minItems: 0,
  }),
  configSchema: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  runtimeDependencies: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { minItems: 0 }),
  tenantScopeBehavior: TenantScopeBehaviorSchema,
  auditBehavior: Type.String({ minLength: 1, maxLength: 500 }),
});

export type PluginManifest = Static<typeof PluginManifestSchema>;

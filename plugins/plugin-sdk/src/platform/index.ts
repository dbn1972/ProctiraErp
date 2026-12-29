/**
 * Platform plugin contract used by the SDK: extension-point types, the
 * built-in extension point / UI slot / event catalogue, the manifest schema
 * and the sandbox contract types.
 *
 * Moved from the retired `@proctira/backend-plugin` package (topic 15 and
 * PRC-M604, owner decision 2026-11-21).
 */
export type {
  StabilityRating,
  HookType,
  ExtensionPointDefinition,
  HookContext,
  HookResult,
  HookValidationError,
  HookHandler,
  HookRegistration,
  UISlotLocation,
  UISlotDefinition,
  UISlotRegistration,
  ApprovedEvent,
  EventSubscriptionDefinition,
  EventSubscription,
  DomainEventPayload,
  EventHandler,
} from './extension-point-types.js';
export {
  BUILT_IN_EXTENSION_POINTS,
  BUILT_IN_UI_SLOTS,
  BUILT_IN_EVENT_DEFINITIONS,
} from './built-in-definitions.js';
export { PluginManifestSchema, TenantScopeBehaviorSchema } from './manifest-schema.js';
export type { PluginManifest } from './manifest-schema.js';
export type { ResourceQuota, SandboxExecutionContext } from './sandbox-types.js';

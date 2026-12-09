/**
 * PR A T1.1 — provider API base-URL overrides (UAT provider emulators).
 *
 * Live provider adapters (Razorpay, MSG91, SES, FCM) accept an optional
 * `<PROVIDER>_API_BASE_URL`-style variable so UAT can point them at a local
 * emulator. Unset → the real provider endpoint (production default).
 *
 * An override sends real provider credentials to another host, so it fails
 * closed on any production-like NODE_ENV (unset, `staging`, `production`, …)
 * unless `ALLOW_PROVIDER_EMULATORS` is explicitly truthy. Error messages name
 * the variables only, never the configured value.
 */

import { isProductionLike } from './node-env.js';

/** Thrown when an override is set where it is not allowed or is not a valid URL. */
export class ProviderBaseUrlOverrideRefused extends Error {
  readonly variable: string;
  constructor(variable: string, message: string) {
    super(message);
    this.name = 'ProviderBaseUrlOverrideRefused';
    this.variable = variable;
  }
}

type Env = Record<string, string | undefined>;

function truthy(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

function overrideValue(env: Env, name: string): string | undefined {
  const raw = env[name]?.trim();
  return raw && raw.length > 0 ? raw : undefined;
}

/** True when `name` holds a non-blank override (used for capability notes). */
export function isProviderEmulatorOverride(env: Env, name: string): boolean {
  return overrideValue(env, name) !== undefined;
}

/**
 * Resolve a provider API base URL: the override in `env[name]` when allowed,
 * otherwise `defaultUrl`. Trailing slashes are removed from the override.
 */
export function resolveProviderApiBaseUrl(env: Env, name: string, defaultUrl: string): string {
  const raw = overrideValue(env, name);
  if (raw === undefined) return defaultUrl;

  if (isProductionLike(env['NODE_ENV']) && !truthy(env['ALLOW_PROVIDER_EMULATORS'])) {
    throw new ProviderBaseUrlOverrideRefused(
      name,
      `[providers] ${name} is set but NODE_ENV is production-like: provider endpoint ` +
        `overrides are refused unless ALLOW_PROVIDER_EMULATORS=1 (UAT emulators only). ` +
        `Unset ${name} to use the real provider endpoint.`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ProviderBaseUrlOverrideRefused(name, `[providers] ${name} is not a valid URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ProviderBaseUrlOverrideRefused(name, `[providers] ${name} must use http or https.`);
  }
  return raw.replace(/\/+$/, '');
}

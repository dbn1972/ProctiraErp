/**
 * W1-ARCH-08 — provider delivery mode policy (notifications / communications / payments).
 *
 * Sandbox and test stubs must never be the *silent* production default. Operators
 * must explicitly request live mode or opt into sandbox providers.
 *
 * Non-production: defaults to sandbox unless `PROVIDER_MODE=live`.
 * Production:
 *   - `PROVIDER_MODE=live` → live path (adapters may still refuse if unimplemented)
 *   - explicit sandbox opt-in → `PROVIDER_MODE=sandbox` and/or `ALLOW_SANDBOX_PROVIDERS=1`
 *   - otherwise → throw at config load (fail-closed)
 *
 * PR A T1.1: `PROVIDER_MODE_<DOMAIN>` (domain upper-cased, non-alphanumerics → `_`,
 * e.g. `PROVIDER_MODE_FEES`) takes precedence over `PROVIDER_MODE` for that domain,
 * so UAT can run fees and notification live while WhatsApp/communication stay
 * sandbox. Unset → identical behaviour to before.
 */

import { isProductionNodeEnv } from './node-env.js';

export type ProviderDeliveryMode = 'sandbox' | 'live';

export interface ProviderModeEnv {
  NODE_ENV?: string;
  PROVIDER_MODE?: string;
  /**
   * Explicit production opt-in for sandbox/test provider stubs.
   * Accepted truthy values: 1 / true / yes (case-insensitive).
   * Do not set in real production once live adapters + secrets are wired.
   */
  ALLOW_SANDBOX_PROVIDERS?: string;
  /** Per-domain overrides, `PROVIDER_MODE_<DOMAIN>`. */
  [perDomainMode: `PROVIDER_MODE_${string}`]: string | undefined;
}

const PER_DOMAIN_PREFIX = 'PROVIDER_MODE_';

function truthy(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

/** Snapshot env into a typed bag (avoids unsafe ProcessEnv default params). */
export function readProviderModeEnv(source?: Record<string, string | undefined>): ProviderModeEnv {
  const env = source ?? process.env;
  const snapshot: ProviderModeEnv = {
    NODE_ENV: env['NODE_ENV'],
    PROVIDER_MODE: env['PROVIDER_MODE'],
    ALLOW_SANDBOX_PROVIDERS: env['ALLOW_SANDBOX_PROVIDERS'],
  };
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith(PER_DOMAIN_PREFIX)) {
      snapshot[key as `PROVIDER_MODE_${string}`] = value;
    }
  }
  return snapshot;
}

/** `PROVIDER_MODE_<DOMAIN>` variable name for a domain label. */
export function providerModeVariableForDomain(domain: string): `PROVIDER_MODE_${string}` {
  return `${PER_DOMAIN_PREFIX}${domain.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

function normalize(raw: string | undefined): string | undefined {
  const v = raw?.trim().toLowerCase();
  return v && v.length > 0 ? v : undefined;
}

function effectiveMode(
  env: ProviderModeEnv,
  domain?: string,
): { mode: string | undefined; variable: string } {
  if (domain !== undefined) {
    const variable = providerModeVariableForDomain(domain);
    const perDomain = normalize(env[variable]);
    if (perDomain !== undefined) return { mode: perDomain, variable };
  }
  return { mode: normalize(env.PROVIDER_MODE), variable: 'PROVIDER_MODE' };
}

/** Whether sandbox/test stubs are explicitly allowed for this environment. */
export function isSandboxProvidersExplicitlyAllowed(
  env: ProviderModeEnv,
  domain?: string,
): boolean {
  return effectiveMode(env, domain).mode === 'sandbox' || truthy(env.ALLOW_SANDBOX_PROVIDERS);
}

/**
 * Resolve sandbox vs live delivery for a config loader, or throw when production
 * would otherwise silently default to sandbox (W1-ARCH-08).
 */
export function resolveProviderDeliveryMode(
  domain: string,
  env: ProviderModeEnv = readProviderModeEnv(),
): ProviderDeliveryMode {
  const { mode, variable } = effectiveMode(env, domain);

  if (mode === 'live') {
    return 'live';
  }

  if (mode !== undefined && mode !== 'sandbox') {
    throw new Error(
      `[providers] ${domain}: unknown ${variable}='${mode}' ` +
        `(expected 'sandbox' | 'live') — W1-ARCH-08`,
    );
  }

  const isProduction = isProductionNodeEnv(env.NODE_ENV);
  if (isProduction && !isSandboxProvidersExplicitlyAllowed(env, domain)) {
    throw new Error(
      `[providers] ${domain}: sandbox/test providers are not allowed as the silent ` +
        `production default (W1-ARCH-08). Set PROVIDER_MODE=live for live adapters, ` +
        `or explicitly opt in with PROVIDER_MODE=sandbox and/or ALLOW_SANDBOX_PROVIDERS=1.`,
    );
  }

  return 'sandbox';
}

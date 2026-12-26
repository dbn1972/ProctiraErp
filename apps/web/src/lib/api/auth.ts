/**
 * Auth Service client (MFA setup).
 *
 * Co-locates every client-side `fetch` helper that talks to the Auth
 * Service through the local Next.js route handlers under `/api/auth/*`
 * and `/api/tenant/*`. Keeping them in one module lets the auth screens
 * stay free of `fetch` boilerplate and matches the pattern used by the
 * other domain clients in `apps/web/src/lib/api/` (admin.ts,
 * registration.ts, …).
 *
 * Endpoints exposed:
 *   • `setupMfa()`         → `POST /api/auth/mfa/setup`             (Task 49.4)
 *
 * PRC-M057: there is no self-service sign-up (owner decision 2026-11-21).
 * Tenants are provisioned by the platform admin and users arrive by invite
 * or SCIM, so this module has no sign-up or sign-up role-catalog calls.
 *
 * The MFA setup call short-circuits to a deterministic in-memory mock when
 * the upstream route is not yet wired so the screen can be developed,
 * demoed, and tested end-to-end without a live backend.
 *
 * Validates Task 49.4.
 */

import { withCsrfHeader } from '@/lib/auth/csrf';
import { DEFAULT_BRAND } from '@/lib/branding/default-brand';

// ─── Endpoints ──────────────────────────────────────────────────────────────

/**
 * Next.js route handler paths consumed by this module. Centralised here
 * so tests and clients reference one source of truth.
 */
export const AUTH_API_ENDPOINTS = {
  /** TOTP enrolment (Task 49.4). */
  MFA_SETUP: '/api/auth/mfa/setup',
} as const;

/** Endpoint that fronts the upstream `/api/v1/auth/mfa/setup` contract. */
export const MFA_SETUP_ENDPOINT = AUTH_API_ENDPOINTS.MFA_SETUP;

// ────────────────────────────────────────────────────────────────────────────
// MFA enrolment surface (Task 49.4)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Number of one-time backup codes returned by the Auth Service per
 * Requirement 4 AC 12 (and design.md §D MFA Setup flow). Pinned as a
 * constant so the UI tests, the mock, and any future server stub stay in
 * lock-step.
 */
export const MFA_BACKUP_CODE_COUNT = 10;

/**
 * Successful payload returned by `POST /api/v1/auth/mfa/setup`. The keys
 * use the snake_case shape produced by the upstream service so the route
 * handler can pass-through the body without reshaping. The QR rendered
 * by `<MFASetup>` is derived from `otpauthUri`; `secret` is the same
 * value displayed as fallback text for users who cannot scan.
 */
export interface MfaSetupSuccess {
  /**
   * Standard `otpauth://totp/...` URI consumed by `<QRCodeSVG>`. Issued
   * by the auth service so issuer label, algorithm, and digit count
   * stay tenant-controlled.
   */
  otpauthUri: string;
  /** Base32-encoded shared secret. Mirrors the secret embedded in the URI. */
  secret: string;
  /** Exactly {@link MFA_BACKUP_CODE_COUNT} one-time backup codes. */
  backupCodes: string[];
}

/** Discriminated result union the screen consumes. */
export type MfaSetupResult =
  { kind: 'ok'; data: MfaSetupSuccess } | { kind: 'error'; message: string };

/**
 * Initiates TOTP enrolment for the currently signed-in user. Posts to
 * the local Next.js route handler that proxies the upstream contract.
 *
 * PRC-H019: a missing route (404) or network failure is an error — never a
 * client-generated secret. The mock payload is only returned when the caller
 * explicitly opts in via {@link isMfaMockAllowed} (dev/test flag), which is
 * always refused when `NODE_ENV === 'production'`.
 */
export async function setupMfa(
  options: { signal?: AbortSignal; fetcher?: typeof fetch } = {},
): Promise<MfaSetupResult> {
  const fetcher = options.fetcher ?? fetch;

  let response: Response | null = null;
  try {
    response = await fetcher(MFA_SETUP_ENDPOINT, {
      method: 'POST',
      credentials: 'include',
      // PRC-M485: /api/* POSTs must echo the double-submit CSRF token.
      headers: withCsrfHeader({
        Accept: 'application/json',
        'Content-Type': 'application/json',
      }),
      body: '{}',
      cache: 'no-store',
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError') {
      return { kind: 'error', message: 'aborted' };
    }
    if (isMfaMockAllowed()) {
      return { kind: 'ok', data: buildMockSetupPayload() };
    }
    return {
      kind: 'error',
      message: 'MFA enrolment service is unavailable. Please try again later.',
    };
  }

  if (response.status === 404) {
    if (isMfaMockAllowed()) {
      return { kind: 'ok', data: buildMockSetupPayload() };
    }
    return {
      kind: 'error',
      message: 'MFA enrolment is not available for this account yet.',
    };
  }

  if (!response.ok) {
    return {
      kind: 'error',
      message: `Request failed with status ${response.status}`,
    };
  }

  try {
    const payload = (await response.json()) as Partial<{
      otpauth_uri: string;
      otpauthUri: string;
      secret: string;
      backup_codes: unknown;
      backupCodes: unknown;
    }>;
    const otpauthUri = payload.otpauthUri ?? payload.otpauth_uri ?? '';
    const secret = payload.secret ?? '';
    const codesRaw = payload.backupCodes ?? payload.backup_codes;
    const backupCodes = Array.isArray(codesRaw)
      ? codesRaw.filter((c): c is string => typeof c === 'string')
      : [];
    if (!otpauthUri || !secret || backupCodes.length === 0) {
      return {
        kind: 'error',
        message: 'Incomplete enrolment payload from server.',
      };
    }
    return { kind: 'ok', data: { otpauthUri, secret, backupCodes } };
  } catch (err) {
    return {
      kind: 'error',
      message: err instanceof Error ? err.message : 'Malformed response',
    };
  }
}

// ─── MFA mock payload generator ─────────────────────────────────────────────
/**
 * The client-side mock enrolment payload is a dev/test affordance only. It
 * requires the explicit `NEXT_PUBLIC_MFA_SETUP_MOCK=true` flag and is refused
 * outright in production builds, so a fake secret can never be shown to a
 * real user (PRC-H019).
 */
export function isMfaMockAllowed(): boolean {
  if (process.env.NODE_ENV === 'production') return false;
  return process.env.NEXT_PUBLIC_MFA_SETUP_MOCK === 'true';
}

/**
 * RFC 4648 Base32 alphabet used for both the shared secret and the
 * backup-code mock. Base32 is the standard encoding for TOTP secrets
 * (see RFC 6238 §3) so authenticator apps consume it without any
 * additional decoding.
 */
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/**
 * Builds a deterministic-but-random-looking mock enrolment payload. The
 * secret is regenerated per call so the QR refresh button surfaces a
 * visibly new code; backup codes are formatted in the conventional
 * `XXXX-XXXX` shape so the printable list matches production layout.
 *
 * The mock issuer (`ProctiraERP`) and account label (`user@proctira`) keep
 * the demo-rendered QR scannable by any TOTP app — users can pair the
 * mock and verify the loop end-to-end with a real authenticator before
 * the live service is deployed.
 */
export function buildMockSetupPayload(): MfaSetupSuccess {
  const secret = randomBase32(32);
  const issuer = DEFAULT_BRAND.name;
  const account = 'user@proctira';
  const otpauthUri = `otpauth://totp/${encodeURIComponent(
    `${issuer}:${account}`,
  )}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
  const backupCodes = Array.from({ length: MFA_BACKUP_CODE_COUNT }, () =>
    formatBackupCode(randomBase32(8)),
  );
  return { otpauthUri, secret, backupCodes };
}

/**
 * Cryptographically-random Base32 string of the requested length. Falls
 * back to `Math.random` only when the runtime exposes no Web Crypto
 * (very old browsers, restricted SSR environments) — adequate for a
 * front-end mock since the real secret is server-issued.
 */
function randomBase32(length: number): string {
  const bytes = new Uint8Array(length);
  if (
    typeof globalThis !== 'undefined' &&
    typeof globalThis.crypto?.getRandomValues === 'function'
  ) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += BASE32_ALPHABET[bytes[i]! % BASE32_ALPHABET.length];
  }
  return out;
}

/** Formats an 8-char string as `XXXX-XXXX`. */
function formatBackupCode(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Z0-9]/gi, '')
    .toUpperCase()
    .padEnd(8, 'X');
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4, 8)}`;
}

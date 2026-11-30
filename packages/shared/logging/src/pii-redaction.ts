/**
 * Prod-readiness Track 3: personal data that must never reach log sinks.
 *
 * Student, guardian and staff records carry contact details, government ids
 * (Aadhaar, APAAR) and dates of birth. Logs are shipped to third-party sinks
 * and kept longer than the records themselves, so these fields are censored
 * at the logger, whatever the call site passes.
 *
 * Two forms of the same list:
 * - {@link PII_REDACT_PATHS} for pino's `redact.paths` (createLogger, the
 *   gateway and the etl-worker Fastify loggers);
 * - {@link redactLogFields} for processes that log with hand-rolled
 *   `console.*(JSON.stringify(obj))` adapters (the exam-document worker).
 *
 * This module has no runtime dependencies so workers can import it through
 * `@proctira/logging/pii-redaction` without pulling in pino.
 */

/** Field names whose values are personal data (matched exactly, case-sensitive). */
export const PII_FIELD_NAMES: readonly string[] = Object.freeze([
  'email',
  'phone',
  'mobile',
  'aadhaar',
  'aadhaarNumber',
  'apaarId',
  'dateOfBirth',
  'dob',
  'address',
  'guardianName',
  'motherName',
  'fatherName',
  'studentName',
  'firstName',
  'lastName',
  'userName',
  'attemptedIdentifier',
  'userAgent',
]);

/**
 * Credential field names, matching the keys in DEFAULT_REDACT_PATHS (PRC-L353),
 * so {@link redactLogFields} censors the same secrets as the pino loggers.
 */
const CREDENTIAL_FIELD_NAMES: readonly string[] = Object.freeze([
  'password',
  'token',
  'otp',
  'secret',
  'accessToken',
  'refreshToken',
  'authorization',
  'cookie',
]);

/** Censor string written in place of a redacted value (same as the pino loggers). */
export const REDACTED = '[Redacted]';

/**
 * pino `redact.paths` for every PII field: at the top level, one level down
 * (`*.email`, e.g. `{ student: { email } }`), and inside request bodies
 * (`body.*.email`, `req.body.email`, `req.body.*.email`).
 */
export const PII_REDACT_PATHS: readonly string[] = Object.freeze(
  PII_FIELD_NAMES.flatMap((field) => [
    field,
    `*.${field}`,
    `body.*.${field}`,
    `req.body.${field}`,
    `req.body.*.${field}`,
  ]),
);

const REDACT_KEYS = new Set<string>([...PII_FIELD_NAMES, ...CREDENTIAL_FIELD_NAMES]);
const MAX_DEPTH = 8;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[Circular]';
    if (depth >= MAX_DEPTH) return '[Truncated]';
    seen.add(value);
    const items = value.map((item) => redactValue(item, depth + 1, seen));
    seen.delete(value);
    return items;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) return '[Circular]';
    if (depth >= MAX_DEPTH) return '[Truncated]';
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      out[key] = REDACT_KEYS.has(key) ? REDACTED : redactValue(inner, depth + 1, seen);
    }
    // `seen` holds only the ancestors of the current node, so an object that
    // is referenced twice without a cycle is printed both times (review N-4).
    seen.delete(value);
    return out;
  }
  return value;
}

/**
 * Copy of `fields` with every PII or credential key (at any depth up to 8, in
 * plain objects and arrays) replaced by {@link REDACTED}. The input is not
 * modified. Non-plain objects (Error, Date, class instances) are kept as they
 * are, which matches how `JSON.stringify` already treats them.
 */
export function redactLogFields<T extends Record<string, unknown>>(fields: T): T {
  return redactValue(fields, 0, new WeakSet()) as T;
}

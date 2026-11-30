/**
 * Access-log redaction for capability tokens, search terms and personal data
 * carried in query strings (PRC-L344, review B-2), and the gateway's Fastify
 * logger options (prod-readiness Track 3: no PII in logs).
 */
import { DEFAULT_REDACT_PATHS, PII_FIELD_NAMES } from '@proctira/logging';

/** Query keys whose values are censored in the access log (compared lower-case). */
const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'ticket',
  'signature',
  // PRC-M331: applicant date of birth must never reach access logs.
  'dob',
  'dateofbirth',
  'date_of_birth',
  // Review B-2: free-text search terms match student/staff names and, for
  // registrar/admin roles, national ids (/api/v1/students/search?q=).
  'search',
  'q',
  'query',
  // Personal-data field names, the same list the pino redact paths use.
  'name',
  'fullname',
  ...PII_FIELD_NAMES.map((field) => field.toLowerCase()),
]);

export function redactUrlQuerySecrets(url: string | undefined): string | undefined {
  if (!url) return url;
  const q = url.indexOf('?');
  if (q < 0) return url;
  const params = new URLSearchParams(url.slice(q + 1));
  let changed = false;
  for (const key of [...params.keys()]) {
    if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
      params.set(key, '[REDACTED]');
      changed = true;
    }
  }
  return changed ? `${url.slice(0, q)}?${params.toString()}` : url;
}

interface SerializableRequest {
  method?: string;
  url?: string;
  hostname?: string;
  ip?: string;
  socket?: { remotePort?: number };
}

/** Pino `req` serializer matching Fastify's default shape, with a redacted URL. */
export function redactedRequestSerializer(req: SerializableRequest) {
  return {
    method: req.method,
    url: redactUrlQuerySecrets(req.url),
    hostname: req.hostname,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  };
}

/**
 * Fastify `logger` option for the gateway (`false` in tests). Every log line,
 * including handler `request.log` calls, goes through pino redaction of the
 * credential and personal-data paths in DEFAULT_REDACT_PATHS (@proctira/logging).
 */
export function gatewayLoggerOptions(
  configEnv: string,
  level = process.env['LOG_LEVEL'] || 'info',
) {
  if (configEnv === 'test') return false as const;
  return {
    level,
    // PRC-L344: never log capability tokens carried in query strings.
    serializers: { req: redactedRequestSerializer },
    redact: { paths: [...DEFAULT_REDACT_PATHS], censor: '[Redacted]' },
    transport:
      configEnv === 'development'
        ? { target: 'pino-pretty', options: { colorize: true } }
        : undefined,
  };
}

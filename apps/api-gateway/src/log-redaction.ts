/**
 * Access-log redaction for capability tokens, search terms and personal data
 * carried in query strings (PRC-L344, review B-2, AIT-T10-007), and the gateway's
 * Fastify logger options (prod-readiness Track 3: no PII in logs).
 */
import { DEFAULT_REDACT_PATHS, sanitizeUrlForLog } from '@proctira/logging';

/**
 * AIT-T10-007: the access log keeps the path and the query keys only; every query
 * value is replaced, as the shared sanitizeUrlForLog (PRC-L353) does. A key list
 * (token, search, name, ...) missed values such as a student name sent under any
 * other key.
 */
export function redactUrlQuerySecrets(url: string | undefined): string | undefined {
  if (!url) return url;
  return sanitizeUrlForLog(url);
}

/** A path or URL followed by a query string with at least one key=value pair. */
const URL_WITH_QUERY = /([^\s"'`?<>()]*)\?([^\s"'`#<>()]*=[^\s"'`#<>()]*)/g;

/**
 * AIT-T10-007: replaces the query values of every URL inside free text (log
 * messages, error messages and stacks), e.g. Fastify's "Reply was already sent ...
 * in the "/api/v1/x?search=..." route" warning and an upstream proxy target.
 */
export function scrubQueryValues(text: string): string {
  return text.replace(URL_WITH_QUERY, (_m, path: string, query: string) =>
    sanitizeUrlForLog(`${path}?${query}`),
  );
}

function scrubShallow(value: unknown): unknown {
  if (typeof value === 'string') return scrubQueryValues(value);
  if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof Error) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = typeof v === 'string' ? scrubQueryValues(v) : v;
  }
  return out;
}

/** Pino `err` serializer: the default shape, with URL query values scrubbed. */
export function redactedErrorSerializer(err: unknown): SerializedLogError {
  const e = (err instanceof Error ? err : new Error(String(err))) as Error &
    Record<string, unknown>;
  const out: SerializedLogError = {
    type: e.constructor?.name ?? 'Error',
    message: '',
    stack: '',
  };
  for (const [k, v] of Object.entries(e)) out[k] = typeof v === 'string' ? scrubQueryValues(v) : v;
  out.message = scrubQueryValues(e.message);
  out.stack = scrubQueryValues(e.stack ?? '');
  return out;
}

interface SerializedLogError {
  [key: string]: unknown;
  type: string;
  message: string;
  stack: string;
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

/** Pino `logMethod` hook: scrubs URL query values from the message and top-level strings. */
function scrubLogMethod(
  this: unknown,
  args: unknown[],
  method: (...logArgs: unknown[]) => void,
): void {
  const [first, ...rest] = args;
  // log.warn(err) makes err.message the msg; keep that shape with the message scrubbed.
  if (first instanceof Error && typeof rest[0] !== 'string') {
    method.apply(this, [{ err: first }, scrubQueryValues(first.message)]);
    return;
  }
  // log.warn({ err }) (Fastify's "Reply was already sent" warning) also makes err.message
  // the msg, after this hook: pass that msg scrubbed.
  const err = (first as { err?: unknown } | null)?.err;
  if (
    first &&
    typeof first === 'object' &&
    !(first instanceof Error) &&
    err instanceof Error &&
    typeof rest[0] !== 'string'
  ) {
    method.apply(this, [scrubShallow(first), scrubQueryValues(err.message), ...rest]);
    return;
  }
  method.apply(this, args.map(scrubShallow));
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
    // PRC-L344 / AIT-T10-007: no query value reaches the log, in the access log, in
    // error objects, or in message text and top-level string fields.
    serializers: { req: redactedRequestSerializer, err: redactedErrorSerializer },
    hooks: { logMethod: scrubLogMethod },
    redact: { paths: [...DEFAULT_REDACT_PATHS], censor: '[Redacted]' },
    transport:
      configEnv === 'development'
        ? { target: 'pino-pretty', options: { colorize: true } }
        : undefined,
  };
}
